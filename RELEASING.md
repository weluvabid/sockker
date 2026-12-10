# Releasing Sockker

## One-time npm setup

1. Create the `sockker` package on npm under the intended publisher account.
2. Configure npm Trusted Publishing for this GitHub repository and the release workflow.
3. Confirm the package is configured for public access. `publishConfig.access` is already set to `public`.
4. Protect the default branch and require the CI workflow to pass before merging.

The release workflow uses npm provenance and GitHub Actions OIDC. It does not use a long-lived npm token.

## Local commit gates

Install the repository hooks once in each clone:

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install chromium firefox webkit
pnpm hooks:install
```

Every commit then runs `pnpm release:check` through the pre-commit hook. This includes unit tests, TypeScript checking, lint, formatting, all three browser engines, and package verification. The commit-msg hook enforces Conventional Commits.

Run the same command manually before opening a pull request:

```bash
pnpm release:check
```

## Prepare a release

1. Update `version` in `package.json` and the matching importer metadata in `pnpm-lock.yaml` if pnpm changes it.
2. Update `CHANGELOG.md` with the release contents.
3. Run the complete local release check:

   ```bash
   pnpm install --frozen-lockfile
   pnpm release:check
   ```

4. Review the packed file list and inspect the generated declarations.
5. Merge the release commit.
6. Create and push the matching version tag, for example `v0.1.0`.

The tag must match `package.json` exactly. The release workflow verifies this before publishing.

## What the release workflow does

- Installs the locked dependencies.
- Runs unit tests, type checking, lint and formatting checks.
- Builds the package and runs the Chromium, Firefox and WebKit browser suite.
- Packs the package into a temporary directory and verifies its contents.
- Installs the packed tarball into a clean temporary consumer.
- Checks ESM imports, CommonJS `require`, and both ESM and CommonJS TypeScript declarations.
- Publishes the package with npm provenance.

## Manual package inspection

```bash
pnpm build
npm pack --dry-run
pnpm pack:check
```

The package allowlist includes `dist`, `docs`, `bench/README.md`, `README.md`, and `LICENSE`. Benchmark code, tests, and development configuration stay out of the published tarball.
