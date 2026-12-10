import { describe, expect, it, vi } from 'vitest';
import { WebSocketClient } from './websocket-client.js';
import {
  WebSocketQueueOverflowError,
  WebSocketSendQueueAbortedError,
  WebSocketSendQueueOverflowError,
} from './types.js';
import type { WebSocketLike } from './types.js';

class FakeSocket implements WebSocketLike {
  readyState = 0;
  bufferedAmount = 0;
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  readonly sent: string[] = [];
  closed = false;

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    this.sent.push(String(data));
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ type: 'close' } as CloseEvent);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({ type: 'open' } as Event);
  }

  message(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe('WebSocketClient', () => {
  it('shares concurrent connection startup', async () => {
    const socket = new FakeSocket();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const beforeConnect = vi.fn(async () => gate);
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      beforeConnect,
    });

    const first = client.connect();
    const second = client.connect();

    expect(second).toBe(first);
    expect(beforeConnect).not.toHaveBeenCalled();
    release();
    await Promise.all([first, second]);
    expect(beforeConnect).toHaveBeenCalledTimes(1);
    client.close();
  });

  it('isolates state observer failures from connection lifecycle', async () => {
    const socket = new FakeSocket();
    const errors: Error[] = [];
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      onStateChange: () => {
        throw new Error('observer failed');
      },
      onError: (error) => errors.push(error),
    });

    await client.connect();
    socket.open();

    expect(client.state).toBe('connected');
    expect(errors.some((error) => error.message === 'observer failed')).toBe(true);
    client.close();
  });

  it('connects and sends application messages', async () => {
    const socket = new FakeSocket();
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
    });

    await client.connect();
    socket.open();

    expect(client.state).toBe('connected');
    client.send('hello');
    expect(socket.sent).toEqual(['hello']);
    client.close();
  });

  it('restores subscriptions after a connection opens', async () => {
    const socket = new FakeSocket();
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      subscriptions: {
        encodeSubscribe: (topic) => `SUB:${topic}`,
        encodeUnsubscribe: (topic) => `UNSUB:${topic}`,
      },
    });

    const unsubscribe = client.subscribe('orders', () => undefined);

    await client.connect();
    socket.open();

    expect(socket.sent).toEqual(['SUB:orders']);
    unsubscribe();
    expect(socket.sent).toEqual(['SUB:orders', 'UNSUB:orders']);
    client.close();
  });

  it('dispatches messages to global and topic listeners', async () => {
    const socket = new FakeSocket();
    const onMessage = vi.fn();
    const listener = vi.fn();
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      onMessage,
    });

    client.subscribe('events', listener);
    await client.connect();
    socket.open();
    socket.message({ value: 42 });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onMessage).toHaveBeenCalledWith({ value: 42 });
    expect(listener).toHaveBeenCalledWith({ value: 42 });
    client.close();
  });

  it('filters subscription listeners using the configured topic matcher', async () => {
    const socket = new FakeSocket();
    const orders = vi.fn();
    const users = vi.fn();
    const client = new WebSocketClient<{ topic: string }>({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      subscriptions: {
        encodeSubscribe: (topic) => `SUB:${topic}`,
        matchesMessage: (message, topic) => message.topic === topic,
      },
    });

    client.subscribe('orders', orders);
    client.subscribe('users', users);
    await client.connect();
    socket.open();
    socket.message({ topic: 'orders' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(orders).toHaveBeenCalledTimes(1);
    expect(users).not.toHaveBeenCalled();
    client.close();
  });

  it('serializes asynchronous consumers and reports bounded queue pressure', async () => {
    const socket = new FakeSocket();
    const order: number[] = [];
    const snapshots: Array<{
      pending: number;
      capacity: number;
      highWaterMark: number;
      overflowCount: number;
    }> = [];
    let releaseFirst: (() => void) | undefined;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const client = new WebSocketClient<number>({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      maxPendingMessages: 3,
      onQueueChange: (stats) => snapshots.push(stats),
      onMessage: async (message) => {
        order.push(message);

        if (message === 1) {
          await first;
        }
      },
    });

    await client.connect();
    socket.open();
    socket.message(1);
    await Promise.resolve();
    socket.message(2);
    socket.message(3);
    expect(order).toEqual([1]);
    expect(snapshots.at(-1)?.pending).toBe(2);

    releaseFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([1, 2, 3]);
    expect(snapshots.at(-1)?.pending).toBe(0);
    expect(snapshots.some((stats) => stats.highWaterMark === 2)).toBe(true);
    client.close();
  });

  it('closes the connection and reports overflow instead of silently dropping queued events', async () => {
    const socket = new FakeSocket();
    const errors: Error[] = [];
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const client = new WebSocketClient<number>({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      maxPendingMessages: 1,
      onError: (error) => errors.push(error),
      onMessage: async () => blocked,
    });

    await client.connect();
    socket.open();
    socket.message(1);
    await Promise.resolve();
    socket.message(2);

    expect(errors[0]).toBeInstanceOf(WebSocketQueueOverflowError);
    expect(socket.closed).toBe(true);
    release?.();
    client.close();
  });

  it('bounds outbound buffering and flushes when the browser send buffer drains', async () => {
    vi.useFakeTimers();

    try {
      const socket = new FakeSocket();

      socket.bufferedAmount = 8;
      const queueSnapshots: Array<{
        pending: number;
        pendingBytes: number;
        overflowCount: number;
      }> = [];
      const client = new WebSocketClient({
        url: 'wss://example.test',
        webSocketFactory: () => socket,
        reconnect: { enabled: false },
        maxBufferedAmount: 8,
        maxQueuedMessages: 2,
        maxQueuedBytes: 8,
        sendFlushIntervalMs: 5,
        onSendQueueChange: (stats) => queueSnapshots.push(stats),
      });

      await client.connect();
      socket.open();
      client.send('one');
      client.send('two');
      expect(socket.sent).toEqual([]);
      expect(() => client.send('three')).toThrow(WebSocketSendQueueOverflowError);
      expect(queueSnapshots.at(-1)).toMatchObject({
        pending: 2,
        pendingBytes: 6,
        overflowCount: 1,
      });

      socket.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(5);
      expect(socket.sent).toEqual(['one', 'two']);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('snapshots queued binary views before the caller can mutate them', async () => {
    vi.useFakeTimers();

    try {
      const socket = new FakeSocket();

      socket.bufferedAmount = 10;
      const client = new WebSocketClient({
        url: 'wss://example.test',
        webSocketFactory: () => socket,
        reconnect: { enabled: false },
        maxBufferedAmount: 8,
        sendFlushIntervalMs: 5,
      });

      await client.connect();
      socket.open();
      const bytes = new Uint8Array([1, 2, 3]);

      client.send(bytes);
      bytes[0] = 9;
      socket.bufferedAmount = 0;
      await vi.advanceTimersByTimeAsync(5);

      expect(socket.sent).toEqual(['1,2,3']);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports queued sends aborted on disconnect', async () => {
    const socket = new FakeSocket();

    socket.bufferedAmount = 10;
    const errors: Error[] = [];
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      maxBufferedAmount: 8,
      onError: (error) => errors.push(error),
    });

    await client.connect();
    socket.open();
    client.send('queued');
    socket.readyState = 3;
    socket.onclose?.({ type: 'close' } as CloseEvent);

    expect(errors[0]).toBeInstanceOf(WebSocketSendQueueAbortedError);
    expect((errors[0] as WebSocketSendQueueAbortedError).discardedBytes).toBe(6);
    client.close();
  });

  it('publishes exact queued-message counts when disconnect clears the outbound queue', async () => {
    const socket = new FakeSocket();

    socket.bufferedAmount = 10;
    const errors: Error[] = [];
    const queueSnapshots: Array<{ pending: number; pendingBytes: number }> = [];
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      maxBufferedAmount: 8,
      onError: (error) => errors.push(error),
      onSendQueueChange: (stats) =>
        queueSnapshots.push({ pending: stats.pending, pendingBytes: stats.pendingBytes }),
    });

    await client.connect();
    socket.open();
    client.send('queued');
    client.send('second');
    socket.readyState = 3;
    socket.onclose?.({ type: 'close' } as CloseEvent);

    const aborted = errors.find(
      (error): error is WebSocketSendQueueAbortedError =>
        error instanceof WebSocketSendQueueAbortedError,
    );

    expect(aborted).toBeDefined();
    expect(aborted?.discardedMessages).toBe(2);
    expect(aborted?.discardedBytes).toBe(12);
    expect(queueSnapshots.at(-1)).toEqual({ pending: 0, pendingBytes: 0 });
    expect(
      queueSnapshots.some((snapshot) => snapshot.pending === 2 && snapshot.pendingBytes === 12),
    ).toBe(true);
    client.close();
  });

  it('does not resend queued messages after reconnect', async () => {
    vi.useFakeTimers();

    try {
      const firstSocket = new FakeSocket();
      const secondSocket = new FakeSocket();
      const sockets = [firstSocket, secondSocket];
      const errors: Error[] = [];
      const client = new WebSocketClient({
        url: 'wss://example.test',
        webSocketFactory: () => sockets.shift() ?? new FakeSocket(),
        reconnect: {
          enabled: true,
          initialDelayMs: 5,
          maxDelayMs: 5,
          random: () => 0.5,
        },
        maxBufferedAmount: 8,
        onError: (error) => errors.push(error),
      });

      await client.connect();
      firstSocket.open();
      firstSocket.bufferedAmount = 10;
      client.send('queued');
      firstSocket.close();

      expect(errors.find((error) => error instanceof WebSocketSendQueueAbortedError)).toMatchObject(
        {
          discardedMessages: 1,
          discardedBytes: 6,
        },
      );

      await vi.advanceTimersByTimeAsync(5);
      secondSocket.open();

      expect(secondSocket.sent).toEqual([]);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps inbound processing bounded during a sustained burst', async () => {
    const socket = new FakeSocket();
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delivered: number[] = [];
    const client = new WebSocketClient<number>({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      maxPendingMessages: 10_001,
      onMessage: async (message) => {
        delivered.push(message);

        if (message === 0) {
          await blocked;
        }
      },
    });

    await client.connect();
    socket.open();
    socket.message(0);
    await Promise.resolve();

    for (let message = 1; message <= 10_000; message += 1) {
      socket.message(message);
    }

    expect(delivered).toEqual([0]);
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(delivered).toHaveLength(10_001);
    expect(delivered[0]).toBe(0);
    expect(delivered.at(-1)).toBe(10_000);
    client.close();
  });

  it('reconnects with full jitter after an unexpected close', async () => {
    vi.useFakeTimers();

    try {
      const sockets = [new FakeSocket(), new FakeSocket()];
      let socketIndex = 0;
      const factory = vi.fn(() => {
        const socket = sockets[socketIndex++];

        if (!socket) {
          throw new Error('Unexpected socket creation');
        }

        return socket;
      });
      const client = new WebSocketClient({
        url: 'wss://example.test',
        webSocketFactory: factory,
        reconnect: {
          initialDelayMs: 1_000,
          maxDelayMs: 5_000,
          random: () => 0.5,
        },
      });

      const firstSocket = sockets[0];

      if (!firstSocket) {
        throw new Error('Expected first fake socket');
      }

      await client.connect();
      firstSocket.open();
      firstSocket.readyState = 3;
      firstSocket.onclose?.({ type: 'close' } as CloseEvent);

      expect(client.state).toBe('backoff');
      await vi.advanceTimersByTimeAsync(499);
      expect(factory).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(client.state).toBe('connecting');
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses beforeConnect and resolves a dynamic URL for every connection', async () => {
    const socket = new FakeSocket();
    const beforeConnect = vi.fn();
    const url = vi.fn(async () => 'wss://refreshed.example.test');
    const factory = vi.fn(() => socket);
    const client = new WebSocketClient({
      url,
      beforeConnect,
      webSocketFactory: factory,
      reconnect: { enabled: false },
    });

    await client.connect();

    expect(beforeConnect).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledWith('wss://refreshed.example.test', undefined);
    client.close();
  });

  it('rejects sends while disconnected and after close', async () => {
    const socket = new FakeSocket();
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
    });

    expect(() => client.send('x')).toThrow('not connected');
    await client.connect();
    socket.open();
    client.close();
    expect(() => client.send('x')).toThrow('closed');
  });

  it('ignores stale socket callbacks after close', async () => {
    const socket = new FakeSocket();
    const onStateChange = vi.fn();
    const client = new WebSocketClient({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      onStateChange,
    });

    await client.connect();
    client.close();
    socket.open();

    expect(client.state).toBe('closed');
  });

  it('decodes messages and filters heartbeat pong frames', async () => {
    const socket = new FakeSocket();
    const onMessage = vi.fn();
    const client = new WebSocketClient<{ kind: string }>({
      url: 'wss://example.test',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      subscriptions: {
        encodeSubscribe: (topic) => `SUB:${topic}`,
        decodeMessage: (data) => data as { kind: string },
      },
      heartbeat: {
        intervalMs: 60_000,
        timeoutMs: 5_000,
        createPing: () => '{"kind":"ping"}',
        isPong: (message) => message.kind === 'pong',
      },
      onMessage,
    });

    await client.connect();
    socket.open();
    socket.message({ kind: 'pong' });
    socket.message({ kind: 'event' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({ kind: 'event' });
    client.close();
  });
});
