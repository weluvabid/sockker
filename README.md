# Sockker

Lightweight event recovery for real-time applications.

> Early development. The public API and recovery protocol are not yet stable.

## Current capabilities

- Bounded event sequencing and reordering.
- Replay coordination with retries and cancellation.
- Durable checkpoints with memory and IndexedDB adapters.
- WebSocket lifecycle management, reconnects and subscription restoration.
- Bounded inbound message dispatch with sequential async consumers and queue-pressure metrics.

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm build
```
