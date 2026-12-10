import type { SequencedEvent, SequenceGap } from '../sequence/types.js';

export interface ReplayRequest {
  /** Replay events with sequence >= fromSequence. */
  readonly fromSequence: number;
  /** Inclusive upper bound for this replay request. */
  readonly throughSequence: number;
  readonly signal: AbortSignal;
}

export interface ReplayResponse<T> {
  /** Events may be returned out of order, but must be within the requested range. */
  readonly events: readonly SequencedEvent<T>[];
  /** True only when the server has supplied the entire requested range. */
  readonly complete: boolean;
}

export type ReplayFunction<T> = (request: ReplayRequest) => Promise<ReplayResponse<T>>;

export type RecoveryStatus =
  | { readonly state: 'idle' }
  | { readonly state: 'recovering'; readonly range: SequenceGap; readonly attempt: number }
  | { readonly state: 'completed'; readonly throughSequence: number }
  | { readonly state: 'aborted' }
  | { readonly state: 'failed'; readonly error: Error };

export interface RecoveryCoordinatorOptions<T> {
  readonly replay: ReplayFunction<T>;
  /** Maximum attempts per requested range, including the first attempt. */
  readonly maxAttempts?: number;
  /** Delay before retrying a failed replay request. */
  readonly retryDelayMs?: number;
  /** Injectable delay for deterministic tests. */
  readonly delay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  readonly onStatusChange?: (status: RecoveryStatus) => void;
}

export class RecoveryProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryProtocolError';
  }
}

export class RecoveryAbortedError extends Error {
  constructor() {
    super('Recovery was aborted');
    this.name = 'RecoveryAbortedError';
  }
}
