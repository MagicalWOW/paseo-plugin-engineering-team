---
name: paseo-engineers
description: Use when setting up, inspecting, or changing Paseo Engineers, guilds, model or profile settings, memory/skills toggles, or per-project team assignments (.paseo/engineers.json) with the paseo-engineers CLI, even if the user only mentions configuring their Paseo engineering team. Not for messaging or calling active Engineers during a session, editing Engineer memory or skill files inside a session, or developing Paseo plugins.
compatibility: Requires Node.js 20+ and the paseo-engineers CLI on PATH (or a local checkout with scripts/paseo-engineers.mjs). Optional Paseo CLI or MCP access for inspecting daemon profiles and models.
---

# Paseo Engineers CLI

Configure global Engineers, guilds, model/profile settings, memory/skills toggles, and per-project team assignments through the `paseo-engineers` CLI.

## Before you start

1. Resolve the CLI command to run:
   - Run `paseo-engineers --help`. If it exits 0, use `paseo-engineers` for every command below.
   - Otherwise, if `scripts/paseo-engineers.mjs` exists in the current directory, run `node scripts/paseo-engineers.mjs --help` and use `node scripts/paseo-engineers.mjs` as the command prefix.
   - If neither works, stop and tell the user that `paseo-engineers` is not on `PATH` and `scripts/paseo-engineers.mjs` is not in the current directory. Do not install packages or edit `PATH` without user approval.
2. Confirm what this CLI manages:
   - Global Engineer definitions at `~/.paseo/paseo-engineers/engineers/<slug>.md` (override with `PASEO_ENGINEERS_DIR`, or set `PASEO_HOME` to resolve `<PASEO_HOME>/paseo-engineers/engineers`).
   - Project team assignments at `<project>/.paseo/engineers.json` (format version 1). `--project` defaults to the nearest enclosing git root (including git worktrees), or the current directory outside git.
   - This CLI does not edit Engineer memory/decisions, Engineer skills, dreaming settings, or live agent tabs. Use Paseo's UI or in-session tools for those.

## Steps

### 1. Inspect existing state

Read current definitions before creating, editing, renaming, or deleting anything so you match existing slugs, guild spellings, default settings, and project instructions:

```bash
paseo-engineers list --json
paseo-engineers guilds --json
paseo-engineers project list --json
```

Pass `--project <path>` when targeting another repository, and verify the returned `projectPath` before changing project assignments.

### 2. Inspect available profiles and models

Skip this step if you are not creating an Engineer or changing model settings. Never guess provider, model, mode, thinking, or profile IDs, because invalid IDs cause Engineer launches in Paseo to fail.

- If Paseo tools are available in the session, inspect configured Agent Profiles (for example `list_profiles` and read each profile's notes), providers and models (`list_providers`, `list_models`), and valid provider options (`inspect_provider`).
- Otherwise inspect providers and models through the Paseo CLI (and ask the user for any profile ID if you want `--profile`):

```bash
paseo daemon status --json
paseo provider ls --json
paseo provider models <provider> --json
```

- If neither Paseo tools nor the `paseo` CLI are available, ask the user for the exact profile ID or provider/model IDs.

Default to `--profile <id>` when a matching Paseo Agent Profile exists. Use `--provider <provider>` (with optional `--model`, `--mode`, `--thinking`, or `--set-option key=value`) when the Engineer needs custom model settings.

### 3. Separate global roles from project instructions

- Put cross-project role behavior in the global Engineer (`--goal`, `--job-description`, `--success-criteria`, `--when-to-call`, `--what-not-to-do`).
- Keep `--goal` and `--when-to-call` short and front-loaded (1-2 sentences, ideally under 180 characters). Paseo inserts them inline into teammates' team rosters (truncated at 180 characters) and builds slash command descriptions from `goal` (truncated at 72 characters).
- Put repository paths, stack rules, build/test commands, and repo-specific constraints in project `--instructions`, not in the global Engineer definition.

### 4. Apply changes with `--json`

Always pass `--json` so you can verify exact persisted fields.

Create a global Engineer (`--name` is required; `--slug` is derived from `--name` if omitted):

```bash
paseo-engineers create \
  --name "Frontend Dev" \
  --slug frontend-dev \
  --guilds "UX,Frontend" \
  --profile <profile-id> \
  --goal "Build accessible, fast UI components and screens." \
  --job-description "Own frontend architecture, component implementation, styling, and client state." \
  --success-criteria "Components render cleanly on desktop and mobile and pass typecheck." \
  --when-to-call "When implementing UI features, fixing layout bugs, or reviewing UX flows." \
  --what-not-to-do "Do not modify backend database schemas without coordinating first." \
  --json
```

For custom provider configuration instead of `--profile`:

```bash
paseo-engineers create \
  --name "Frontend Dev" \
  --provider <provider> \
  --model <model> \
  --mode <mode-id> \
  --thinking <thinking-id> \
  --set-option fast_mode=true \
  --json
```

Edit, duplicate, or delete a global Engineer:

```bash
paseo-engineers edit frontend-dev --add-guild "Design" --thinking high --json
paseo-engineers edit frontend-dev --clear-profile --provider <provider> --model <model> --json
paseo-engineers edit frontend-dev --no-global-memory --no-global-skills --json
paseo-engineers duplicate frontend-dev --name "Mobile Dev" --add-guild "Mobile" --json
paseo-engineers delete frontend-dev --json
```

For multi-line text on any role section or project instructions, pass `--<field>-file <path>` (or `-` for stdin).

Manage project assignments (`project assign` creates `.paseo/engineers.json` if missing and preserves existing instructions and switches you do not explicitly override):

```bash
paseo-engineers project assign frontend-dev \
  --instructions "Use the repo component library and run npm run typecheck before finishing." \
  --default \
  --json

paseo-engineers project assign frontend-dev \
  --mute-global-memory \
  --no-project-skills \
  --json

paseo-engineers project set-instructions frontend-dev --instructions-file ./docs/frontend-rules.md --json
paseo-engineers project set-default frontend-dev --json
paseo-engineers project set-default --none --json
paseo-engineers project unassign frontend-dev --json
```

### 5. Verify the result

Inspect the saved state after modifying anything:

```bash
paseo-engineers show <slug> --json
paseo-engineers project list --json
```

Confirm the slug, guilds, `modelConfigMode`, model/profile fields, memory/skills toggles, default Engineer, and `projectPath` match the request.

## Rules

- Ask for explicit user confirmation before running `paseo-engineers delete <slug>` or `paseo-engineers project unassign <slug>` when project instructions would be lost; CLI deletions are immediate with no built-in undo.
- Never invent provider, model, mode, thinking, or profile IDs; invalid IDs break Engineer launches.
- Never put API keys, tokens, passwords, or other secrets into Engineer files or `.paseo/engineers.json`; project files are commonly committed to git.
- Do not pass both `--profile` and `--provider` when you intend profile mode; passing `--provider` forces `modelConfigMode: "custom"` while still storing `agentProfileId`.
- Do not modify files outside the verified `projectPath` or configured `engineersDir`.

## Gotchas

- `edit --new-slug <new>` only renames `<engineersDir>/<old>.md` to `<new>.md`. It does not update `<project>/.paseo/engineers.json`, global knowledge folders (`~/.paseo/paseo-engineers/memory/<old>/`, `~/.paseo/paseo-engineers/skills/<old>/`), or project knowledge folders (`<project>/.paseo/engineers/<old>/`). After a rename, update any affected project assignments and tell the user about existing knowledge folders under the old slug.
- `delete <slug>` only deletes `<slug>.md`. Projects still referencing `<slug>` report `exists: false` (`missing`) in `project list`, and existing memory/skills folders remain on disk.
- Certain slugs are reserved Paseo slash commands (such as `plan`, `review`, `team`, `status`, `memory`, `dream`, `learn`). The CLI accepts them and `@<slug>` still works, but Paseo will not register `/<slug>` as a slash command. Pick a non-reserved slug when a direct `/<slug>` shortcut matters.
- Memory and skills are enabled by default (`globalMemoryEnabled`, `globalSkillsEnabled`, `projectMemoryEnabled`, `projectSkillsEnabled` default to `true`; `muteGlobalMemory` defaults to `false`). Unset boolean keys are omitted from `--json` output rather than printed as defaults.
- `--provider-options '<json>'` replaces all existing `providerOptions`; use `--set-option key=value` to merge a single key and `--unset-option key` to remove one. Values must be flat (`string`, finite `number`, `boolean`, or `null`).
- Standard input (`-`) can only be used for one `--*-file` flag per command, and `--<field>` cannot be combined with `--<field>-file`. Pass `--<field> ""` to clear a section (empty sections are omitted from disk).
- `project set-instructions` and `project set-default <slug>` fail if the Engineer is not already assigned to the project; run `project assign` first.
- The CLI refuses symlinked Engineer `.md` files, symlinked `.paseo` directories, and symlinked `.paseo/engineers.json` files. If `.paseo/engineers.json` is malformed JSON, all `project` subcommands fail without modifying the file; fix the JSON first.
- `list` skips malformed or unreadable `.md` files and writes a warning to `stderr` instead of failing; check `stderr` if an expected Engineer is missing.

## Done when

- `show <slug> --json` and/or `project list --json` exit 0 and show the exact requested configuration.
- Any follow-up impact from a rename or deletion (project assignments, orphaned knowledge directories) is resolved or clearly reported to the user.

## Files

- `references/cli-reference.md`: Read when you need the complete option list and aliases for a subcommand, `--set-option` scalar parsing rules, JSON output shapes, on-disk Markdown/JSON file formats, or the full list of reserved slash command names.
