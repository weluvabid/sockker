# Sockker

Lightweight deterministic event recovery for real-time apps (ordering, gaps, replay, checkpoints).

Sockker provides the building blocks for ordered event processing when messages arrive late, out of order, more than once, or after a connection interruption.

- **SequenceBuffer** — bounded event ordering, duplicate detection, gap discovery, and explicit contiguous commits.
- **RecoveryCoordinator** — replay orchestration, partial-range recovery, retries, cancellation, and protocol validation.
- **CheckpointManager** — serialized cursor advancement backed by compare-and-set storage.
- **Checkpoint stores** — in-memory and IndexedDB implementations.
- **WebSocketClient** — connection lifecycle, reconnects, heartbeat, subscriptions, and bounded inbound/outbound queues.

Sockker keeps transport, sequencing, replay, and persistence as separate components. Applications compose them around their own event envelope and processing transaction.

## Interactive demo

Explore an out-of-order delivery scenario in the [Sockker Recovery Lab](https://weluvabid.github.io/sockker/). It uses the published `@sockker/core` package to demonstrate gap detection, replay, ordered commits, checkpoint advancement, and duplicate rejection. Run it locally with `pnpm demo` (http://127.0.0.1:4173); build it with `pnpm demo:build`.

## Install

```bash
pnpm add @sockker/core
```

Sockker is an ESM-first TypeScript package with CommonJS and TypeScript declaration exports.

## Quick start

The following example shows the core event-processing loop. The application owns event handling; the sequence buffer advances only after the handler succeeds.

```ts
import { SequenceBuffer } from '@sockker/core';
import type { SequencedEvent } from '@sockker/core';

interface OrderUpdated {
  readonly orderId: string;
  readonly status: string;
}

const events = new SequenceBuffer<OrderUpdated>({
  initialSequence: 0,
  maxBufferedEvents: 1_024,
});

async function receive(event: SequencedEvent<OrderUpdated>): Promise<void> {
  const accepted = events.accept(event);

  if (accepted.status !== 'accepted' && accepted.status !== 'duplicate') {
    throw new Error('Event buffer is full');
  }

  while (true) {
    const next = events.peekNext();

    if (!next) {
      break;
    }

    await applyOrderUpdate(next.payload);
    events.commit(next.sequence);
  }
}

async function applyOrderUpdate(update: OrderUpdated): Promise<void> {
  // Apply the event to application state.
}
```

## Batch UI updates

`WebSocketClient` dispatches messages sequentially and awaits asynchronous consumers. Keep per-event processing focused on accepting, applying and committing the event. Coalesce expensive presentation work separately instead of awaiting a full UI render for every message.

```ts
let renderScheduled = false;
const dirtyOrderIds = new Set<string>();

function scheduleOrderRender(orderId: string): void {
  dirtyOrderIds.add(orderId);

  if (renderScheduled) return;
  renderScheduled = true;

  requestAnimationFrame(() => {
    renderScheduled = false;
    renderOrders([...dirtyOrderIds]);
    dirtyOrderIds.clear();
  });
}

function receive(event: SequencedEvent<OrderUpdated>): void {
  const accepted = events.accept(event);

  if (accepted.status !== 'accepted' && accepted.status !== 'duplicate') {
    throw new Error('Event buffer is full');
  }

  while (true) {
    const next = events.peekNext();
    if (!next) break;

    applyOrderUpdateToModel(next.payload);
    events.commit(next.sequence);
    scheduleOrderRender(next.payload.orderId);
  }
}
```

`applyOrderUpdateToModel` updates the application's in-memory model; `renderOrders` performs the batched presentation update. The sequence cursor advances only after the model update succeeds. For asynchronous persistence, use an application-owned bounded batcher and advance checkpoints only after the corresponding durable operation succeeds.

The inbound queue is bounded by `maxPendingMessages`, including the active consumer. Keep consumer work bounded and avoid creating an unbounded application-side queue. Queue metrics are available through `onQueueChange`.

## Recover missing events

Provide a replay function for the event source. Recovery fills gaps in the sequence buffer; the application still processes and commits each event.

```ts
import { RecoveryCoordinator, SequenceBuffer } from '@sockker/core';

const events = new SequenceBuffer<OrderUpdated>({
  initialSequence: 0,
  maxBufferedEvents: 1_024,
});

const recovery = new RecoveryCoordinator(events, {
  replay: async ({ fromSequence, throughSequence, signal }) => {
    const response = await fetch(`/events?from=${fromSequence}&through=${throughSequence}`, {
      signal,
    });

    if (!response.ok) {
      throw new Error(`Replay failed: ${response.status}`);
    }

    return response.json() as Promise<{
      events: readonly { sequence: number; payload: OrderUpdated }[];
      complete: boolean;
    }>;
  },
});

await recovery.recover(250);
```

Replay responses contain an `events` array and a `complete` flag. Events may arrive out of order; Sockker validates their sequence range and inserts them into the buffer.

## Persist the committed cursor

```ts
import { CheckpointManager, IndexedDBCheckpointStore } from '@sockker/core';

const checkpoints = new CheckpointManager(new IndexedDBCheckpointStore(), 'orders:account-42');

const initialSequence = await checkpoints.initialize();

// After application processing succeeds:
await checkpoints.commit(initialSequence + 1);
```

Use `MemoryCheckpointStore` for in-memory operation and tests. `IndexedDBCheckpointStore` persists checkpoints across browser sessions and coordinates compare-and-set updates through IndexedDB transactions.

## WebSocket transport

```ts
import { WebSocketClient } from '@sockker/core';

interface ServerEvent {
  readonly sequence: number;
  readonly payload: OrderUpdated;
}

const socket = new WebSocketClient<ServerEvent>({
  url: () => `wss://api.example.com/events`,
  reconnect: {
    enabled: true,
    initialDelayMs: 250,
    maxDelayMs: 15_000,
    maxAttempts: 10,
  },
  subscriptions: {
    decodeMessage: (data) => JSON.parse(String(data)) as ServerEvent,
    encodeSubscribe: (topic) => JSON.stringify({ type: 'subscribe', topic }),
    encodeUnsubscribe: (topic) => JSON.stringify({ type: 'unsubscribe', topic }),
  },
  onMessage: async (message) => {
    await receive(message);
  },
  onError: (error) => {
    console.error(error);
  },
});

await socket.connect();
const unsubscribe = socket.subscribe('orders');
```

`WebSocketClient` uses the browser WebSocket API by default. Supply `webSocketFactory` to inject another compatible implementation or a deterministic test socket.

Inbound consumers and subscription listeners are dispatched sequentially. Queue capacities are configurable, and queue metrics are available through `onQueueChange` and `onSendQueueChange`.

## Runtime environments

| Component                  | Browser                                        | Node.js                                         |
| -------------------------- | ---------------------------------------------- | ----------------------------------------------- |
| `SequenceBuffer`           | Yes                                            | Yes                                             |
| `RecoveryCoordinator`      | Yes                                            | Yes                                             |
| `CheckpointManager`        | Yes                                            | Yes                                             |
| `MemoryCheckpointStore`    | Yes                                            | Yes                                             |
| `IndexedDBCheckpointStore` | Yes, using browser IndexedDB                   | When an `IDBFactory` implementation is supplied |
| `WebSocketClient`          | Uses the native browser `WebSocket` by default | Supply a compatible `webSocketFactory`          |

The sequencing, recovery and checkpoint coordination layers are independent of the transport. `IndexedDBCheckpointStore` requires an IndexedDB implementation; `MemoryCheckpointStore` works in either runtime. `WebSocketClient` accepts an injected socket factory for Node.js and tests.

## End-to-end composition

This example wires the WebSocket transport, sequence buffer, replay coordinator and durable checkpoint manager. The application supplies its replay endpoint and state update operation.

```ts
import {
  CheckpointManager,
  IndexedDBCheckpointStore,
  RecoveryCoordinator,
  SequenceBuffer,
  WebSocketClient,
} from '@sockker/core';

interface OrderUpdated {
  readonly orderId: string;
  readonly status: string;
}

interface OrderEvent {
  readonly sequence: number;
  readonly payload: OrderUpdated;
}

const streamId = 'orders:account-42';
const checkpoints = new CheckpointManager(new IndexedDBCheckpointStore(), streamId);
const initialSequence = await checkpoints.initialize();

const events = new SequenceBuffer<OrderUpdated>({
  initialSequence,
  maxBufferedEvents: 1_024,
});

const recovery = new RecoveryCoordinator(events, {
  replay: async ({ fromSequence, throughSequence, signal }) => {
    const response = await fetch(
      `/api/events?stream=${encodeURIComponent(streamId)}&from=${fromSequence}&through=${throughSequence}`,
      { signal },
    );

    if (!response.ok) {
      throw new Error(`Replay failed: ${response.status}`);
    }

    return response.json() as Promise<{
      events: readonly OrderEvent[];
      complete: boolean;
    }>;
  },
});

async function drainContiguousEvents(): Promise<void> {
  while (true) {
    const next = events.peekNext();
    if (!next) return;

    // Apply the event to the application's model or durable state.
    await applyOrderUpdate(next.payload);

    // Persist the cursor before advancing the in-memory sequence buffer.
    await checkpoints.commit(next.sequence);
    events.commit(next.sequence);
  }
}

const socket = new WebSocketClient<OrderEvent>({
  url: 'wss://api.example.com/events',
  subscriptions: {
    decodeMessage: (data) => JSON.parse(String(data)) as OrderEvent,
    encodeSubscribe: (topic) => JSON.stringify({ type: 'subscribe', topic }),
  },
  onMessage: async (message) => {
    const accepted = events.accept(message);

    if (accepted.status === 'buffer-full') {
      throw new Error(`Event buffer is full (capacity ${accepted.capacity})`);
    }

    const gap = events.gap;
    if (gap) {
      await recovery.recover(message.sequence - 1);
    }

    await drainContiguousEvents();
  },
  onError: (error) => console.error(error),
});

await socket.connect();
socket.subscribe('orders');

async function applyOrderUpdate(update: OrderUpdated): Promise<void> {
  // Update application state here.
}
```

The application owns `applyOrderUpdate` and its transaction semantics. Make application effects idempotent where a restart can cause an event to be delivered again. A successful checkpoint commit precedes `SequenceBuffer.commit`, so a new session can reconstruct its buffer from the durable cursor.

## Architecture

```text
WebSocketClient ── decoded events ──> SequenceBuffer
                                           │
                                  missing range detected
                                           │
                                           ▼
                                  RecoveryCoordinator
                                           │
                                      replay events
                                           │
                                           ▼
                                      SequenceBuffer
                                           │
                                  application processing
                                           │
                                      explicit commit
                                           │
                                           ▼
                                   CheckpointManager
                                           │
                                           ▼
                                    CheckpointStore
```

Each component can also be used independently. See [Architecture](docs/architecture.md) and [API reference](docs/api.md).

## When to use Sockker

| Choose        | When                                                                                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Raw WebSocket | You need a bidirectional connection and will implement sequencing, replay, deduplication and checkpointing yourself.                                                 |
| Sockker       | You want to keep your WebSocket protocol while adding ordered event processing, gap recovery, replay coordination and durable cursors as composable building blocks. |
| Socket.IO     | You want an opinionated client/server event framework with its own transport and event semantics.                                                                    |
| PartySocket   | You want a higher-level WebSocket client with connection management and platform integrations.                                                                       |

Sockker complements a transport; it does not replace an application protocol or a full real-time framework. It is a fit when event continuity and explicit application-controlled commits are the problem to solve.

## Development

```bash
pnpm install
pnpm exec playwright install chromium firefox webkit
pnpm hooks:install
pnpm release:check
pnpm bench
```

The installed Git pre-commit hook runs `pnpm release:check`, covering unit tests, type checking, lint, formatting, the Chromium/Firefox/WebKit browser suite, and packed-package verification. Commits are blocked when any check fails. The commit-msg hook enforces Conventional Commits.

Hooks are local Git configuration; install them once per clone with `pnpm hooks:install`.

## Browser integration tests

The browser suite exercises native WebSocket and IndexedDB behavior in Chromium, Firefox, and WebKit.

```bash
pnpm exec playwright install chromium firefox webkit
pnpm test:browser
```

The test server and WebSocket fault injector are local-only and bind to `127.0.0.1`.

## Benchmarks

See [benchmark workloads, methodology, and recorded results](bench/README.md).

## License

MIT
