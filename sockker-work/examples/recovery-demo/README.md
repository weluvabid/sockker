# Sockker Recovery Lab

A Vite-powered browser demo of the event recovery lifecycle using the published `@sockker/core@0.1.0` package.

**[Open the live demo](https://weluvabid.github.io/sockker/)**

## Run locally

From the repository root:

```sh
pnpm install
pnpm demo
```

Open `http://127.0.0.1:4173`.

## Production build

```sh
pnpm demo:build
```

The static site is generated in `dist/recovery-demo`. The build uses relative asset URLs, so the same output works at the GitHub Pages project path (`/sockker/`) and when previewed from a static server.

## Scope

The demo exercises the real `SequenceBuffer`, `RecoveryCoordinator`, `CheckpointManager`, and `MemoryCheckpointStore` APIs. Its replay source and checkpoint store are deterministic in-browser fixtures; it does not establish a live WebSocket connection or contact a replay backend.

The typography and visual tokens match the ArrayForge browser benchmark page. Atkinson Hyperlegible font files are loaded from the ArrayForge repository and remain subject to the [font license](https://github.com/weluvabid/arrayforge/blob/main/benchmarks/browser/fonts/LICENSE.txt).

## GitHub Pages

The `Deploy recovery demo to GitHub Pages` workflow builds this Vite app and deploys `dist/recovery-demo` to GitHub Pages on pushes to `main` that affect the demo or its build configuration. Set **Settings → Pages → Build and deployment → Source** to **GitHub Actions** for the first deployment.
