export interface Checkpoint {
  readonly streamId: string;
  readonly sequence: number;
  readonly updatedAt: number;
}

export interface CheckpointStore {
  load(streamId: string): Promise<Checkpoint | undefined>;

  /**
   * Atomically advance a checkpoint from expectedSequence to nextSequence.
   * Returns false if the stored sequence does not equal expectedSequence.
   * Implementations must never move a checkpoint backwards.
   */
  compareAndSet(streamId: string, expectedSequence: number, nextSequence: number): Promise<boolean>;

  clear(streamId: string): Promise<void>;

  close?(): void;
}

export class CheckpointConflictError extends Error {
  constructor(
    readonly streamId: string,
    readonly expectedSequence: number,
    readonly actualSequence: number | undefined,
  ) {
    super(
      `Checkpoint conflict for "${streamId}": expected ${expectedSequence}, actual ${actualSequence ?? 'missing'}`,
    );
    this.name = 'CheckpointConflictError';
  }
}

export class CheckpointCorruptionError extends Error {
  constructor(streamId: string) {
    super(`Stored checkpoint for "${streamId}" is invalid`);
    this.name = 'CheckpointCorruptionError';
  }
}

export function validateStreamId(streamId: string): void {
  if (typeof streamId !== 'string' || streamId.trim().length === 0) {
    throw new TypeError('streamId must be a non-empty string');
  }
}

export function validateSequence(sequence: number, name = 'sequence'): void {
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
}
