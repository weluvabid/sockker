export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'backoff'
  | 'closed';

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

export type WebSocketFactory = (
  url: string,
  protocols?: string | string[],
) => WebSocketLike;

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
  readonly onMessage?: (message: TMessage) => void;
  readonly onError?: (error: Error) => void;
  /** Injectable timer hooks for deterministic tests. */
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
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
