import { performance } from 'node:perf_hooks';
import { availableParallelism } from 'node:os';
import {
  CheckpointManager,
  MemoryCheckpointStore,
  RecoveryCoordinator,
  SequenceBuffer,
  WebSocketClient,
} from '../dist/index.js';

const samples = Number(process.env.SOCKKER_BENCH_SAMPLES ?? 5);
const warmups = Number(process.env.SOCKKER_BENCH_WARMUPS ?? 1);
const scale = Number(process.env.SOCKKER_BENCH_SCALE ?? 1);

if (!Number.isSafeInteger(samples) || samples < 3) {
  throw new RangeError('SOCKKER_BENCH_SAMPLES must be an integer >= 3');
}

if (!Number.isSafeInteger(warmups) || warmups < 0) {
  throw new RangeError('SOCKKER_BENCH_WARMUPS must be a non-negative integer');
}

if (!Number.isSafeInteger(scale) || scale < 1) {
  throw new RangeError('SOCKKER_BENCH_SCALE must be a positive integer');
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

async function measure(name, operations, run) {
  for (let index = 0; index < warmups; index += 1) {
    await run();
  }

  const durations = [];
  let details;

  for (let index = 0; index < samples; index += 1) {
    const started = performance.now();

    details = await run();
    durations.push(performance.now() - started);
  }

  const elapsedMs = median(durations);
  const result = {
    name,
    operations,
    medianMs: Number(elapsedMs.toFixed(3)),
    opsPerSecond: Math.round((operations / elapsedMs) * 1_000),
    sampleMs: durations.map((value) => Number(value.toFixed(3))),
    ...(details ?? {}),
  };

  process.stdout.write(`${JSON.stringify(result)}\n`);

  return result;
}

class FakeSocket {
  readyState = 0;
  bufferedAmount = 0;
  binaryType = 'arraybuffer';
  onopen = null;
  onmessage = null;
  onerror = null;
  onclose = null;

  sentCount = 0;
  send() {
    this.sentCount += 1;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({ type: 'open' });
  }
  message(data) {
    this.onmessage?.({ data });
  }
  close() {
    if (this.readyState === 3) {
      return;
    }

    this.readyState = 3;
    this.onclose?.({ type: 'close' });
  }
}

async function waitFor(predicate, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;

  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error('Timed out waiting for benchmark consumer to drain');
    }

    await new Promise((resolve) => setImmediate(resolve));
  }
}

const count = 20_000 * scale;

process.stdout.write(
  `${JSON.stringify({
    benchmark: 'sockker',
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: availableParallelism(),
    samples,
    warmups,
    scale,
    gcExposed: typeof globalThis.gc === 'function',
  })}\n`,
);

await measure('sequence/in-order-accept-peek-commit', count, () => {
  const buffer = new SequenceBuffer({ maxBufferedEvents: count });

  for (let sequence = 1; sequence <= count; sequence += 1) {
    buffer.accept({ sequence, payload: sequence });
    buffer.peekNext();
    buffer.commit(sequence);
  }
});

await measure('sequence/out-of-order-buffer-and-replay', count, async () => {
  const buffer = new SequenceBuffer({ maxBufferedEvents: count });

  for (let sequence = count; sequence >= 2; sequence -= 1) {
    buffer.accept({ sequence, payload: sequence });
  }

  const recovery = new RecoveryCoordinator(buffer, {
    replay: async ({ fromSequence, throughSequence }) => ({
      events: Array.from({ length: throughSequence - fromSequence + 1 }, (_, index) => ({
        sequence: fromSequence + index,
        payload: fromSequence + index,
      })),
      complete: true,
    }),
  });

  await recovery.recover(count);
});

await measure('checkpoint/memory-store-serialized-commit', count, async () => {
  const manager = new CheckpointManager(new MemoryCheckpointStore(), 'bench-stream');

  await manager.initialize();

  for (let sequence = 1; sequence <= count; sequence += 1) {
    await manager.commit(sequence);
  }
});

await measure('transport/websocket-sequential-dispatch', count, async () => {
  let received = 0;
  let socket;
  const client = new WebSocketClient({
    url: 'ws://benchmark.invalid',
    reconnect: { enabled: false },
    // This workload measures dispatch throughput, not overflow. Keep the
    // finite queue large enough for the deliberately synchronous fake burst;
    // the dedicated memory benchmark below measures the overflow boundary.
    maxPendingMessages: count,
    webSocketFactory: () => (socket = new FakeSocket()),
    onMessage: () => {
      received += 1;
    },
  });

  await client.connect();
  socket.open();

  for (let sequence = 1; sequence <= count; sequence += 1) {
    socket.message(sequence);
  }

  await waitFor(() => received === count);
  client.close();
});

await measure('transport/websocket-outbound-queue-enqueue-flush', count, async () => {
  let socket;
  const client = new WebSocketClient({
    url: 'ws://benchmark.invalid',
    reconnect: { enabled: false },
    maxBufferedAmount: 1,
    maxQueuedMessages: count,
    maxQueuedBytes: count,
    webSocketFactory: () => {
      socket = new FakeSocket();
      socket.bufferedAmount = 1;

      return socket;
    },
  });

  await client.connect();
  socket.open();

  for (let index = 0; index < count; index += 1) {
    client.send('x');
  }

  socket.bufferedAmount = 0;
  await waitFor(() => socket.sentCount === count);
  client.close();
});

async function memoryBurst() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
  }

  const before = process.memoryUsage().heapUsed;
  const capacity = 256;
  let release;
  let started;
  const firstStarted = new Promise((resolve) => {
    started = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let received = 0;
  let overflowCount = 0;
  let maxPending = 0;
  let socket;
  const client = new WebSocketClient({
    url: 'ws://benchmark.invalid',
    reconnect: { enabled: false },
    maxPendingMessages: capacity,
    webSocketFactory: () => (socket = new FakeSocket()),
    onError: (error) => {
      if (error.name === 'WebSocketQueueOverflowError') {
        overflowCount += 1;
      }
    },
    onQueueChange: (stats) => {
      maxPending = Math.max(maxPending, stats.pending);
    },
    onMessage: async () => {
      received += 1;

      if (received === 1) {
        started();
        await gate;
      }
    },
  });

  await client.connect();
  socket.open();
  socket.message(0);
  await firstStarted;

  for (let index = 1; index <= 10_000 * scale; index += 1) {
    socket.message(index);
  }

  const pendingAtLimit = maxPending;
  const heapDeltaBytes = process.memoryUsage().heapUsed - before;

  release();
  await waitFor(() => received > 0 && overflowCount > 0);
  client.close();

  return {
    capacity,
    maxWaiting: pendingAtLimit,
    receivedBeforeClose: received,
    overflowCount,
    heapDeltaBytes,
    heapDeltaPerAttemptBytes: Math.round(heapDeltaBytes / (10_000 * scale)),
  };
}

await measure('memory/inbound-overflow-bounded-burst', 10_000 * scale, memoryBurst);

process.stdout.write(
  'Benchmark complete. Compare results only on the same machine/runtime and workload.',
);
