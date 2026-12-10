import type { SequenceBuffer } from '../sequence/sequence-buffer.js';
import type { RecoveryCoordinatorOptions, RecoveryStatus, ReplayResponse } from './types.js';
import { RecoveryAbortedError, RecoveryProtocolError } from './types.js';

const defaultDelay = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new RecoveryAbortedError());

      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new RecoveryAbortedError());
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function validateReplayResponse<T>(value: unknown): ReplayResponse<T> {
  if (typeof value !== 'object' || value === null) {
    throw new RecoveryProtocolError('Replay returned an invalid response object');
  }

  const response = value as { events?: unknown; complete?: unknown };

  if (!Array.isArray(response.events) || typeof response.complete !== 'boolean') {
    throw new RecoveryProtocolError(
      'Replay response must contain an events array and boolean complete flag',
    );
  }

  for (const event of response.events) {
    if (typeof event !== 'object' || event === null || !('sequence' in event)) {
      throw new RecoveryProtocolError('Replay returned an invalid event');
    }
  }

  return response as ReplayResponse<T>;
}

/**
 * Coordinates replay into a SequenceBuffer. It never commits events: the
 * application remains responsible for processing and committing them.
 */
export class RecoveryCoordinator<T> {
  readonly #buffer: SequenceBuffer<T>;
  readonly #options: Required<Pick<RecoveryCoordinatorOptions<T>, 'maxAttempts' | 'retryDelayMs'>> &
    RecoveryCoordinatorOptions<T>;
  #controller: AbortController | undefined;
  #active: Promise<void> | undefined;
  #generation = 0;
  #activeThrough = 0;
  #status: RecoveryStatus = { state: 'idle' };

  constructor(buffer: SequenceBuffer<T>, options: RecoveryCoordinatorOptions<T>) {
    const maxAttempts = options.maxAttempts ?? 3;
    const retryDelayMs = options.retryDelayMs ?? 250;

    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
      throw new RangeError('maxAttempts must be a positive safe integer');
    }

    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      throw new RangeError('retryDelayMs must be a non-negative finite number');
    }

    this.#buffer = buffer;
    this.#options = { ...options, maxAttempts, retryDelayMs };
  }

  get status(): RecoveryStatus {
    return this.#status;
  }

  /**
   * Recover all missing sequences through an inclusive target. Concurrent
   * calls share the active recovery; a later target is picked up only by a
   * subsequent call after the current recovery completes.
   */
  recover(throughSequence: number): Promise<void> {
    if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) {
      return Promise.reject(new RangeError('throughSequence must be a non-negative safe integer'));
    }

    if (this.#active) {
      return throughSequence <= this.#activeThrough
        ? this.#active
        : this.#active.then(() => this.recover(throughSequence));
    }

    const range = this.#buffer.missingRange(throughSequence);

    if (!range) {
      this.#setStatus({ state: 'completed', throughSequence });

      return Promise.resolve();
    }

    const generation = ++this.#generation;
    const controller = new AbortController();

    this.#controller = controller;
    this.#activeThrough = throughSequence;

    const task = this.#run(throughSequence, generation, controller.signal)
      .then(() => {
        if (generation === this.#generation && !controller.signal.aborted) {
          this.#setStatus({ state: 'completed', throughSequence });
        }
      })
      .catch((cause: unknown) => {
        if (generation !== this.#generation || controller.signal.aborted) {
          if (generation === this.#generation) {
            this.#setStatus({ state: 'aborted' });
          }

          throw cause instanceof RecoveryAbortedError ? cause : new RecoveryAbortedError();
        }

        const error = asError(cause);

        this.#setStatus({ state: 'failed', error });
        throw error;
      })
      .finally(() => {
        if (generation === this.#generation) {
          this.#active = undefined;
          this.#controller = undefined;
          this.#activeThrough = 0;
        }
      });

    this.#active = task;

    return task;
  }

  /** Abort current replay and invalidate all in-flight responses. */
  abort(): void {
    if (!this.#active) {
      return;
    }

    this.#generation += 1;
    this.#controller?.abort();
    this.#controller = undefined;
    this.#active = undefined;
    this.#setStatus({ state: 'aborted' });
  }

  async #run(throughSequence: number, generation: number, signal: AbortSignal): Promise<void> {
    while (true) {
      this.#assertCurrent(generation, signal);

      const range = this.#buffer.missingRange(throughSequence);

      if (!range) {
        return;
      }

      let response: ReplayResponse<T> | undefined;
      let lastError: Error | undefined;

      for (let attempt = 1; attempt <= this.#options.maxAttempts; attempt += 1) {
        this.#assertCurrent(generation, signal);
        this.#setStatus({ state: 'recovering', range, attempt });

        try {
          const replayResult: unknown = await this.#options.replay({
            fromSequence: range.from,
            throughSequence: range.through,
            signal,
          });

          this.#assertCurrent(generation, signal);
          response = validateReplayResponse<T>(replayResult);
          break;
        } catch (cause) {
          if (signal.aborted) {
            throw new RecoveryAbortedError();
          }

          lastError = asError(cause);

          if (attempt === this.#options.maxAttempts) {
            break;
          }

          await (this.#options.delay ?? defaultDelay)(this.#options.retryDelayMs, signal);
        }
      }

      if (!response) {
        throw lastError ?? new Error('Replay failed without an error');
      }

      let acceptedCount = 0;

      for (const event of response.events) {
        this.#assertCurrent(generation, signal);

        if (
          !Number.isSafeInteger(event.sequence) ||
          event.sequence < range.from ||
          event.sequence > range.through
        ) {
          throw new RecoveryProtocolError(
            `Replay returned sequence ${event.sequence} outside requested range ${range.from}-${range.through}`,
          );
        }

        const result = this.#buffer.accept(event);

        if (result.status === 'buffer-full') {
          throw new RecoveryProtocolError('Sequence buffer is full during replay');
        }

        if (result.status === 'accepted') {
          acceptedCount += 1;
        }
      }

      const remaining = this.#buffer.missingRange(throughSequence);

      if (!remaining) {
        return;
      }

      if (response.complete) {
        throw new RecoveryProtocolError(
          `Replay marked complete but sequence range ${remaining.from}-${remaining.through} remains missing`,
        );
      }

      if (acceptedCount === 0) {
        throw new RecoveryProtocolError(
          `Replay made no progress; sequence range ${remaining.from}-${remaining.through} remains missing`,
        );
      }
    }
  }

  #assertCurrent(generation: number, signal: AbortSignal): void {
    if (signal.aborted || generation !== this.#generation) {
      throw new RecoveryAbortedError();
    }
  }

  #setStatus(status: RecoveryStatus): void {
    this.#status = status;

    try {
      this.#options.onStatusChange?.(status);
    } catch {
      // Status observers cannot interrupt recovery state transitions.
    }
  }
}
