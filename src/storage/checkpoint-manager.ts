import type { CheckpointStore } from './types.js';
import { CheckpointConflictError, validateSequence, validateStreamId } from './types.js';

/**
 * Coordinates local checkpoint progression. The store remains the authority;
 * the manager updates its in-memory cursor only after durable CAS succeeds.
 */
export class CheckpointManager {
  readonly #store: CheckpointStore;
  readonly #streamId: string;
  #sequence: number;
  #initialized = false;
  #initializing: Promise<number> | undefined;
  #tail: Promise<void> = Promise.resolve();

  constructor(store: CheckpointStore, streamId: string, initialSequence = 0) {
    validateStreamId(streamId);
    validateSequence(initialSequence, 'initialSequence');
    this.#store = store;
    this.#streamId = streamId;
    this.#sequence = initialSequence;
  }

  get sequence(): number {
    return this.#sequence;
  }

  async initialize(): Promise<number> {
    if (this.#initialized) {
      return this.#sequence;
    }

    if (this.#initializing) {
      return this.#initializing;
    }

    this.#initializing = this.#store
      .load(this.#streamId)
      .then(async (checkpoint) => {
        if (checkpoint) {
          this.#sequence = checkpoint.sequence;
        } else if (this.#sequence > 0) {
          const created = await this.#store.compareAndSet(this.#streamId, 0, this.#sequence);

          if (!created) {
            const latest = await this.#store.load(this.#streamId);

            if (!latest) {
              throw new Error('Checkpoint disappeared during initialization');
            }

            this.#sequence = latest.sequence;
          }
        }

        this.#initialized = true;

        return this.#sequence;
      })
      .finally(() => {
        this.#initializing = undefined;
      });

    return this.#initializing;
  }

  /**
   * Serialize commits within this manager and persist each advancement with
   * compare-and-set. A failed commit leaves the local cursor unchanged.
   */
  commit(nextSequence: number): Promise<void> {
    validateSequence(nextSequence, 'nextSequence');

    const operation = this.#tail.then(async () => {
      await this.initialize();

      if (nextSequence !== this.#sequence + 1) {
        throw new RangeError(
          `Cannot commit sequence ${nextSequence}; expected ${this.#sequence + 1}`,
        );
      }

      const expected = this.#sequence;
      const committed = await this.#store.compareAndSet(this.#streamId, expected, nextSequence);

      if (!committed) {
        const latest = await this.#store.load(this.#streamId);

        throw new CheckpointConflictError(this.#streamId, expected, latest?.sequence);
      }

      this.#sequence = nextSequence;
    });

    this.#tail = operation.catch(() => undefined);

    return operation;
  }
}
