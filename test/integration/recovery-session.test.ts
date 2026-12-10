import { describe, expect, it } from 'vitest';
import { RecoveryCoordinator } from '../../src/recovery/recovery-coordinator.js';
import { SequenceBuffer } from '../../src/sequence/sequence-buffer.js';
import { CheckpointManager } from '../../src/storage/checkpoint-manager.js';
import { MemoryCheckpointStore } from '../../src/storage/memory-checkpoint-store.js';
import type { CheckpointStore } from '../../src/storage/types.js';
import { WebSocketClient } from '../../src/transport/websocket-client.js';
import type { SequencedEvent } from '../../src/sequence/types.js';
import type { WebSocketLike } from '../../src/transport/types.js';

interface EventRecord {
  readonly value: string;
}

class FaultSocket implements WebSocketLike {
  readyState = 0;
  bufferedAmount = 0;
  binaryType: BinaryType = 'blob';
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;

  send(_data: string | ArrayBufferLike | Blob | ArrayBufferView): void {}

  close(): void {
    this.readyState = 3;
    this.onclose?.({ type: 'close' } as CloseEvent);
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({ type: 'open' } as Event);
  }

  deliver(event: SequencedEvent<EventRecord>): void {
    this.onmessage?.({ data: event } as MessageEvent);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });

  return { promise, resolve };
}

describe('recovery session integration', () => {
  it('repairs a dropped range, applies events in order, and persists only committed progress', async () => {
    const store = new MemoryCheckpointStore();
    const checkpoints = new CheckpointManager(store, 'orders', 0);

    await checkpoints.initialize();

    const buffer = new SequenceBuffer<EventRecord>({ initialSequence: checkpoints.sequence });
    const replayRequests: Array<{ fromSequence: number; throughSequence: number }> = [];
    const source: SequencedEvent<EventRecord>[] = [
      { sequence: 1, payload: { value: 'created' } },
      { sequence: 2, payload: { value: 'paid' } },
      { sequence: 3, payload: { value: 'shipped' } },
    ];
    const recovery = new RecoveryCoordinator(buffer, {
      maxAttempts: 2,
      retryDelayMs: 0,
      replay: async ({ fromSequence, throughSequence }) => {
        replayRequests.push({ fromSequence, throughSequence });

        return {
          events: source.filter(
            (event) => event.sequence >= fromSequence && event.sequence <= throughSequence,
          ),
          complete: true,
        };
      },
    });

    const applied: SequencedEvent<EventRecord>[] = [];
    const processContiguous = async (): Promise<void> => {
      while (true) {
        const next = buffer.peekNext();

        if (!next) {
          return;
        }

        // The application effect completes before either durable or in-memory
        // committed progress advances.
        applied.push(next);
        await checkpoints.commit(next.sequence);
        buffer.commit(next.sequence);
      }
    };

    const processed = deferred();
    const socket = new FaultSocket();
    const client = new WebSocketClient<SequencedEvent<EventRecord>>({
      url: 'wss://integration.invalid/events',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      onMessage: async (event) => {
        const accepted = buffer.accept(event);

        if (accepted.status === 'buffer-full') {
          throw new Error('Unexpected sequence buffer overflow');
        }

        if (buffer.gap) {
          await recovery.recover(buffer.gap.through);
        }

        await processContiguous();
        processed.resolve();
      },
    });

    await client.connect();
    socket.open();

    // Fault injection: sequence 2 is lost and sequence 3 arrives first.
    const outOfOrderEvent = source[2];

    if (!outOfOrderEvent) {
      throw new Error('Expected sequence 3 fixture');
    }

    socket.deliver(outOfOrderEvent);
    await processed.promise;

    expect(replayRequests).toEqual([{ fromSequence: 1, throughSequence: 2 }]);
    expect(applied.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(checkpoints.sequence).toBe(3);
    expect(buffer.committedSequence).toBe(3);
    expect(buffer.bufferedCount).toBe(0);
    expect(recovery.status).toEqual({ state: 'completed', throughSequence: 2 });

    client.close();

    // A fresh manager observes the durable cursor, not an in-memory guess.
    const restarted = new CheckpointManager(store, 'orders');

    expect(await restarted.initialize()).toBe(3);
  });

  it('keeps both cursors and the next event unchanged when checkpoint persistence fails', async () => {
    const backingStore = new MemoryCheckpointStore();
    let failCommit = true;
    const store: CheckpointStore = {
      load: (streamId) => backingStore.load(streamId),
      compareAndSet: async (streamId, expected, next) => {
        if (failCommit) {
          throw new Error('injected checkpoint failure');
        }

        return backingStore.compareAndSet(streamId, expected, next);
      },
      clear: (streamId) => backingStore.clear(streamId),
    };
    const checkpoints = new CheckpointManager(store, 'orders');
    const buffer = new SequenceBuffer<EventRecord>();

    await checkpoints.initialize();
    buffer.accept({ sequence: 1, payload: { value: 'created' } });

    await expect(checkpoints.commit(1)).rejects.toThrow('injected checkpoint failure');

    expect(checkpoints.sequence).toBe(0);
    expect(buffer.committedSequence).toBe(0);
    expect(buffer.peekNext()).toMatchObject({ sequence: 1, payload: { value: 'created' } });
    expect(await backingStore.load('orders')).toBeUndefined();

    failCommit = false;
    await checkpoints.commit(1);
    buffer.commit(1);

    expect(checkpoints.sequence).toBe(1);
    expect(buffer.committedSequence).toBe(1);
  });

  it('recovers from a crash after durable checkpoint commit but before in-memory buffer commit', async () => {
    const store = new MemoryCheckpointStore();
    const checkpoints = new CheckpointManager(store, 'orders');
    const buffer = new SequenceBuffer<EventRecord>();

    await checkpoints.initialize();
    buffer.accept({ sequence: 1, payload: { value: 'created' } });

    await checkpoints.commit(1);
    expect(() => {
      throw new Error('simulated process interruption');
    }).toThrow('simulated process interruption');

    // The old process-local buffer has not advanced; durable state has.
    expect(checkpoints.sequence).toBe(1);
    expect(buffer.committedSequence).toBe(0);
    expect(buffer.peekNext()?.sequence).toBe(1);

    const restartedCheckpoints = new CheckpointManager(store, 'orders');
    const restartedSequence = await restartedCheckpoints.initialize();
    const restartedBuffer = new SequenceBuffer<EventRecord>({ initialSequence: restartedSequence });

    expect(restartedBuffer.committedSequence).toBe(1);
    expect(restartedBuffer.accept({ sequence: 1, payload: { value: 'duplicate' } }).status).toBe(
      'duplicate',
    );
    expect(restartedBuffer.peekNext()).toBeUndefined();
  });

  it('does not advance the durable cursor when application processing fails', async () => {
    const store = new MemoryCheckpointStore();
    const checkpoints = new CheckpointManager(store, 'payments');

    await checkpoints.initialize();
    const buffer = new SequenceBuffer<EventRecord>();
    const socket = new FaultSocket();
    const handled = deferred();
    const client = new WebSocketClient<SequencedEvent<EventRecord>>({
      url: 'wss://integration.invalid/payments',
      webSocketFactory: () => socket,
      reconnect: { enabled: false },
      onError: () => handled.resolve(),
      onMessage: async (event) => {
        buffer.accept(event);
        const next = buffer.peekNext();

        if (!next) {
          return;
        }

        throw new Error('Injected application failure');
      },
    });

    await client.connect();
    socket.open();
    socket.deliver({ sequence: 1, payload: { value: 'charge' } });
    await handled.promise;

    expect(checkpoints.sequence).toBe(0);
    expect(buffer.committedSequence).toBe(0);
    expect(buffer.peekNext()?.sequence).toBe(1);

    client.close();
  });
});
