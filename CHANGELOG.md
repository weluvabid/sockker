# Changelog

All notable changes to Sockker are documented here.

## [0.1.0] - 2026-12-10

### Added

- Bounded sequence buffering, duplicate detection, gap discovery, and explicit contiguous commits.
- Replay coordination with partial-range recovery, retries, cancellation, and protocol validation.
- Serialized checkpoint management with compare-and-set storage.
- In-memory and IndexedDB checkpoint stores.
- WebSocket transport with reconnect, heartbeat, subscriptions, and bounded inbound/outbound queues.
- Browser integration coverage across Chromium, Firefox, and WebKit.
- Cross-tab IndexedDB contention and recovery edge-case tests.
- Benchmark harness covering sequence processing, checkpoint commits, transport dispatch, outbound queueing, and bounded inbound overflow.
- Architecture, API, runtime compatibility, batching, and release documentation.
- Package verification for ESM, CommonJS, and TypeScript consumers.

### Performance

- Circular transport queues for constant-time FIFO operations.
- Reduced transport dispatch allocations and asynchronous overhead.
- Reusable text encoding for outbound byte accounting.

### Release

- Public package metadata and conditional ESM/CommonJS exports.
- GitHub Actions CI and npm Trusted Publishing workflow.
