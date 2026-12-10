export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'backoff' | 'closed';

export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType: BinaryType;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string, protocols?: string | string[]) => WebSocketLike;

export interface ReconnectOptions {
  readonly enabled?: boolean;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxAttempts?: number;
  readonly random?: () => number;
}

export interface HeartbeatOptions<TMessage = unknown> {
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly createPing: () => string;
  readonly isPong: (message: TMessage) => boolean;
}

export interface SubscriptionOptions<TMessage = unknown> {
  readonly encodeSubscribe: (topic: string, payload?: unknown) => string;
  readonly encodeUnsubscribe?: (topic: string) => string;
  readonly decodeMessage?: (data: unknown) => TMessage;
  /** Optional application-specific topic matcher for dispatching messages. */
  readonly matchesMessage?: (message: TMessage, topic: string) => boolean;
}

export interface MessageQueueStats {
  /** Messages waiting for dispatch; excludes the currently executing message. */
  readonly pending: number;
  /** Maximum outstanding messages, including the currently executing message. */
  readonly capacity: number;
  /** Highest observed waiting-message count; excludes the in-flight message. */
  readonly highWaterMark: number;
  readonly overflowCount: number;
}

export interface WebSocketClientOptions<TMessage = unknown> {
  readonly url: string | (() => string | Promise<string>);
  readonly protocols?: string | string[];
  readonly webSocketFactory?: WebSocketFactory;
  readonly reconnect?: ReconnectOptions;
  readonly heartbeat?: HeartbeatOptions<TMessage>;
  readonly subscriptions?: SubscriptionOptions<TMessage>;
  /** Called before each connection; useful for refreshing credentials. */
  readonly beforeConnect?: () => void | Promise<void>;
  readonly onStateChange?: (state: ConnectionState) => void;
  /** Invoked after each successful open; reconnected is false for the first open. */
  readonly onConnected?: (context: { readonly reconnected: boolean }) => void | Promise<void>;
  /** Maximum decoded messages waiting for the consumer. Defaults to 1,024. */
  readonly maxPendingMessages?: number;
  /** Called when inbound queue occupancy or overflow counters change. */
  readonly onQueueChange?: (stats: MessageQueueStats) => void;
  /** Consumer callbacks are awaited sequentially; slow consumers apply bounded pressure. */
  readonly onMessage?: (message: TMessage) => void | Promise<void>;
  readonly onError?: (error: Error) => void;
  /** Injectable timer hooks for deterministic tests. */
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
}

export class WebSocketQueueOverflowError extends Error {
  constructor(readonly capacity: number) {
    super(`Inbound message queue capacity exceeded (${capacity})`);
    this.name = 'WebSocketQueueOverflowError';
  }
}

export class WebSocketClientClosedError extends Error {
  constructor() {
    super('WebSocket client is closed');
    this.name = 'WebSocketClientClosedError';
  }
}

export class WebSocketNotConnectedError extends Error {
  constructor() {
    super('WebSocket is not connected');
    this.name = 'WebSocketNotConnectedError';
  }
}
