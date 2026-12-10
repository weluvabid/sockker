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

## Recorded run

| Environment    | Value    |
| -------------- | -------- |
| Node           | v26.14.0 |
| Platform       | darwin   |
| Architecture   | arm64    |
| Available CPUs | 14       |
| Samples        | 5        |
| Warmups        | 1        |
| Scale          | 1        |
| GC exposed     | false    |

| Workload                               | Operations | Median (ms) | Operations/s |
| -------------------------------------- | ---------: | ----------: | -----------: |
| Sequence in-order accept/peek/commit   |     20,000 |       0.633 |   31,612,207 |
| Sequence out-of-order buffer/replay    |     20,000 |       1.170 |   17,088,540 |
| Memory checkpoint serialized commit    |     20,000 |       3.329 |    6,008,561 |
| WebSocket sequential dispatch          |     20,000 |       1.005 |   19,890,602 |
| WebSocket outbound queue enqueue/flush |     20,000 |       9.988 |    2,002,445 |
| Inbound overflow bounded burst         |     10,000 |       0.102 |   97,680,098 |

### Sample durations (ms)

| Workload                 | Samples                               |
| ------------------------ | ------------------------------------- |
| Sequence in-order        | `0.844, 0.599, 0.633, 0.634, 0.633`   |
| Sequence out-of-order    | `1.537, 1.755, 1.139, 1.170, 0.897`   |
| Memory checkpoint        | `3.742, 3.329, 3.264, 3.432, 3.247`   |
| WebSocket dispatch       | `3.589, 0.921, 1.005, 1.244, 0.840`   |
| WebSocket outbound queue | `9.402, 10.002, 10.017, 9.988, 9.986` |
| Inbound overflow burst   | `0.176, 0.133, 0.099, 0.102, 0.078`   |

The inbound overflow workload also recorded a capacity of `256`, maximum waiting count of `255`, one active message at the capacity boundary, one overflow, and a heap delta of `45,592` bytes.

The benchmark runner emits the complete measurements as newline-delimited JSON so runs can be retained and compared.

Measured on a Mac Studio M4 Max.
