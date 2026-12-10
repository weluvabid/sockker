# Benchmarks

Run from the repository root:

```bash
pnpm bench
```

The command builds the package and runs the benchmark suite against the built ESM entry point. Each output line is a JSON record, suitable for capture and comparison.

## Workloads

- `sequence/in-order-accept-peek-commit`: sequential acceptance, readiness lookup and explicit commit.
- `sequence/out-of-order-buffer-and-replay`: buffers a descending sequence and fills the missing prefix through `RecoveryCoordinator`.
- `checkpoint/memory-store-serialized-commit`: serialized checkpoint advancement through `CheckpointManager` and `MemoryCheckpointStore`.
- `transport/websocket-sequential-dispatch`: inbound message dispatch through `WebSocketClient`.
- `transport/websocket-outbound-queue-enqueue-flush`: enqueue and FIFO flush through the bounded outbound queue.
- `memory/inbound-overflow-bounded-burst`: holds one consumer callback, fills the inbound queue and records queue occupancy, overflow count and heap delta.

## Reproducibility

The runner performs one warmup by default and reports the median of five measured samples, individual sample durations, operation count and throughput. It also prints Node version, OS, architecture and available parallelism.

Optional environment variables:

```bash
SOCKKER_BENCH_SAMPLES=7 SOCKKER_BENCH_WARMUPS=2 SOCKKER_BENCH_SCALE=2 pnpm bench
```

For heap observations with an explicit garbage-collection opportunity:

```bash
NODE_OPTIONS=--expose-gc pnpm bench
```
