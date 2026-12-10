# Releasing Sockker

## One-time npm setup

1. Confirm the scoped package is available: `npm view @sockker/core`. If it resolves to an existing package, verify that it belongs to the `sockker` organisation before proceeding.
2. Create the `@sockker/core` package under the `sockker` npm organisation. The package name is scoped; the product and GitHub repository remain named `Sockker` and `sockker`.
3. In the `@sockker/core` package settings, add a GitHub Actions Trusted Publisher with:
   - Owner: `weluvabid`
   - Repository: `sockker`
   - Workflow filename: `release.yml`
   - Environment: leave unset (this workflow does not declare a GitHub environment)
   - Allowed action: keep stage-only publishing enabled; do not enable direct `npm publish`
4. Confirm public package access. `publishConfig.access` is already set to `public`.
5. Protect `main` and require the CI workflow to pass before merging.

The release workflow uses Node.js 24 and installs npm CLI `^11.15.0`, which is required for staged publishing. GitHub Actions uses OIDC Trusted Publishing to stage the package; it does not publish directly. npm generates provenance for the staged release. A maintainer reviews the staged package and approves it with 2FA before it becomes publicly available.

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
6. Create and push the matching version tag, `v0.1.0`, after the release commit is on `main`.
7. Wait for the Release workflow to stage `@sockker/core@0.1.0`.
8. Review the staged package in npm's **Staged Packages** page (or with `npm stage list @sockker/core`, `npm stage view <stage-id>`, and `npm stage download <stage-id>`).
9. Approve the staged package in npmjs.com or run `npm stage approve <stage-id>`. Approval requires maintainer 2FA and makes the version publicly available.

The tag must match `package.json` exactly. The release workflow verifies this before staging. Complete the first successful Trusted Publishing stage operation within two days of creating the publisher configuration.

## What the release workflow does

- Installs the locked dependencies.
- Runs unit tests, type checking, lint and formatting checks.
- Builds the package and runs the Chromium, Firefox and WebKit browser suite.
- Packs the package into a temporary directory and verifies its contents.
- Installs the packed tarball into a clean temporary consumer.
- Checks ESM imports, CommonJS `require`, and both ESM and CommonJS TypeScript declarations.
- Stages the package with npm Trusted Publishing and provenance. It does not make the version publicly available until a maintainer approves the stage with 2FA.

## Manual package inspection

```bash
pnpm build
npm pack --dry-run
pnpm pack:check
```

The package allowlist includes `dist`, `docs`, `bench/README.md`, `README.md`, and `LICENSE`. Benchmark code, tests, and development configuration stay out of the published tarball.
