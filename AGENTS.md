# Factory

Open-source Paseo plugin (`factory`) with a companion CLI (`scripts/factory.mjs`) and agent skills (`skills/paseo-factory/` for CLI configuration, `skills/paseo-factory-worker-design/` for designing teams and authoring/auditing Worker definitions). Publish `@presswow/factory` publicly on npm and keep Git installs available. Use `npm:@presswow/factory` as the Paseo directory source.

## Layout

- `paseo-plugin.json`, `OVERVIEW.md`, `assets/` - plugin manifest and directory listing content.
- `index.client.tsx`, `client/` - Paseo app UI (React Native primitives only, no DOM globals or HTML tags).
- `index.server.ts`, `server/` - daemon runtime (use `server.addHook`, never deprecated `on`/`before`).
- `shared/` - runtime-agnostic Zod contracts and types.
- `tests/` - Node test suite (covers plugin behavior, CLI, and directory publishing invariants).
- `bin/`, `.githooks/`, `paseo.json` - local checks, merge, and release scripts.

## Rules

- Local `./bin/check` is the sole verification gate. Keep `.github/` workflows absent (no GitHub Actions CI or release workflows).
- Release directly from Dev-1 with `./bin/release`, which publishes to npm via ephemeral web auth (browser approval link, temporary `NPM_CONFIG_USERCONFIG`, immediate `npm logout`, zero stored npm tokens).
- Keep runtime boundaries strict (`client/`, `server/`, `shared/`) and runtime dependencies at zero. Put host-provided packages and types in `devDependencies`.
- Keep `OVERVIEW.md` and its translations free of install commands (`paseo plugin add`, `npm install`, `npm i`).
- Keep `.paseo/` and `.paseo-factory/` gitignored and untracked in this public repository.

## Commands

- `./bin/check` - syntax, config, typecheck, and test gate (stamps clean `HEAD` for `.githooks/pre-push`).
- `./bin/dev` - prints local Paseo install, reload, and log commands.
- `./bin/merge [<branch>]` - merges a branch into `main`, runs `./bin/check`, and pushes `main`.
- `./bin/release [--dry-run] <major|minor|patch|security|X.Y.Z>` - on clean, synced `main`, commits any version bump, runs `./bin/check` offline, atomically pushes `main` and `v<version>`, then publishes `@presswow/factory@<version>` directly to npm with ephemeral web auth. No local `gh` or stored npm tokens required.
- `./bin/deploy [--dry-run]` - checks release readiness and prints steps to release, verify a fresh npm install, and submit to the Paseo directory. Dry runs skip branch and remote checks.
