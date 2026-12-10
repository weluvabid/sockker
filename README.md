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

## Browser integration tests

The browser suite exercises the native WebSocket and IndexedDB implementations in Chromium, Firefox and WebKit.

```bash
pnpm install --no-frozen-lockfile
pnpm exec playwright install chromium firefox webkit
pnpm test:browser
```

The browser test command builds the package before launching Playwright. The test server and WebSocket fault injector are local-only and bind to `127.0.0.1`.
