# Sockker

Lightweight event recovery for real-time applications.

> Early development. The public API and recovery protocol are not yet stable.

## Current capabilities

- Bounded event sequencing and reordering.
- Duplicate detection and missing-range detection.
- Explicit contiguous commit tracking.
- Replay coordination with partial responses, retries and cancellation.
- Compare-and-set checkpoints with in-memory and IndexedDB stores.

## Development

```bash
pnpm install
pnpm test
pnpm typecheck
pnpm build
```
