import type { Checkpoint, CheckpointStore } from './types.js';
import { validateSequence, validateStreamId } from './types.js';

/** In-memory checkpoint store, primarily useful for tests and ephemeral sessions. */
export class MemoryCheckpointStore implements CheckpointStore {
  readonly #records = new Map<string, Checkpoint>();

  async load(streamId: string): Promise<Checkpoint | undefined> {
    validateStreamId(streamId);
    const record = this.#records.get(streamId);

    return record ? { ...record } : undefined;
  }

  async compareAndSet(
    streamId: string,
    expectedSequence: number,
    nextSequence: number,
  ): Promise<boolean> {
    validateStreamId(streamId);
    validateSequence(expectedSequence, 'expectedSequence');
    validateSequence(nextSequence, 'nextSequence');

    if (nextSequence <= expectedSequence) {
      throw new RangeError('nextSequence must be greater than expectedSequence');
    }

    // No await occurs between read and write: this operation is atomic within
    // the JavaScript agent executing this store.
    const current = this.#records.get(streamId);
    const actualSequence = current?.sequence ?? 0;

    if (actualSequence !== expectedSequence) {
      return false;
    }

    this.#records.set(streamId, {
      streamId,
      sequence: nextSequence,
      updatedAt: Date.now(),
    });

    return true;
  }

  async clear(streamId: string): Promise<void> {
    validateStreamId(streamId);
    this.#records.delete(streamId);
  }
}
