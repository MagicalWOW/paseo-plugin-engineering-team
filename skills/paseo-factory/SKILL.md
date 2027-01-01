---
name: paseo-factory
description: Use when setting up, inspecting, or updating Factory Workers, Teams, model or profile settings, memory/skills toggles, or per-project workforce assignments (.paseo-factory/config.json) via the factory CLI (factory / npx @presswow/factory), even if the user only asks to configure their Factory workforce, add or rename a Worker, or change a project's default Worker. Not for designing workforce structure or authoring and sharpening Worker role descriptions (use paseo-factory-worker-design), messaging or calling active Workers during a session (use in-session factory_* tools), editing Worker memory or skill files, or developing Paseo plugins.
compatibility: Requires Node.js 20+ and the factory CLI (on PATH, via npx @presswow/factory, from an installed paseo-factory Paseo plugin, or in a local checkout). Optional paseo CLI or Paseo MCP access for inspecting daemon profiles, providers, models, and registered projects.
---

# Paseo Factory

Configure global Factory Workers, Teams, model/profile settings, memory/skills toggles, and per-project workforce assignments (`.paseo-factory/config.json`) through the `factory` CLI.

## Before you start

1. Check Node.js 20+: run `node -v`. If Node.js is missing or older than v20, stop and tell the user; do not install runtimes without approval.
2. Resolve the CLI command to run (use the first option that succeeds for every command below):
   - Run `factory --help`. If it exits 0, use `factory`.
   - Otherwise, if the `paseo` CLI is available, run `paseo plugin ls paseo-factory --json`, read the entry's `path`, and verify `node <path>/scripts/factory.mjs --help`. If it exits 0, use `node <path>/scripts/factory.mjs`.
   - Otherwise, if `./scripts/factory.mjs` exists in the current directory, verify `node ./scripts/factory.mjs --help` and use `node ./scripts/factory.mjs`.
   - Otherwise, if the user wants to run the published npm package without installing globally, ask before running `npx @presswow/factory --help`.
   - If none work, stop and tell the user that `factory` is not available. Do not install packages or edit `PATH` without user approval.
3. Confirm host and environment parity:
   - The CLI edits local files at `PASEO_FACTORY_DIR` or `<PASEO_HOME>/factory/workers/<slug>.md` (default `~/.paseo/factory/workers/<slug>.md`) and `<project>/.paseo-factory/config.json`.
   - Changes only affect a Paseo daemon running on the same host (or shared filesystem) with matching `PASEO_HOME` / `PASEO_FACTORY_DIR`. If the user targets a remote daemon, run the CLI on that daemon's host with matching environment variables.
4. Keep scope strict: this CLI manages Worker definitions and `.paseo-factory/config.json` only. It does not edit Worker memory/decisions, Worker skills, dreaming settings, or live agent tabs. For live in-session collaboration with active Workers, use Paseo's `factory_*` tools (`factory_list`, `factory_call`, `factory_message`, `factory_message_team`, `factory_get_context`).

## Steps

### 1. Inspect existing state

Read current global Workers, Teams, and project assignments first so you match existing slugs, Team spellings, defaults, and memory/skills toggles:

```bash
factory list --json
factory teams --json
factory project list --json
```

- Pass `--project <path>` when targeting another repository, or when running from inside a linked git worktree and intending to update the main repository. Verify the returned `projectPath` before changing project assignments.
- When assigning to a project, check registered Paseo projects (`paseo project ls --json` if the `paseo` CLI is available, or list projects/workspaces through Paseo session tools) to confirm Paseo tracks that directory.

### 2. Inspect available profiles and models

Skip this step if you are not creating a Worker or changing model/profile settings. Never guess profile, provider, model, mode, or thinking IDs.

- If Paseo session tools are available, inspect configured Agent Profiles (for example `list_profiles` and each profile's notes), providers and models (`list_providers`, `list_models`), and valid provider options (`inspect_provider`).
- Otherwise use the `paseo` CLI (replace `codex` with a provider ID from `provider ls`, and ask the user for any profile ID if using `--profile`):

```bash
paseo provider ls --json
paseo provider models codex --thinking --json
```

- If neither Paseo session tools nor the `paseo` CLI are available, ask the user for the exact profile ID or provider/model IDs.

Default to `--profile <id>` when a matching Paseo Agent Profile exists. Use `--provider <provider>` (with optional `--model`, `--mode`, `--thinking`, `--set-option key=value`) when the Worker needs custom model settings.

### 3. Keep global Worker definitions cross-project

- Put cross-project role behavior in the global Worker (`--goal`, `--job-description`, `--success-criteria`, `--when-to-call`, `--what-not-to-do`).
- Keep `--goal` short so `${name} - ${goal}` fits within 72 characters (Paseo truncates slash command descriptions at 72 characters). Keep both `--goal` and `--when-to-call` front-loaded and under 180 characters (Paseo truncates them at 180 characters in teammates' inline workforce rosters).
- Keep repository paths, stack rules, build/test commands, and repo-specific constraints out of global Worker definitions (general project rules belong in the project's `AGENTS.md`; role-specific project knowledge belongs in that Worker's project memory or project skills).

### 4. Apply changes with `--json`

Always pass `--json` so structured output goes to `stdout` while any `Warning:` messages go cleanly to `stderr`. Substitute verified profile/provider/model IDs from Step 2 in place of the placeholder values below.

Create global Workers (`--name` is required; `--slug` is derived from `--name` if omitted):

```bash
factory create \
  --name "Frontend Dev" \
  --slug frontend-dev \
  --teams "UX,Frontend" \
  --profile fast-default \
  --goal "Build accessible, fast UI components." \
  --job-description "Own frontend architecture, component implementation, styling, and client state." \
  --success-criteria "Components render cleanly on desktop and mobile and pass typecheck." \
  --when-to-call "When implementing UI features, fixing layout bugs, or reviewing UX flows." \
  --what-not-to-do "Do not modify backend schemas without coordinating first." \
  --json

factory create \
  --name "Backend Dev" \
  --slug backend-dev \
  --teams "Backend,API" \
  --provider codex \
  --model gpt-5.4 \
  --mode full-access \
  --thinking high \
  --set-option fast_mode=true \
  --goal "Design and build reliable APIs and services." \
  --json
```

Edit, switch model mode, toggle memory/skills, duplicate, or delete a global Worker:

```bash
factory edit frontend-dev --add-team "Design" --json
factory edit frontend-dev --clear-profile --provider codex --model gpt-5.4 --thinking high --json
factory edit backend-dev --no-global-memory --no-global-skills --json
factory duplicate frontend-dev --name "Mobile Dev" --add-team "Mobile" --json
factory delete mobile-dev --json
```

For multi-line role sections, pass `--<field>-file <path>` (or `-` to read from stdin; at most one `-` per command).

Manage per-project assignments (`project assign` creates `.paseo-factory/config.json` if missing and preserves existing default state and toggles you do not explicitly override):

```bash
factory project assign frontend-dev \
  --default \
  --json

factory project assign frontend-dev \
  --mute-global-memory \
  --no-project-skills \
  --json

factory project set-default frontend-dev --json
factory project set-default --none --json
factory project assign backend-dev --json
factory project unassign backend-dev --json
```

### 5. Verify the result

Inspect the saved state after any change:

```bash
factory show frontend-dev --json
factory project list --json
```

Confirm the slug, teams, `modelConfigMode`, model/profile fields, memory/skills toggles, default Worker, and `projectPath` match the request, and check `stderr` for any warnings emitted by the mutation commands.

## Rules

- **Never hand-edit Worker `.md` files or `.paseo-factory/config.json`**: always mutate through `factory` so writes stay atomic, schema-valid, and canonical. If an existing file is already malformed so the CLI refuses to parse it, repair only the syntax error minimally (or ask the user before overwriting) and re-verify with the CLI.
- **Confirm destructive changes before running them**: require explicit user confirmation before `factory delete <slug>`, before `factory project unassign <slug>`, or before clearing non-empty role sections or all teams. CLI mutations are immediate with no undo.
- **Make every new or switched Worker launchable**: set `--profile <id>` or `--provider <provider>` (and `--model <model>` when the provider has no catalog default). A Worker without a profile or provider cannot be launched in Paseo.
- **Never invent IDs**: use only verified profile, provider, model, mode, and thinking IDs from Step 2; invalid IDs cause Worker launches to fail.
- **Never store secrets**: keep API keys, tokens, passwords, and personal credentials out of Worker files and `.paseo-factory/config.json` (project files are commonly committed to git).
- **Target the intended repository root**: when running from inside a linked git worktree, pass `--project <main-repo>` unless the user explicitly asked for a worktree-local override.

## Gotchas

- **Worktree precedence**: At runtime, Paseo reads `<worktree>/.paseo-factory/config.json` first and only falls back to `<main-repo>/.paseo-factory/config.json` when the worktree file does not exist. Writing a `.paseo-factory/config.json` in a worktree shadows the main repo's workforce config in that worktree. Without `--project`, the CLI auto-resolves to the worktree and prints a `Warning:` on `stderr` showing the main repo path.
- **Project registration**: The CLI writes `.paseo-factory/config.json` to any existing directory, but Paseo's UI and daemon only load it for directories registered as a Paseo project (or a workspace of one).
- **Fresh tab required after edits**: Paseo's daemon watches global Worker files automatically (no daemon restart needed), but already-open Worker tabs keep their startup role and toggle snapshot (flagged as stale) until you open a fresh Worker tab.
- **Renames, deletions, and unassignments do not cascade**: `edit --new-slug <new>` and `delete <slug>` only touch `<workersDir>/<slug>.md`. They do not update `.paseo-factory/config.json` (deleted slugs show `exists: false` / `missing` in `project list`) or move/delete global (`memory/<slug>/`, `skills/<slug>/`) or project (`.paseo-factory/workers/<slug>/`) knowledge folders. `project unassign` also leaves `.paseo-factory/workers/<slug>/` on disk. The CLI warns on `stderr` when leftovers exist; update affected projects and report leftover folders to the user.
- **Model/profile mode switching**: `--profile` cannot be combined with `--clear-profile` or custom model flags, and custom model flags fail on a profile-mode Worker unless you switch modes via `--clear-profile` or `--provider <provider>`. Switching modes automatically clears the inactive side's fields. Changing `--provider` on a custom-mode Worker keeps the previous `model` and warns on `stderr` unless you also pass `--model <id>` or `--model ""`.
- **Slash command eligibility**: Direct `/<slug>` shortcuts convert `_` to `-`, require a leading letter `a-z` (digit-leading slugs get no `/<slug>`), skip reserved command names (CLI warns on `stderr`), and give Worker slugs precedence over Team slugs on collisions. All valid Workers and Teams still work via `@<slug>`, `/worker <slug>`, and `/team <team>`.
- **Default toggles are omitted in `--json`**: `globalMemoryEnabled`, `globalSkillsEnabled`, `projectMemoryEnabled`, and `projectSkillsEnabled` default to `true`; `muteGlobalMemory` defaults to `false`. Unset keys are omitted from JSON output rather than printed with defaults.
- **Symlinks and malformed files**: The CLI refuses symlinked Worker `.md` files, `.paseo-factory` directories, and `.paseo-factory/config.json` files. `list` skips malformed `.md` files with a `stderr` warning (exiting 0); `project` subcommands fail without modifying malformed `.paseo-factory/config.json`.

## Done when

- `show <slug> --json` and/or `project list --json` exit 0 with the exact requested configuration and `projectPath`.
- Any `stderr` warnings (unlaunchable Worker, worktree auto-resolution, provider/model mismatch, slash command restriction, orphaned knowledge folders) are resolved or clearly reported to the user.
- If open Worker tabs are affected by the change, remind the user to open a fresh tab to pick up the updated context.

## Files

- `references/cli-reference.md`: Read when you need the full command/option tables, flag aliases, `--set-option` scalar parsing, JSON output shapes, stderr warning catalog, reserved slash command names, or reference-only on-disk file formats.
