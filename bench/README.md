# Benchmarks

Run from the repository root:

```bash
pnpm bench
```

The command builds the package and runs the benchmark suite against the built ESM entry point. It adds no runtime dependencies.

## Workloads

- `sequence/in-order-accept-peek-commit`: sequential acceptance, readiness lookup and explicit commit.
- `sequence/out-of-order-buffer-and-replay`: buffers a descending sequence and fills the missing prefix through `RecoveryCoordinator`.
- `checkpoint/memory-store-serialized-commit`: serialized checkpoint advancement through `CheckpointManager` and `MemoryCheckpointStore`.
- `transport/websocket-sequential-dispatch`: native client dispatch through a deterministic in-process WebSocket double.
- `memory/inbound-overflow-bounded-burst`: holds one consumer callback, floods the inbound path, and records queue occupancy, overflow count and approximate heap delta.

## Reproducibility

The runner performs one warmup by default and reports the median of five measured samples, individual sample durations, operation count and throughput. It also prints Node version, OS and architecture. Run on an otherwise idle machine and compare runs using the same Node version, hardware, power mode and environment.

Optional environment variables:

```bash
SOCKKER_BENCH_SAMPLES=7 SOCKKER_BENCH_WARMUPS=2 SOCKKER_BENCH_SCALE=2 pnpm bench
```

For less noisy heap measurements, run with exposed garbage collection:

```bash
NODE_OPTIONS=--expose-gc pnpm bench
```

Heap delta is an approximate process-heap observation, not a retained-size measurement or a substitute for a heap profiler. The burst workload intentionally measures the application queue's bounded behavior; it does not measure the browser's internal WebSocket receive buffer.

These are baseline measurements, not performance guarantees. No hard CI thresholds are set until stable baselines exist across representative machines.
