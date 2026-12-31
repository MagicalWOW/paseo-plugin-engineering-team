# Paseo Engineers

Open-source Paseo plugin (`paseo-engineers`) with a companion CLI (`scripts/paseo-engineers.mjs`) and agent skills (`skills/paseo-engineers/` for CLI configuration, `skills/paseo-engineer-design/` for designing teams and authoring/auditing Engineer definitions). Publish `@presswow/paseo-engineers` publicly on npm and keep Git installs available. Use `npm:@presswow/paseo-engineers` as the Paseo directory source.

## Layout

- `paseo-plugin.json`, `OVERVIEW.md`, `assets/` - plugin manifest and directory listing content.
- `index.client.tsx`, `client/` - Paseo app UI (React Native primitives only, no DOM globals or HTML tags).
- `index.server.ts`, `server/` - daemon runtime (use `server.addHook`, never deprecated `on`/`before`).
- `shared/` - runtime-agnostic Zod contracts and types.
- `tests/` - Node test suite (covers plugin behavior, CLI, and directory publishing invariants).
- `bin/`, `.githooks/`, `paseo.json` - local checks, merge and release scripts.

## Rules

- Local `./bin/check` is the sole verification gate. Keep branch and pull request CI disabled.
- The only GitHub Actions workflow, `.github/workflows/release.yml`, runs only on pushed stable `vX.Y.Z` tags. It verifies the package name and version, publishes to npm with OIDC and provenance, then creates the GitHub Release if missing. Never store npm tokens.
- Keep runtime boundaries strict (`client/`, `server/`, `shared/`) and runtime dependencies at zero. Put host-provided packages and types in `devDependencies`.
- Keep `OVERVIEW.md` and its translations free of install commands (`paseo plugin add`, `npm install`, `npm i`).
- Keep `.paseo/` gitignored and untracked in this public repository.

## Commands

- `./bin/check` - syntax, config, typecheck, and test gate (stamps clean `HEAD` for `.githooks/pre-push`).
- `./bin/dev` - prints local Paseo install, reload, and log commands.
- `./bin/merge [<branch>]` - merges a branch into `main`, runs `./bin/check`, and pushes `main`.
- `./bin/release [--dry-run] <major|minor|patch|security|X.Y.Z>` - on clean, synced `main`, commits any version bump, runs `./bin/check` offline, then atomically pushes `main` and `v<version>`. No local `gh` required.
- `./bin/deploy [--dry-run]` - checks release readiness and prints steps to release, verify a fresh npm install, and submit to the Paseo directory. Dry runs skip branch and remote checks.
