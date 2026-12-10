# Architecture

Sockker is organized around four domain boundaries. Each component has one responsibility and communicates through explicit event, replay, or checkpoint contracts.

## Component map

```text
src/
├── sequence/
│   ├── sequence-buffer.ts
│   └── types.ts
├── recovery/
│   ├── recovery-coordinator.ts
│   └── types.ts
├── storage/
│   ├── checkpoint-manager.ts
│   ├── memory-checkpoint-store.ts
│   ├── indexeddb-checkpoint-store.ts
│   └── types.ts
└── transport/
    ├── websocket-client.ts
    ├── ring-queue.ts
    └── types.ts
```

## Sequence engine

`SequenceBuffer<T>` owns:

- The committed sequence cursor.
- Bounded storage of accepted but uncommitted events.
- Duplicate detection for committed and buffered sequences.
- Contiguous event lookup through `peekNext()`.
- Explicit cursor advancement through `commit()`.
- Missing-range discovery through `gap` and `missingRange()`.

Accepting an event does not commit it. `commit()` accepts only the next contiguous sequence and only when that event is buffered.

The buffer uses a `Map<number, SequencedEvent<T>>`. The map provides direct lookup for the next expected sequence and supports arbitrary out-of-order arrival without shifting stored events.

## Recovery coordinator

`RecoveryCoordinator<T>` asks the configured replay function for missing inclusive ranges and inserts validated responses into a `SequenceBuffer<T>`.

It owns:

- Replay request orchestration.
- Retry count and delay.
- Partial replay progression.
- Abort and generation handling.
- Replay response and sequence-range validation.
- Recovery status notifications.

It does not process or commit application events. The consumer drains `peekNext()`, performs application work, and commits only after that work succeeds.

## Checkpoint storage

`CheckpointManager` serializes commit operations for one stream and advances its local cursor only after the store's compare-and-set succeeds.

`CheckpointStore` defines three operations:

- `load(streamId)`
- `compareAndSet(streamId, expectedSequence, nextSequence)`
- `clear(streamId)`

`MemoryCheckpointStore` is useful for tests and ephemeral sessions. `IndexedDBCheckpointStore` uses a readwrite transaction for compare-and-set and stores checkpoints by stream ID.

The checkpoint cursor records application progress. Applications should keep side effects idempotent or coordinate them transactionally with their own state store.

## WebSocket transport

`WebSocketClient<TMessage>` owns:

- Connection state and generation isolation.
- Connection setup hooks and reconnect scheduling.
- Heartbeat timers and liveness checks.
- Subscription registration and restoration.
- Message decoding and topic matching.
- Sequential consumer dispatch.
- Bounded inbound and outbound queues.

The transport does not impose an application message envelope or subscription wire format. The application supplies decoding, subscription encoders, and optional topic matching.

### Queue behavior

`RingQueue<T>` is a bounded FIFO backed by a normal JavaScript array. It grows geometrically up to its configured capacity, clears dequeued references, and provides constant-time dequeue without `Array.shift()` reindexing.

Inbound capacity counts both waiting messages and the currently executing message. If capacity is exceeded, Sockker reports `WebSocketQueueOverflowError` and closes the connection so the application can recover from its committed cursor.

Outbound messages preserve FIFO order. Payloads are snapshotted when queued, and queued sends are discarded on connection close rather than replayed automatically.

## Composition and ownership

A typical application composes the components as follows:

1. Restore the stream's committed cursor from `CheckpointManager`.
2. Construct `SequenceBuffer` with that cursor.
3. Feed decoded transport messages into the sequence buffer.
4. On a gap, invoke `RecoveryCoordinator`.
5. Process contiguous events from `peekNext()`.
6. Persist each successful advancement through `CheckpointManager`.
7. Commit the same sequence in `SequenceBuffer` after the application checkpoint succeeds.

The application owns the ordering between application-state persistence, checkpoint advancement, and sequence-buffer commit. This keeps Sockker independent of the application's database and transaction model.
