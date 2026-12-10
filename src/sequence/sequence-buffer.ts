import type { AcceptResult, SequenceGap, SequencedEvent } from './types.js';

export interface SequenceBufferOptions {
  /**
   * Highest sequence already committed by the consumer.
   * The first expected event is initialSequence + 1.
   */
  readonly initialSequence?: number;
  /** Maximum number of accepted but uncommitted events retained in memory. */
  readonly maxBufferedEvents?: number;
}

/**
 * Orders a stream of monotonically sequenced events and tracks the consumer's
 * committed position. Events remain buffered until explicitly committed.
 *
 * This class is intentionally transport- and persistence-agnostic.
 */
export class SequenceBuffer<T> {
  readonly #events = new Map<number, SequencedEvent<T>>();
  readonly #maxBufferedEvents: number;
  #committedSequence: number;

  constructor(options: SequenceBufferOptions = {}) {
    const initialSequence = options.initialSequence ?? 0;
    const maxBufferedEvents = options.maxBufferedEvents ?? 1_024;

    if (!Number.isSafeInteger(initialSequence) || initialSequence < 0) {
      throw new RangeError('initialSequence must be a non-negative safe integer');
    }

    if (!Number.isSafeInteger(maxBufferedEvents) || maxBufferedEvents < 1) {
      throw new RangeError('maxBufferedEvents must be a positive safe integer');
    }

    this.#committedSequence = initialSequence;
    this.#maxBufferedEvents = maxBufferedEvents;
  }

  get committedSequence(): number {
    return this.#committedSequence;
  }

  get nextSequence(): number {
    if (this.#committedSequence === Number.MAX_SAFE_INTEGER) {
      throw new RangeError('Sequence space is exhausted');
    }

    return this.#committedSequence + 1;
  }

  get bufferedCount(): number {
    return this.#events.size;
  }

  get capacity(): number {
    return this.#maxBufferedEvents;
  }

  /**
   * Accept an event without advancing the committed cursor.
   * Duplicate events are ignored, including duplicates already in the buffer.
   */
  accept(event: SequencedEvent<T>): AcceptResult {
    if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) {
      throw new RangeError('event.sequence must be a positive safe integer');
    }

    if (event.sequence <= this.#committedSequence || this.#events.has(event.sequence)) {
      return {
        status: 'duplicate',
        committed: event.sequence <= this.#committedSequence,
      };
    }

    if (this.#events.size >= this.#maxBufferedEvents) {
      return { status: 'buffer-full', capacity: this.#maxBufferedEvents };
    }

    this.#events.set(event.sequence, event);

    return {
      status: 'accepted',
      ready: event.sequence === this.nextSequence,
    };
  }

  /**
   * Returns the next event eligible for processing.
   * The event remains buffered until commit() succeeds.
   */
  peekNext(): SequencedEvent<T> | undefined {
    if (this.#committedSequence === Number.MAX_SAFE_INTEGER) {
      return undefined;
    }

    return this.#events.get(this.nextSequence);
  }

  /**
   * Commit exactly the next contiguous event after the application has
   * successfully processed it. Out-of-order commits are rejected.
   */
  commit(sequence: number): void {
    if (!Number.isSafeInteger(sequence) || sequence < 1) {
      throw new RangeError('sequence must be a positive safe integer');
    }

    if (sequence !== this.nextSequence) {
      throw new Error(`Cannot commit sequence ${sequence}; expected ${this.nextSequence}`);
    }

    if (!this.#events.has(sequence)) {
      throw new Error(`Cannot commit sequence ${sequence}; event is not buffered`);
    }

    this.#events.delete(sequence);
    this.#committedSequence = sequence;
  }

  /**
   * Describes the earliest missing contiguous range before a buffered event.
   * Returns undefined when the next expected event is already available or
   * when there are no buffered events.
   */
  get gap(): SequenceGap | undefined {
    if (this.#committedSequence === Number.MAX_SAFE_INTEGER) {
      return undefined;
    }

    let lowest = Number.POSITIVE_INFINITY;

    for (const sequence of this.#events.keys()) {
      if (sequence < lowest) {
        lowest = sequence;
      }
    }

    if (lowest === Number.POSITIVE_INFINITY || lowest === this.nextSequence) {
      return undefined;
    }

    return { from: this.nextSequence, through: lowest - 1 };
  }

  /**
   * Finds the first missing contiguous range between the next uncommitted
   * sequence and an inclusive upper bound. This also finds gaps after
   * already-buffered contiguous events, which is required for partial replay.
   */
  missingRange(throughSequence: number): SequenceGap | undefined {
    if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) {
      throw new RangeError('throughSequence must be a non-negative safe integer');
    }

    if (this.#committedSequence === Number.MAX_SAFE_INTEGER) {
      return undefined;
    }

    let cursor = this.nextSequence;

    while (cursor <= throughSequence && this.#events.has(cursor)) {
      cursor += 1;
    }

    if (cursor > throughSequence) {
      return undefined;
    }

    const from = cursor;
    let nextBuffered = Number.POSITIVE_INFINITY;

    for (const sequence of this.#events.keys()) {
      if (sequence > from && sequence < nextBuffered) {
        nextBuffered = sequence;
      }
    }

    return {
      from,
      through: nextBuffered <= throughSequence ? nextBuffered - 1 : throughSequence,
    };
  }

  /**
   * Remove all accepted but uncommitted events.
   * The committed cursor is intentionally preserved.
   */
  clearBuffered(): void {
    this.#events.clear();
  }
}
