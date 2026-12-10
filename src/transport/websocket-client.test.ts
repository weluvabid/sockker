import { describe, expect, it, vi } from 'vitest';
import { WebSocketClient } from './websocket-client.js';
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

    expect(orders).toHaveBeenCalledTimes(1);
    expect(users).not.toHaveBeenCalled();
    client.close();
  });

  it('reconnects with full jitter after an unexpected close', async () => {
    vi.useFakeTimers();

    try {
      const sockets = [new FakeSocket(), new FakeSocket()];
      let socketIndex = 0;
      const factory = vi.fn(() => {
        const socket = sockets[socketIndex++];

        if (!socket) {throw new Error('Unexpected socket creation');}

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

      if (!firstSocket) {throw new Error('Expected first fake socket');}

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

    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(onMessage).toHaveBeenCalledWith({ kind: 'event' });
    client.close();
  });
});
