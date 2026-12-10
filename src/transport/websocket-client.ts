import type {
  ConnectionState,
  HeartbeatOptions,
  ReconnectOptions,
  SubscriptionOptions,
  WebSocketClientOptions,
  WebSocketLike,
} from './types.js';
import { WebSocketClientClosedError, WebSocketNotConnectedError } from './types.js';

const OPEN = 1;
const CONNECTING = 0;

function defaultFactory(url: string, protocols?: string | string[]): WebSocketLike {
  if (typeof WebSocket === 'undefined') {
    throw new Error('WebSocket is unavailable; provide webSocketFactory in this environment');
  }

  return new WebSocket(url, protocols) as WebSocketLike;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function validateReconnect(options: ReconnectOptions = {}) {
  const initialDelayMs = options.initialDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const maxAttempts = options.maxAttempts ?? Number.POSITIVE_INFINITY;

  if (!Number.isFinite(initialDelayMs) || initialDelayMs < 0) {
    throw new RangeError('initialDelayMs must be a non-negative finite number');
  }

  if (!Number.isFinite(maxDelayMs) || maxDelayMs < initialDelayMs) {
    throw new RangeError('maxDelayMs must be finite and >= initialDelayMs');
  }

  if (!(maxAttempts === Number.POSITIVE_INFINITY ||
    (Number.isSafeInteger(maxAttempts) && maxAttempts >= 0))) {
    throw new RangeError('maxAttempts must be a non-negative safe integer or Infinity');
  }

  return {
    enabled: options.enabled ?? true,
    initialDelayMs,
    maxDelayMs,
    maxAttempts,
    random: options.random ?? Math.random,
  };
}

function validateHeartbeat<T>(heartbeat: HeartbeatOptions<T> | undefined) {
  if (!heartbeat) {return;}

  if (!Number.isFinite(heartbeat.intervalMs) || heartbeat.intervalMs <= 0) {
    throw new RangeError('heartbeat.intervalMs must be a positive finite number');
  }

  if (!Number.isFinite(heartbeat.timeoutMs) || heartbeat.timeoutMs <= 0) {
    throw new RangeError('heartbeat.timeoutMs must be a positive finite number');
  }
}

interface Subscription {
  readonly topic: string;
  readonly payload: unknown;
  readonly listener: (message: unknown) => void;
}

/**
 * Browser WebSocket lifecycle supervisor. It owns connection generations,
 * reconnect scheduling, heartbeat liveness and subscription restoration.
 *
 * Message framing and server-specific subscription semantics are injected;
 * Sockker does not impose a wire protocol.
 */
export class WebSocketClient<TMessage = unknown> {
  readonly #options: WebSocketClientOptions<TMessage>;
  readonly #reconnect: ReturnType<typeof validateReconnect>;
  readonly #subscriptions = new Map<string, Set<Subscription>>();
  readonly #setTimeout: typeof setTimeout;
  readonly #clearTimeout: typeof clearTimeout;
  readonly #setInterval: typeof setInterval;
  readonly #clearInterval: typeof clearInterval;

  #socket: WebSocketLike | undefined;
  #state: ConnectionState = 'idle';
  #generation = 0;
  #attempt = 0;
  #hasConnected = false;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  #heartbeatTimeout: ReturnType<typeof setTimeout> | undefined;
  #closed = false;
  #lastPongAt = 0;

  constructor(options: WebSocketClientOptions<TMessage>) {
    this.#options = options;
    this.#reconnect = validateReconnect(options.reconnect);
    validateHeartbeat(options.heartbeat);
    this.#setTimeout = options.setTimeout ?? setTimeout;
    this.#clearTimeout = options.clearTimeout ?? clearTimeout;
    this.#setInterval = options.setInterval ?? setInterval;
    this.#clearInterval = options.clearInterval ?? clearInterval;
  }

  get state(): ConnectionState {
    return this.#state;
  }

  get bufferedAmount(): number {
    return this.#socket?.bufferedAmount ?? 0;
  }

  async connect(): Promise<void> {
    if (this.#closed) {throw new WebSocketClientClosedError();}

    if (this.#state === 'connecting' || this.#state === 'connected') {return;}

    this.#clearReconnectTimer();
    await this.#open(++this.#generation);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.#closed) {throw new WebSocketClientClosedError();}

    if (!this.#socket || this.#socket.readyState !== OPEN) {
      throw new WebSocketNotConnectedError();
    }

    this.#socket.send(data);
  }

  subscribe(
    topic: string,
    listener: (message: TMessage) => void,
    payload?: unknown,
  ): () => void {
    if (this.#closed) {throw new WebSocketClientClosedError();}

    if (!topic.trim()) {throw new TypeError('topic must be a non-empty string');}

    const subscription: Subscription = {
      topic,
      payload,
      listener: listener as (message: unknown) => void,
    };
    const listeners = this.#subscriptions.get(topic) ?? new Set<Subscription>();

    listeners.add(subscription);
    this.#subscriptions.set(topic, listeners);

    if (this.#state === 'connected') {this.#sendSubscribe(subscription);}

    return () => {
      const current = this.#subscriptions.get(topic);

      if (!current?.delete(subscription)) {return;}

      if (current.size === 0) {
        this.#subscriptions.delete(topic);
        const frame = this.#options.subscriptions?.encodeUnsubscribe?.(topic);

        if (frame && this.#state === 'connected') {this.send(frame);}
      }
    };
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) {return;}

    this.#closed = true;
    this.#generation += 1;
    this.#clearReconnectTimer();
    this.#stopHeartbeat();
    const socket = this.#socket;

    this.#socket = undefined;
    this.#setState('closed');
    socket?.close(code, reason);
  }

  async #open(generation: number): Promise<void> {
    if (this.#closed || generation !== this.#generation) {return;}

    this.#setState('connecting');

    try {
      await this.#options.beforeConnect?.();

      if (this.#closed || generation !== this.#generation) {return;}

      const url = typeof this.#options.url === 'function'
        ? await this.#options.url()
        : this.#options.url;

      if (this.#closed || generation !== this.#generation) {return;}

      const factory = this.#options.webSocketFactory ?? defaultFactory;
      const socket = factory(url, this.#options.protocols);

      this.#socket = socket;

      socket.onopen = () => {
        if (!this.#isCurrent(socket, generation)) {return;}

        this.#attempt = 0;
        this.#setState('connected');
        this.#restoreSubscriptions();
        this.#startHeartbeat();

        const reconnected = this.#hasConnected;

        this.#hasConnected = true;
        void Promise.resolve(this.#options.onConnected?.({ reconnected })).catch((cause: unknown) => {
          this.#options.onError?.(asError(cause));
        });
      };

      socket.onmessage = (event) => {
        if (!this.#isCurrent(socket, generation)) {return;}

        this.#handleMessage(event.data);
      };

      socket.onerror = (event) => {
        if (!this.#isCurrent(socket, generation)) {return;}

        this.#options.onError?.(new Error(`WebSocket error: ${event.type}`));
      };

      socket.onclose = () => {
        if (!this.#isCurrent(socket, generation)) {return;}

        this.#socket = undefined;
        this.#stopHeartbeat();

        if (this.#closed) {return;}

        this.#scheduleReconnect();
      };
    } catch (cause) {
      if (generation !== this.#generation || this.#closed) {return;}

      this.#options.onError?.(asError(cause));
      this.#scheduleReconnect();
    }
  }

  #handleMessage(data: unknown): void {
    let message: TMessage;

    try {
      message = this.#options.subscriptions?.decodeMessage
        ? this.#options.subscriptions.decodeMessage(data)
        : data as TMessage;
    } catch (cause) {
      this.#options.onError?.(asError(cause));

      return;
    }

    const heartbeat = this.#options.heartbeat;

    if (heartbeat?.isPong(message)) {
      this.#lastPongAt = Date.now();

      if (this.#heartbeatTimeout) {
        this.#clearTimeout(this.#heartbeatTimeout);
        this.#heartbeatTimeout = undefined;
      }

      return;
    }

    this.#options.onMessage?.(message);

    for (const [topic, listeners] of this.#subscriptions) {
      if (
        this.#options.subscriptions?.matchesMessage &&
        !this.#options.subscriptions.matchesMessage(message, topic)
      ) {
        continue;
      }

      for (const subscription of listeners) {
        subscription.listener(message);
      }
    }
  }

  #restoreSubscriptions(): void {
    for (const listeners of this.#subscriptions.values()) {
      for (const subscription of listeners) {this.#sendSubscribe(subscription);}
    }
  }

  #sendSubscribe(subscription: Subscription): void {
    const encode = this.#options.subscriptions?.encodeSubscribe;

    if (!encode) {
      this.#options.onError?.(new Error('subscriptions.encodeSubscribe is required to send subscriptions'));

      return;
    }

    this.send(encode(subscription.topic, subscription.payload));
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    const heartbeat = this.#options.heartbeat;

    if (!heartbeat) {return;}

    this.#lastPongAt = Date.now();
    this.#heartbeatTimer = this.#setInterval(() => {
      if (this.#state !== 'connected') {return;}

      this.#lastPongAt = Date.now();

      try {
        this.send(heartbeat.createPing());
      } catch (cause) {
        this.#options.onError?.(asError(cause));
        this.#socket?.close();

        return;
      }

      if (this.#heartbeatTimeout) {this.#clearTimeout(this.#heartbeatTimeout);}

      this.#heartbeatTimeout = this.#setTimeout(() => {
        this.#heartbeatTimeout = undefined;

        if (Date.now() - this.#lastPongAt >= heartbeat.timeoutMs) {
          this.#socket?.close();
        }
      }, heartbeat.timeoutMs);
    }, heartbeat.intervalMs);
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer) {this.#clearInterval(this.#heartbeatTimer);}

    if (this.#heartbeatTimeout) {this.#clearTimeout(this.#heartbeatTimeout);}

    this.#heartbeatTimer = undefined;
    this.#heartbeatTimeout = undefined;
  }

  #scheduleReconnect(): void {
    if (this.#closed || !this.#reconnect.enabled) {
      this.#setState(this.#closed ? 'closed' : 'idle');

      return;
    }

    if (this.#attempt >= this.#reconnect.maxAttempts) {
      this.#setState('closed');
      this.#closed = true;

      return;
    }

    const exponent = Math.min(this.#attempt, 30);
    const ceiling = Math.min(
      this.#reconnect.maxDelayMs,
      this.#reconnect.initialDelayMs * 2 ** exponent,
    );
    const random = this.#reconnect.random();
    const jitter = Math.min(1, Math.max(0, random));
    const delay = ceiling * jitter;

    this.#attempt += 1;
    this.#setState('backoff');
    this.#reconnectTimer = this.#setTimeout(() => {
      this.#reconnectTimer = undefined;

      if (this.#closed) {return;}

      void this.#open(++this.#generation);
    }, delay);
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) {this.#clearTimeout(this.#reconnectTimer);}

    this.#reconnectTimer = undefined;
  }

  #isCurrent(socket: WebSocketLike, generation: number): boolean {
    return !this.#closed && generation === this.#generation && socket === this.#socket;
  }

  #setState(state: ConnectionState): void {
    if (this.#state === state) {return;}

    this.#state = state;
    this.#options.onStateChange?.(state);
  }
}
