# Paseo Engineers

Open-source Paseo plugin (`paseo-engineers`) with a companion CLI (`scripts/paseo-engineers.mjs`) and skill (`skills/paseo-engineers/`). Distributed as a public Git plugin for the Paseo plugin directory.

## Layout

- `paseo-plugin.json`, `OVERVIEW.md`, `assets/` - plugin manifest and directory listing content.
- `index.client.tsx`, `client/` - Paseo app UI (React Native primitives only, no DOM globals or HTML tags).
- `index.server.ts`, `server/` - daemon runtime (use `server.addHook`, never deprecated `on`/`before`).
- `shared/` - runtime-agnostic Zod contracts and types.
- `tests/` - Node test suite (covers plugin behavior, CLI, and directory publishing invariants).
- `bin/`, `.githooks/`, `paseo.json` - local checks, merge and release scripts.

## Rules

- Run checks locally with `./bin/check`. Keep this repository free of GitHub Actions workflows.
- Keep runtime boundaries strict (`client/`, `server/`, `shared/`) and host-provided packages in `devDependencies`.
- Keep `OVERVIEW.md` free of install commands (`paseo plugin add`, `npm install`, `npm i`).
- Keep `.paseo/` gitignored and untracked in this public repository.

## Commands

- `./bin/check` - syntax, config, typecheck, and test gate (stamps clean `HEAD` for `.githooks/pre-push`).
- `./bin/dev` - prints local Paseo install, reload, and log commands.
- `./bin/merge [<branch>]` - merges a branch into `main`, runs `./bin/check`, and pushes `main`.
- `./bin/deploy [--dry-run]` - tags and pushes `v<version>` from `package.json` on synced, checked `main` (optional `gh` release).
