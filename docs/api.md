# Public API reference

The package root (`@sockker/core`) is the supported public entry point. The following exports are defined by `src/index.ts`.

## Sequence

### `SequenceBuffer<T>`

```ts
new SequenceBuffer<T>(options?: SequenceBufferOptions)
```

| Member                          | Contract                                                              |
| ------------------------------- | --------------------------------------------------------------------- |
| `committedSequence`             | Highest explicitly committed sequence.                                |
| `nextSequence`                  | Next expected sequence; throws when sequence space is exhausted.      |
| `bufferedCount`                 | Number of retained uncommitted events.                                |
| `capacity`                      | Maximum retained event count.                                         |
| `accept(event)`                 | Accepts a new event, identifies duplicates, or reports a full buffer. |
| `peekNext()`                    | Returns the next contiguous event without removing it.                |
| `commit(sequence)`              | Removes and commits exactly the next buffered sequence.               |
| `gap`                           | Earliest gap before the lowest buffered event.                        |
| `missingRange(throughSequence)` | First missing contiguous range through an inclusive target.           |
| `clearBuffered()`               | Removes uncommitted events while preserving the cursor.               |

`SequenceBufferOptions`:

- `initialSequence?: number` — defaults to `0`; highest already committed sequence.
- `maxBufferedEvents?: number` — defaults to `1024`; positive safe integer.

`SequencedEvent<T>` contains `sequence: number` and `payload: T`.

`AcceptResult` is one of:

- `{ status: 'accepted'; ready: boolean }`
- `{ status: 'duplicate'; committed: boolean }`
- `{ status: 'buffer-full'; capacity: number }`

`SequenceGap` contains inclusive `from` and `through` sequence numbers.

## Recovery

### `RecoveryCoordinator<T>`

```ts
new RecoveryCoordinator<T>(buffer, options);
```

`RecoveryCoordinatorOptions<T>`:

- `replay: ReplayFunction<T>` — required replay operation.
- `maxAttempts?: number` — defaults to `3`, including the initial attempt.
- `retryDelayMs?: number` — defaults to `250`.
- `delay?: (milliseconds, signal) => Promise<void>` — injectable retry delay.
- `onStatusChange?: (status) => void` — recovery observer.

`ReplayRequest` contains inclusive `fromSequence` and `throughSequence`, plus an `AbortSignal`.

`ReplayResponse<T>` contains `events: readonly SequencedEvent<T>[]` and `complete: boolean`.

Methods and state:

- `recover(throughSequence): Promise<void>` recovers missing events through the inclusive target.
- `abort(): void` aborts active recovery.
- `status: RecoveryStatus` exposes the latest state.

`RecoveryStatus` is `idle`, `recovering`, `completed`, `aborted`, or `failed`.

Errors: `RecoveryAbortedError`, `RecoveryProtocolError`.

## Storage

### `CheckpointManager`

```ts
new CheckpointManager(store, streamId, initialSequence?)
```

- `sequence` — current local checkpoint cursor.
- `initialize(): Promise<number>` — loads or initializes the stored cursor.
- `commit(nextSequence): Promise<void>` — serializes and compare-and-set advances by exactly one sequence.

### `CheckpointStore`

Implementations provide:

- `load(streamId): Promise<Checkpoint | undefined>`
- `compareAndSet(streamId, expectedSequence, nextSequence): Promise<boolean>`
- `clear(streamId): Promise<void>`
- Optional `close(): void`

Built-in implementations:

- `MemoryCheckpointStore`
- `IndexedDBCheckpointStore`

`IndexedDBCheckpointStoreOptions`:

- `databaseName?: string` — defaults to `sockker`.
- `storeName?: string` — defaults to `checkpoints`.
- `indexedDB?: IDBFactory` — injectable factory.

Storage types and errors: `Checkpoint`, `CheckpointConflictError`, `CheckpointCorruptionError`.

## WebSocket transport

### `WebSocketClient<TMessage>`

```ts
new WebSocketClient<TMessage>(options);
```

Core methods:

- `connect(): Promise<void>` — starts connection setup and returns after the socket factory has produced the socket.
- `send(data): void` — sends immediately or enqueues within configured bounds.
- `subscribe(topic, listener, payload?): () => void` — registers a listener and returns its unsubscribe function.
- `close(code?, reason?): void` — closes the client and clears queued work.

Properties:

- `state: ConnectionState` — `idle`, `connecting`, `connected`, `backoff`, or `closed`.
- `bufferedAmount: number` — current underlying socket buffered byte count.

`WebSocketClientOptions<TMessage>` includes:

- `url` — string or async URL factory.
- `protocols`, `webSocketFactory`.
- `reconnect`, `heartbeat`, `subscriptions`.
- `beforeConnect`, `onStateChange`, `onConnected`, `onMessage`, `onError`.
- `maxPendingMessages`, `maxBufferedAmount`, `maxQueuedMessages`, `maxQueuedBytes`, `sendFlushIntervalMs`.
- `onQueueChange`, `onSendQueueChange`.
- Injectable timer hooks: `setTimeout`, `clearTimeout`, `setInterval`, `clearInterval`.

Related types: `WebSocketLike`, `WebSocketFactory`, `ReconnectOptions`, `HeartbeatOptions`, `SubscriptionOptions`, `MessageQueueStats`, `SendQueueStats`.

Transport errors:

- `WebSocketClientClosedError`
- `WebSocketNotConnectedError`
- `WebSocketQueueOverflowError`
- `WebSocketSendQueueAbortedError`
- `WebSocketSendQueueOverflowError`

## Export policy

The package root is the public import surface. Internal implementation details such as `RingQueue` are not exported. New public symbols should be added through `src/index.ts` and covered by API tests.
