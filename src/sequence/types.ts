export interface SequencedEvent<T> {
  readonly sequence: number;
  readonly payload: T;
}

export type AcceptResult =
  | { readonly status: 'accepted'; readonly ready: boolean }
  | { readonly status: 'duplicate'; readonly committed: boolean }
  | { readonly status: 'buffer-full'; readonly capacity: number };

export interface SequenceGap {
  readonly from: number;
  readonly through: number;
}
