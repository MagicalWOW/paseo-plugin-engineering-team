---
name: paseo-engineers
description: Use when setting up, inspecting, or updating Paseo Engineers, guilds, model or profile settings, memory/skills toggles, or per-project team assignments (.paseo/engineers.json), even if the user only asks to configure their Paseo engineering team, add or rename an Engineer, or change a project's default Engineer. Not for designing team structure or authoring and sharpening Engineer role descriptions (use paseo-engineer-design), messaging or calling active Engineers during a session, editing Engineer memory or skill files, or developing Paseo plugins.
compatibility: Requires Node.js 20+ and the paseo-engineers CLI (on PATH, from an installed paseo-engineers Paseo plugin, or in a local checkout). Optional paseo CLI or Paseo MCP access for inspecting daemon profiles, providers, models, and registered projects.
---

# Paseo Engineers

Configure global Paseo Engineers, guilds, model/profile settings, memory/skills toggles, and per-project team assignments (`.paseo/engineers.json`) through the `paseo-engineers` CLI.

## Before you start

1. Check Node.js 20+: run `node -v`. If Node.js is missing or older than v20, stop and tell the user; do not install runtimes without approval.
2. Resolve the CLI command to run (use the first option that succeeds for every command below):
   - Run `paseo-engineers --help`. If it exits 0, use `paseo-engineers`.
   - Otherwise, if the `paseo` CLI is available, run `paseo plugin ls paseo-engineers --json`, read the entry's `path`, and verify `node <path>/scripts/paseo-engineers.mjs --help`. If it exits 0, use `node <path>/scripts/paseo-engineers.mjs`.
   - Otherwise, if `./scripts/paseo-engineers.mjs` exists in the current directory, verify `node ./scripts/paseo-engineers.mjs --help` and use `node ./scripts/paseo-engineers.mjs`.
   - If none work, stop and tell the user that `paseo-engineers` is not available. Do not install packages or edit `PATH` without user approval.
3. Confirm host and environment parity:
   - The CLI edits local files at `PASEO_ENGINEERS_DIR` or `<PASEO_HOME>/paseo-engineers/engineers/<slug>.md` (default `~/.paseo/paseo-engineers/engineers/<slug>.md`) and `<project>/.paseo/engineers.json`.
   - Changes only affect a Paseo daemon running on the same host (or shared filesystem) with matching `PASEO_HOME` / `PASEO_ENGINEERS_DIR`. If the user targets a remote daemon, run the CLI on that daemon's host with matching environment variables.
4. Keep scope strict: this CLI manages Engineer definitions and `.paseo/engineers.json` only. It does not edit Engineer memory/decisions, Engineer skills, dreaming settings, or live agent tabs.

## Steps

### 1. Inspect existing state

Read current global Engineers, guilds, and project assignments first so you match existing slugs, guild spellings, defaults, and instructions:

```bash
paseo-engineers list --json
paseo-engineers guilds --json
paseo-engineers project list --json
```

- Pass `--project <path>` when targeting another repository, or when running from inside a linked git worktree and intending to update the main repository. Verify the returned `projectPath` before changing project assignments.
- When assigning to a project, check registered Paseo projects (`paseo project ls --json` if the `paseo` CLI is available, or list projects/workspaces through Paseo session tools) to confirm Paseo tracks that directory.

### 2. Inspect available profiles and models

Skip this step if you are not creating an Engineer or changing model/profile settings. Never guess profile, provider, model, mode, or thinking IDs.

- If Paseo session tools are available, inspect configured Agent Profiles (for example `list_profiles` and each profile's notes), providers and models (`list_providers`, `list_models`), and valid provider options (`inspect_provider`).
- Otherwise use the `paseo` CLI (replace `codex` with a provider ID from `provider ls`, and ask the user for any profile ID if using `--profile`):

```bash
paseo provider ls --json
paseo provider models codex --thinking --json
```

- If neither Paseo session tools nor the `paseo` CLI are available, ask the user for the exact profile ID or provider/model IDs.

Default to `--profile <id>` when a matching Paseo Agent Profile exists. Use `--provider <provider>` (with optional `--model`, `--mode`, `--thinking`, `--set-option key=value`) when the Engineer needs custom model settings.

### 3. Separate global roles from project instructions

- Put cross-project role behavior in the global Engineer (`--goal`, `--job-description`, `--success-criteria`, `--when-to-call`, `--what-not-to-do`).
- Keep `--goal` short so `${name} - ${goal}` fits within 72 characters (Paseo truncates slash command descriptions at 72 characters). Keep both `--goal` and `--when-to-call` front-loaded and under 180 characters (Paseo truncates them at 180 characters in teammates' inline team rosters).
- Put repository paths, stack rules, build/test commands, and repo-specific constraints in project `--instructions`, never in the global Engineer definition.

### 4. Apply changes with `--json`

Always pass `--json` so structured output goes to `stdout` while any `Warning:` messages go cleanly to `stderr`. Substitute verified profile/provider/model IDs from Step 2 in place of the placeholder values below.

Create global Engineers (`--name` is required; `--slug` is derived from `--name` if omitted):

```bash
paseo-engineers create \
  --name "Frontend Dev" \
  --slug frontend-dev \
  --guilds "UX,Frontend" \
  --profile fast-default \
  --goal "Build accessible, fast UI components." \
  --job-description "Own frontend architecture, component implementation, styling, and client state." \
  --success-criteria "Components render cleanly on desktop and mobile and pass typecheck." \
  --when-to-call "When implementing UI features, fixing layout bugs, or reviewing UX flows." \
  --what-not-to-do "Do not modify backend schemas without coordinating first." \
  --json

paseo-engineers create \
  --name "Backend Dev" \
  --slug backend-dev \
  --guilds "Backend,API" \
  --provider codex \
  --model gpt-5.4 \
  --mode full-access \
  --thinking high \
  --set-option fast_mode=true \
  --goal "Design and build reliable APIs and services." \
  --json
```

Edit, switch model mode, toggle memory/skills, duplicate, or delete a global Engineer:

```bash
paseo-engineers edit frontend-dev --add-guild "Design" --json
paseo-engineers edit frontend-dev --clear-profile --provider codex --model gpt-5.4 --thinking high --json
paseo-engineers edit backend-dev --no-global-memory --no-global-skills --json
paseo-engineers duplicate frontend-dev --name "Mobile Dev" --add-guild "Mobile" --json
paseo-engineers delete mobile-dev --json
```

For multi-line role sections or project instructions, pass `--<field>-file <path>` (or `-` to read from stdin; at most one `-` per command).

Manage per-project assignments (`project assign` creates `.paseo/engineers.json` if missing and preserves existing instructions, default state, and toggles you do not explicitly override):

```bash
paseo-engineers project assign frontend-dev \
  --instructions "Use the repo component library and run npm run typecheck before finishing." \
  --default \
  --json

paseo-engineers project assign frontend-dev \
  --mute-global-memory \
  --no-project-skills \
  --json

paseo-engineers project set-instructions frontend-dev --instructions-file - --json <<'EOF'
Use the repo component library.
Run npm run typecheck before finishing.
EOF

paseo-engineers project set-default frontend-dev --json
paseo-engineers project set-default --none --json
paseo-engineers project assign backend-dev --json
paseo-engineers project unassign backend-dev --json
```

### 5. Verify the result

Inspect the saved state after any change:

```bash
paseo-engineers show frontend-dev --json
paseo-engineers project list --json
```

Confirm the slug, guilds, `modelConfigMode`, model/profile fields, memory/skills toggles, default Engineer, and `projectPath` match the request, and check `stderr` for any warnings emitted by the mutation commands.

## Rules

- **Never hand-edit Engineer `.md` files or `.paseo/engineers.json`**: always mutate through `paseo-engineers` so writes stay atomic, schema-valid, and canonical. If an existing file is already malformed so the CLI refuses to parse it, repair only the syntax error minimally (or ask the user before overwriting) and re-verify with the CLI.
- **Confirm destructive changes before running them**: require explicit user confirmation before `paseo-engineers delete <slug>`, before `paseo-engineers project unassign <slug>` when project instructions would be lost, or before clearing non-empty instructions or all guilds. CLI mutations are immediate with no undo.
- **Make every new or switched Engineer launchable**: set `--profile <id>` or `--provider <provider>` (and `--model <model>` when the provider has no catalog default). An Engineer without a profile or provider cannot be launched in Paseo.
- **Never invent IDs**: use only verified profile, provider, model, mode, and thinking IDs from Step 2; invalid IDs cause Engineer launches to fail.
- **Never store secrets**: keep API keys, tokens, passwords, and personal credentials out of Engineer files and `.paseo/engineers.json` (project files are commonly committed to git).
- **Target the intended repository root**: when running from inside a linked git worktree, pass `--project <main-repo>` unless the user explicitly asked for a worktree-local override.

## Gotchas

- **Worktree precedence**: At runtime, Paseo reads `<worktree>/.paseo/engineers.json` first and only falls back to `<main-repo>/.paseo/engineers.json` when the worktree file does not exist. Writing a `.paseo/engineers.json` in a worktree shadows the main repo's team config in that worktree. Without `--project`, the CLI auto-resolves to the worktree and prints a `Warning:` on `stderr` showing the main repo path.
- **Project registration**: The CLI writes `.paseo/engineers.json` to any existing directory, but Paseo's UI and daemon only load it for directories registered as a Paseo project (or a workspace of one).
- **Fresh tab required after edits**: Paseo's daemon watches global Engineer files automatically (no daemon restart needed), but already-open Engineer tabs keep their startup role/instruction/toggle snapshot (flagged as stale) until you open a fresh Engineer tab.
- **Renames, deletions, and unassignments do not cascade**: `edit --new-slug <new>` and `delete <slug>` only touch `<engineersDir>/<slug>.md`. They do not update `.paseo/engineers.json` (deleted slugs show `exists: false` / `missing` in `project list`) or move/delete global (`memory/<slug>/`, `skills/<slug>/`) or project (`.paseo/engineers/<slug>/`) knowledge folders. `project unassign` also leaves `.paseo/engineers/<slug>/` on disk. The CLI warns on `stderr` when leftovers exist; update affected projects and report leftover folders to the user.
- **Model/profile mode switching**: `--profile` cannot be combined with `--clear-profile` or custom model flags, and custom model flags fail on a profile-mode Engineer unless you switch modes via `--clear-profile` or `--provider <provider>`. Switching modes automatically clears the inactive side's fields. Changing `--provider` on a custom-mode Engineer keeps the previous `model` and warns on `stderr` unless you also pass `--model <id>` or `--model ""`.
- **Slash command eligibility**: Direct `/<slug>` shortcuts convert `_` to `-`, require a leading letter `a-z` (digit-leading slugs get no `/<slug>`), skip reserved command names (CLI warns on `stderr`), and give Engineer slugs precedence over guild slugs on collisions. All valid Engineers and guilds still work via `@<slug>`, `/engineer <slug>`, and `/guild <guild>`.
- **Default toggles are omitted in `--json`**: `globalMemoryEnabled`, `globalSkillsEnabled`, `projectMemoryEnabled`, and `projectSkillsEnabled` default to `true`; `muteGlobalMemory` defaults to `false`. Unset keys are omitted from JSON output rather than printed with defaults.
- **Symlinks and malformed files**: The CLI refuses symlinked Engineer `.md` files, `.paseo` directories, and `.paseo/engineers.json` files. `list` skips malformed `.md` files with a `stderr` warning (exiting 0); `project` subcommands fail without modifying malformed `.paseo/engineers.json`.

## Done when

- `show <slug> --json` and/or `project list --json` exit 0 with the exact requested configuration and `projectPath`.
- Any `stderr` warnings (unlaunchable Engineer, worktree auto-resolution, provider/model mismatch, slash command restriction, orphaned knowledge folders) are resolved or clearly reported to the user.
- If open Engineer tabs are affected by the change, remind the user to open a fresh tab to pick up the updated context.

## Files

- `references/cli-reference.md`: Read when you need the full command/option tables, flag aliases, `--set-option` scalar parsing, JSON output shapes, stderr warning catalog, reserved slash command names, or reference-only on-disk file formats.
