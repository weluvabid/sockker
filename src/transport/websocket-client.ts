import type {
  ConnectionState,
  HeartbeatOptions,
  ReconnectOptions,
  WebSocketClientOptions,
  WebSocketLike,
  MessageQueueStats,
  SendQueueStats,
} from './types.js';
import { RingQueue } from './ring-queue.js';
import {
  WebSocketClientClosedError,
  WebSocketNotConnectedError,
  WebSocketQueueOverflowError,
  WebSocketSendQueueAbortedError,
  WebSocketSendQueueOverflowError,
} from './types.js';

const OPEN = 1;
const textEncoder = new TextEncoder();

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

  if (!(
    maxAttempts === Number.POSITIVE_INFINITY ||
    (Number.isSafeInteger(maxAttempts) && maxAttempts >= 0)
  )) {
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
  if (!heartbeat) {
    return;
  }

  if (!Number.isFinite(heartbeat.intervalMs) || heartbeat.intervalMs <= 0) {
    throw new RangeError('heartbeat.intervalMs must be a positive finite number');
  }

  if (!Number.isFinite(heartbeat.timeoutMs) || heartbeat.timeoutMs <= 0) {
    throw new RangeError('heartbeat.timeoutMs must be a positive finite number');
  }
}

interface QueuedSend {
  readonly data: string | ArrayBuffer | Blob | ArrayBufferView;
  readonly bytes: number;
}

function getSendDataBytes(data: string | ArrayBufferLike | Blob | ArrayBufferView): number {
  if (typeof data === 'string') {
    return textEncoder.encode(data).byteLength;
  }

  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return data.size;
  }

  return data instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)
    ? data.byteLength
    : (data as ArrayBufferView).byteLength;
}

function snapshotSendData(
  data: string | ArrayBufferLike | Blob | ArrayBufferView,
  bytes: number,
): QueuedSend {
  if (typeof data === 'string') {
    return { data, bytes };
  }

  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return { data, bytes };
  }

  if (
    data instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)
  ) {
    const copy = new Uint8Array(data.byteLength);

    copy.set(new Uint8Array(data));

    return { data: copy, bytes };
  }

  const view = data as ArrayBufferView;
  const copy = new Uint8Array(view.byteLength);

  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));

  return { data: copy, bytes };
}

interface Subscription {
  readonly topic: string;
  readonly payload: unknown;
  readonly listener: (message: unknown) => void | Promise<void>;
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
  readonly #maxPendingMessages: number;
  readonly #maxBufferedAmount: number;
  readonly #maxQueuedMessages: number;
  readonly #maxQueuedBytes: number;
  readonly #sendFlushIntervalMs: number;
  readonly #queuedSends: RingQueue<QueuedSend>;
  #queuedSendBytes = 0;
  #sendQueueHighWaterMark = 0;
  #sendQueueOverflowCount = 0;
  #sendFlushTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #pendingMessages: RingQueue<{ readonly message: TMessage }>;
  #drainingMessages = false;
  #activeMessages = 0;
  #queueHighWaterMark = 0;
  #queueOverflowCount = 0;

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
  #openingPromise: Promise<void> | undefined;

  constructor(options: WebSocketClientOptions<TMessage>) {
    this.#options = options;
    this.#reconnect = validateReconnect(options.reconnect);
    validateHeartbeat(options.heartbeat);
    this.#maxPendingMessages = options.maxPendingMessages ?? 1_024;
    this.#maxBufferedAmount = options.maxBufferedAmount ?? 1_048_576;
    this.#maxQueuedMessages = options.maxQueuedMessages ?? 256;
    this.#maxQueuedBytes = options.maxQueuedBytes ?? 4_194_304;
    this.#sendFlushIntervalMs = options.sendFlushIntervalMs ?? 10;
    this.#queuedSends = new RingQueue(this.#maxQueuedMessages);
    this.#pendingMessages = new RingQueue(this.#maxPendingMessages);

    for (const [name, value] of [
      ['maxBufferedAmount', this.#maxBufferedAmount],
      ['maxQueuedMessages', this.#maxQueuedMessages],
      ['maxQueuedBytes', this.#maxQueuedBytes],
      ['sendFlushIntervalMs', this.#sendFlushIntervalMs],
    ] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive safe integer`);
      }
    }

    if (!Number.isSafeInteger(this.#maxPendingMessages) || this.#maxPendingMessages <= 0) {
      throw new RangeError('maxPendingMessages must be a positive safe integer');
    }

    this.#setTimeout = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    this.#clearTimeout = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    this.#setInterval = options.setInterval ?? globalThis.setInterval.bind(globalThis);
    this.#clearInterval = options.clearInterval ?? globalThis.clearInterval.bind(globalThis);
  }

  get state(): ConnectionState {
    return this.#state;
  }

  get bufferedAmount(): number {
    return this.#socket?.bufferedAmount ?? 0;
  }

  connect(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new WebSocketClientClosedError());
    }

    if (this.#state === 'connected') {
      return Promise.resolve();
    }

    if (this.#openingPromise) {
      return this.#openingPromise;
    }

    this.#clearReconnectTimer();

    return this.#startOpen(++this.#generation);
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.#closed) {
      throw new WebSocketClientClosedError();
    }

    if (!this.#socket || this.#socket.readyState !== OPEN) {
      throw new WebSocketNotConnectedError();
    }

    if (this.#queuedSends.empty && this.#socket.bufferedAmount < this.#maxBufferedAmount) {
      this.#socket.send(data);

      return;
    }

    const bytes = getSendDataBytes(data);

    if (this.#queuedSends.full || bytes > this.#maxQueuedBytes - this.#queuedSendBytes) {
      this.#sendQueueOverflowCount += 1;
      this.#notifySendQueueChange();
      throw new WebSocketSendQueueOverflowError(this.#maxQueuedMessages, this.#maxQueuedBytes);
    }

    const queued = snapshotSendData(data, bytes);

    if (!this.#queuedSends.push(queued)) {
      this.#sendQueueOverflowCount += 1;
      this.#notifySendQueueChange();
      throw new WebSocketSendQueueOverflowError(this.#maxQueuedMessages, this.#maxQueuedBytes);
    }

    this.#queuedSendBytes += queued.bytes;
    this.#sendQueueHighWaterMark = Math.max(this.#sendQueueHighWaterMark, this.#queuedSends.size);
    this.#notifySendQueueChange();
    this.#scheduleSendFlush();
  }

  subscribe(
    topic: string,
    listener: (message: TMessage) => void | Promise<void>,
    payload?: unknown,
  ): () => void {
    if (this.#closed) {
      throw new WebSocketClientClosedError();
    }

    if (!topic.trim()) {
      throw new TypeError('topic must be a non-empty string');
    }

    const subscription: Subscription = {
      topic,
      payload,
      listener: listener as (message: unknown) => void | Promise<void>,
    };
    const listeners = this.#subscriptions.get(topic) ?? new Set<Subscription>();

    listeners.add(subscription);
    this.#subscriptions.set(topic, listeners);

    if (this.#state === 'connected') {
      this.#sendSubscribe(subscription);
    }

    return () => {
      const current = this.#subscriptions.get(topic);

      if (!current?.delete(subscription)) {
        return;
      }

      if (current.size === 0) {
        this.#subscriptions.delete(topic);
        const frame = this.#options.subscriptions?.encodeUnsubscribe?.(topic);

        if (frame && this.#state === 'connected') {
          this.send(frame);
        }
      }
    };
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    this.#generation += 1;
    this.#clearReconnectTimer();
    this.#stopHeartbeat();
    this.#clearSendFlushTimer();
    this.#abortQueuedSends();
    this.#pendingMessages.clear();
    this.#notifyQueueChange();
    const socket = this.#socket;

    this.#socket = undefined;
    this.#setState('closed');
    socket?.close(code, reason);
  }

  #startOpen(generation: number): Promise<void> {
    if (this.#openingPromise) {
      return this.#openingPromise;
    }

    const task = Promise.resolve().then(() => this.#open(generation));

    this.#openingPromise = task;
    void task.then(
      () => {
        if (this.#openingPromise === task) {
          this.#openingPromise = undefined;
        }
      },
      () => {
        if (this.#openingPromise === task) {
          this.#openingPromise = undefined;
        }
      },
    );

    return task;
  }

  async #open(generation: number): Promise<void> {
    if (this.#closed || generation !== this.#generation) {
      return;
    }

    this.#setState('connecting');

    try {
      await this.#options.beforeConnect?.();

      if (this.#closed || generation !== this.#generation) {
        return;
      }

      const url =
        typeof this.#options.url === 'function' ? await this.#options.url() : this.#options.url;

      if (this.#closed || generation !== this.#generation) {
        return;
      }

      const factory = this.#options.webSocketFactory ?? defaultFactory;
      const socket = factory(url, this.#options.protocols);

      this.#socket = socket;

      socket.onopen = () => {
        if (!this.#isCurrent(socket, generation)) {
          return;
        }

        this.#attempt = 0;
        this.#setState('connected');

        if (!this.#isCurrent(socket, generation)) {
          return;
        }

        this.#restoreSubscriptions();
        this.#startHeartbeat();
        this.#flushQueuedSends();

        const reconnected = this.#hasConnected;

        this.#hasConnected = true;
        void Promise.resolve(this.#options.onConnected?.({ reconnected })).catch(
          (cause: unknown) => {
            this.#reportError(cause);
          },
        );
      };

      socket.onmessage = (event) => {
        if (!this.#isCurrent(socket, generation)) {
          return;
        }

        this.#handleMessage(event.data);
      };

      socket.onerror = (event) => {
        if (!this.#isCurrent(socket, generation)) {
          return;
        }

        this.#reportError(new Error(`WebSocket error: ${event.type}`));
      };

      socket.onclose = () => {
        if (!this.#isCurrent(socket, generation)) {
          return;
        }

        this.#socket = undefined;
        this.#stopHeartbeat();
        this.#clearSendFlushTimer();
        this.#abortQueuedSends();

        if (this.#closed) {
          return;
        }

        this.#scheduleReconnect();
      };
    } catch (cause) {
      if (generation !== this.#generation || this.#closed) {
        return;
      }

      this.#reportError(cause);
      this.#scheduleReconnect();
    }
  }

  #handleMessage(data: unknown): void {
    let message: TMessage;

    try {
      message = this.#options.subscriptions?.decodeMessage
        ? this.#options.subscriptions.decodeMessage(data)
        : (data as TMessage);
    } catch (cause) {
      this.#reportError(cause);

      return;
    }

    const heartbeat = this.#options.heartbeat;

    let isPong = false;

    try {
      isPong = heartbeat?.isPong(message) ?? false;
    } catch (cause) {
      this.#reportError(cause);
    }

    if (this.#closed) {
      return;
    }

    if (isPong) {
      this.#lastPongAt = Date.now();

      if (this.#heartbeatTimeout) {
        this.#clearTimeout(this.#heartbeatTimeout);
        this.#heartbeatTimeout = undefined;
      }

      return;
    }

    if (this.#pendingMessages.size + this.#activeMessages >= this.#maxPendingMessages) {
      this.#queueOverflowCount += 1;
      this.#notifyQueueChange();
      this.#reportError(new WebSocketQueueOverflowError(this.#maxPendingMessages));
      // Stop receiving from this connection. The event that exceeded capacity
      // is deliberately not accepted; recovery must resume from the committed cursor.
      this.#socket?.close();

      return;
    }

    if (!this.#pendingMessages.push({ message })) {
      this.#queueOverflowCount += 1;
      this.#notifyQueueChange();
      this.#reportError(new WebSocketQueueOverflowError(this.#maxPendingMessages));
      this.#socket?.close();

      return;
    }

    this.#queueHighWaterMark = Math.max(this.#queueHighWaterMark, this.#pendingMessages.size);
    this.#notifyQueueChange();
    this.#scheduleMessageDrain();
  }

  #scheduleMessageDrain(): void {
    if (this.#drainingMessages) {
      return;
    }

    this.#drainingMessages = true;
    queueMicrotask(() => {
      void this.#drainMessages().catch((cause: unknown) => {
        this.#reportError(cause);
      });
    });
  }

  async #drainMessages(): Promise<void> {
    try {
      while (!this.#pendingMessages.empty && !this.#closed) {
        const entry = this.#pendingMessages.shift();

        if (!entry) {
          continue;
        }

        this.#activeMessages = 1;
        this.#notifyQueueChange();
        const { message } = entry;

        try {
          try {
            const result = this.#options.onMessage?.(message);

            if (result && typeof result.then === 'function') {
              await result;
            }
          } catch (cause) {
            this.#reportError(cause);
          }

          for (const [topic, listeners] of this.#subscriptions) {
            try {
              if (
                this.#options.subscriptions?.matchesMessage &&
                !this.#options.subscriptions.matchesMessage(message, topic)
              ) {
                continue;
              }
            } catch (cause) {
              this.#reportError(cause);
              continue;
            }

            for (const subscription of [...listeners]) {
              try {
                const result = subscription.listener(message);

                if (result && typeof result.then === 'function') {
                  await result;
                }
              } catch (cause) {
                this.#reportError(cause);
              }
            }
          }
        } finally {
          this.#activeMessages = 0;
          this.#notifyQueueChange();
        }
      }
    } finally {
      this.#drainingMessages = false;

      if (!this.#pendingMessages.empty && !this.#closed) {
        this.#scheduleMessageDrain();
      }
    }
  }

  #scheduleSendFlush(): void {
    if (this.#sendFlushTimer !== undefined || this.#closed || this.#queuedSends.empty) {
      return;
    }

    this.#sendFlushTimer = this.#setTimeout(() => {
      this.#sendFlushTimer = undefined;
      this.#flushQueuedSends();
    }, this.#sendFlushIntervalMs);
  }

  #flushQueuedSends(): void {
    const socket = this.#socket;

    if (!socket || socket.readyState !== OPEN || this.#closed) {
      return;
    }

    while (!this.#queuedSends.empty && socket.bufferedAmount < this.#maxBufferedAmount) {
      const queued = this.#queuedSends.peek();

      if (!queued) {
        break;
      }

      try {
        socket.send(queued.data);
      } catch (cause) {
        this.#reportError(cause);
        socket.close();

        return;
      }

      this.#queuedSends.shift();
      this.#queuedSendBytes -= queued.bytes;
      this.#notifySendQueueChange();
    }

    if (!this.#queuedSends.empty) {
      this.#scheduleSendFlush();
    }
  }

  #clearSendFlushTimer(): void {
    if (this.#sendFlushTimer !== undefined) {
      this.#clearTimeout(this.#sendFlushTimer);
    }

    this.#sendFlushTimer = undefined;
  }

  #notifySendQueueChange(): void {
    const observer = this.#options.onSendQueueChange;

    if (!observer) {
      return;
    }

    const stats: SendQueueStats = {
      pending: this.#queuedSends.size,
      pendingBytes: this.#queuedSendBytes,
      capacityMessages: this.#maxQueuedMessages,
      capacityBytes: this.#maxQueuedBytes,
      highWaterMark: this.#sendQueueHighWaterMark,
      overflowCount: this.#sendQueueOverflowCount,
    };

    try {
      observer(stats);
    } catch (cause) {
      this.#reportError(cause);
    }
  }

  #abortQueuedSends(): void {
    if (this.#queuedSends.empty) {
      return;
    }

    const discardedMessages = this.#queuedSends.size;
    const discardedBytes = this.#queuedSendBytes;

    this.#queuedSends.clear();
    this.#queuedSendBytes = 0;
    this.#notifySendQueueChange();
    this.#reportError(new WebSocketSendQueueAbortedError(discardedMessages, discardedBytes));
  }

  #reportError(cause: unknown): void {
    try {
      this.#options.onError?.(asError(cause));
    } catch {
      // Error reporting must not destabilize transport lifecycle callbacks.
    }
  }

  #notifyQueueChange(): void {
    const observer = this.#options.onQueueChange;

    if (!observer) {
      return;
    }

    const stats: MessageQueueStats = {
      // `pending` describes messages waiting to be dispatched. Capacity
      // enforcement separately includes the message currently in-flight.
      pending: this.#pendingMessages.size,
      capacity: this.#maxPendingMessages,
      highWaterMark: this.#queueHighWaterMark,
      overflowCount: this.#queueOverflowCount,
    };

    try {
      observer(stats);
    } catch (cause) {
      this.#reportError(cause);
    }
  }

  #restoreSubscriptions(): void {
    for (const listeners of this.#subscriptions.values()) {
      for (const subscription of listeners) {
        try {
          this.#sendSubscribe(subscription);
        } catch (cause) {
          this.#reportError(cause);
        }
      }
    }
  }

  #sendSubscribe(subscription: Subscription): void {
    const encode = this.#options.subscriptions?.encodeSubscribe;

    if (!encode) {
      this.#reportError(
        new Error('subscriptions.encodeSubscribe is required to send subscriptions'),
      );

      return;
    }

    this.send(encode(subscription.topic, subscription.payload));
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat();
    const heartbeat = this.#options.heartbeat;

    if (!heartbeat) {
      return;
    }

    this.#lastPongAt = Date.now();
    this.#heartbeatTimer = this.#setInterval(() => {
      if (this.#state !== 'connected') {
        return;
      }

      this.#lastPongAt = Date.now();

      try {
        this.send(heartbeat.createPing());
      } catch (cause) {
        this.#reportError(cause);
        this.#socket?.close();

        return;
      }

      if (this.#heartbeatTimeout) {
        this.#clearTimeout(this.#heartbeatTimeout);
      }

      this.#heartbeatTimeout = this.#setTimeout(() => {
        this.#heartbeatTimeout = undefined;

        if (Date.now() - this.#lastPongAt >= heartbeat.timeoutMs) {
          this.#socket?.close();
        }
      }, heartbeat.timeoutMs);
    }, heartbeat.intervalMs);
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer) {
      this.#clearInterval(this.#heartbeatTimer);
    }

    if (this.#heartbeatTimeout) {
      this.#clearTimeout(this.#heartbeatTimeout);
    }

    this.#heartbeatTimer = undefined;
    this.#heartbeatTimeout = undefined;
  }

  #scheduleReconnect(): void {
    if (this.#closed || !this.#reconnect.enabled) {
      this.#setState(this.#closed ? 'closed' : 'idle');

      return;
    }

    if (this.#attempt >= this.#reconnect.maxAttempts) {
      this.#closed = true;
      this.#setState('closed');

      return;
    }

    const exponent = Math.min(this.#attempt, 30);
    const ceiling = Math.min(
      this.#reconnect.maxDelayMs,
      this.#reconnect.initialDelayMs * 2 ** exponent,
    );
    let random: number;

    try {
      random = this.#reconnect.random();
    } catch (cause) {
      this.#reportError(cause);
      this.#scheduleReconnectWithDelay(ceiling);

      return;
    }

    if (!Number.isFinite(random)) {
      this.#reportError(new RangeError('reconnect.random must return a finite number'));
      this.#scheduleReconnectWithDelay(ceiling);

      return;
    }

    const jitter = Math.min(1, Math.max(0, random));
    const delay = ceiling * jitter;

    this.#scheduleReconnectWithDelay(delay);
  }

  #scheduleReconnectWithDelay(delay: number): void {
    this.#attempt += 1;
    const generation = this.#generation;

    this.#setState('backoff');

    if (this.#closed || generation !== this.#generation) {
      return;
    }

    this.#reconnectTimer = this.#setTimeout(() => {
      this.#reconnectTimer = undefined;

      if (this.#closed) {
        return;
      }

      void this.#startOpen(++this.#generation).catch((cause: unknown) => this.#reportError(cause));
    }, delay);
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer) {
      this.#clearTimeout(this.#reconnectTimer);
    }

    this.#reconnectTimer = undefined;
  }

  #isCurrent(socket: WebSocketLike, generation: number): boolean {
    return !this.#closed && generation === this.#generation && socket === this.#socket;
  }

  #setState(state: ConnectionState): void {
    if (this.#state === state) {
      return;
    }

    this.#state = state;

    try {
      this.#options.onStateChange?.(state);
    } catch (cause) {
      this.#reportError(cause);
    }
  }
}
