---
name: paseo-engineers
description: Configure and manage global Engineers, guilds, model/profile settings, memory/skills switches, and per-project team assignments with the paseo-engineers CLI. Use whenever creating, listing, inspecting, editing, duplicating, renaming, or deleting global Engineers, managing guilds, assigning or unassigning Engineers to a project, setting a project's default workspace Engineer, or updating project-specific Engineer instructions. Do not use for Paseo plugin development, editing plugin source code, or messaging active Engineers during a session (use the plugin's engineers_* tools for live collaboration).
---

Use the `paseo-engineers` CLI (`paseo-engineers` when linked on `PATH`, or `scripts/paseo-engineers.mjs` from the `paseo-plugin-engineering-team` repository) to manage global Engineers, guilds, and per-project team assignments. Every command accepts `--json` for structured output and `--help` for full option usage.

## Storage locations

- Global Engineer definitions: `~/.paseo/paseo-engineers/engineers/<slug>.md` (Markdown with YAML frontmatter). Set `PASEO_ENGINEERS_DIR` to override that directory directly, or set `PASEO_HOME` to resolve `<PASEO_HOME>/paseo-engineers/engineers`.
- Project team assignments: `<project>/.paseo/engineers.json` (version 1 JSON mapping Engineer slugs to project-specific instructions and settings).

Project commands default `--project` to the current git repository root, or the current working directory outside a git repository. Pass `--project <path>` to target another directory.

## Inspecting current configuration

Check existing definitions before creating, renaming, or deleting anything so you match existing slugs, guild spellings, and project instructions:

```bash
paseo-engineers list --json
paseo-engineers list --guild FrontendDev --json
paseo-engineers show frontenddev --json
paseo-engineers guilds --json
paseo-engineers project list --json
paseo-engineers project list --project /path/to/repo --json
```

## Choosing a provider, model, or profile

Do not guess provider, model, mode, thinking, or profile IDs, because invalid IDs cause Engineer launches to fail. Inspect the target daemon first:

```bash
paseo daemon status --json
paseo provider ls --json
paseo provider models codex --json
```

When Paseo MCP tools are available in the session, call `list_profiles` to inspect configured profiles (and read their notes), `list_providers` and `list_models` for model catalogs, and `inspect_provider` for valid provider options (such as `fast_mode`).

- Pass `--profile <id>` (without `--provider`) to bind an Engineer to a Paseo profile (`modelConfigMode: profile`).
- Pass `--provider <provider>` (plus optional `--model`, `--mode`, `--thinking`, `--provider-options <json>`, or repeatable `--set-option key=value`) for custom model configuration (`modelConfigMode: custom`). `--set-option` parses `true`, `false`, `null`, finite numbers, and strings.
- Pass `--clear-profile` on `edit` or `duplicate` to clear the profile ID and switch back to `custom` mode.

## Managing global Engineers

Create a global Engineer (`--name` is required; `--slug` is derived from `--name` if omitted):

```bash
paseo-engineers create \
  --name "FrontendDev" \
  --slug frontenddev \
  --guilds "UX,FrontendDev" \
  --provider codex \
  --model gpt-5.4 \
  --mode full-access \
  --thinking high \
  --set-option fast_mode=true \
  --goal "Build clean, accessible, fast UI components and pages." \
  --job-description "Own frontend architecture, component implementation, styling, and client state." \
  --success-criteria "Components render cleanly across desktop and mobile, pass typecheck, and meet accessibility contrast standards." \
  --when-to-call "Call when implementing UI features, fixing layout bugs, or reviewing UX flows." \
  --what-not-to-do "Do not change backend database schemas without coordinating first." \
  --json
```

For multi-line sections, pass a file path or `-` (stdin) with `--goal-file`, `--job-description-file`, `--success-criteria-file`, `--when-to-call-file`, or `--what-not-to-do-file`. Standard input (`-`) can only be used for one `*-file` flag per command.

Global memory and global skills are enabled by default. Use `--global-memory` / `--no-global-memory` and `--global-skills` / `--no-global-skills` on `create`, `edit`, or `duplicate` to control them explicitly.

Edit an existing Engineer:

```bash
paseo-engineers edit frontenddev --add-guild "Design" --thinking xhigh --json
paseo-engineers edit frontenddev --remove-guild "UX" --json
paseo-engineers edit frontenddev --guilds "FrontendDev,Design" --json
paseo-engineers edit frontenddev --guilds "" --json
paseo-engineers edit frontenddev --new-slug ui-dev --json
paseo-engineers edit frontenddev --provider-options '{"fast_mode":true}' --json
paseo-engineers edit frontenddev --unset-option fast_mode --json
paseo-engineers edit frontenddev --profile fast-codex --json
paseo-engineers edit frontenddev --clear-profile --provider codex --model gpt-5.4 --json
paseo-engineers edit frontenddev --no-global-memory --no-global-skills --json
```

Duplicate an existing global Engineer (copies all fields and applies any override flags; omit both `--name` and `--slug` to auto-generate `<Name> Copy` and a unique `<slug>-copy` slug):

```bash
paseo-engineers duplicate frontenddev --name "MobileDev" --add-guild "Mobile" --json
```

Delete a global Engineer:

```bash
paseo-engineers delete frontenddev --json
```

## Managing project team assignments

Assign a global Engineer to a project. This verifies the global Engineer exists unless `--allow-missing` is passed, and creates `.paseo/engineers.json` if needed. Running `project assign` on an already-assigned Engineer keeps existing instructions and flags that you do not explicitly override, so you can also use it to change project memory, skills, or default settings:

```bash
paseo-engineers project assign frontenddev \
  --instructions "Use React Native primitives and Paseo theme colors." \
  --default \
  --json
```

Project assignment flags on `project assign`:

- `--instructions <text>` or `--instructions-file <path>` (`-` for stdin)
- `--default` / `--no-default`: pre-select or clear this Engineer as the default in the New workspace dialog (setting `--default` clears default on any other assigned Engineer)
- `--project-memory` / `--no-project-memory`: enable or disable project-scoped memory and decisions (default: on)
- `--mute-global-memory` / `--no-mute-global-memory`: mute or unmute global memory in this project (default: unmuted)
- `--project-skills` / `--no-project-skills`: enable or disable project-scoped skills (default: on)
- `--allow-missing`: allow assigning a slug that does not exist globally

Example updating project memory and skills switches without changing instructions:

```bash
paseo-engineers project assign frontenddev \
  --mute-global-memory \
  --no-project-skills \
  --json
```

Set or clear the default Engineer for new workspaces in a project (only one Engineer per project can be default):

```bash
paseo-engineers project set-default frontenddev --json
paseo-engineers project set-default --none --json
```

Update instructions for an already-assigned Engineer while keeping existing default, memory, and skills settings (`--instructions`, `--instructions-file <path>`, or `-` for stdin):

```bash
paseo-engineers project set-instructions frontenddev \
  --instructions-file ./docs/frontend-guidelines.md \
  --json

cat <<'EOF' | paseo-engineers project set-instructions frontenddev --instructions-file - --json
Follow the repository's existing component conventions.
Run the typecheck before reporting completion.
EOF
```

Remove an Engineer from a project:

```bash
paseo-engineers project unassign frontenddev --json
```

## Safe editing rules

- Run `paseo-engineers list --json` and `paseo-engineers project list --json` before modifying definitions so you see existing slugs, guild spellings, and project instructions.
- Ask for confirmation before deleting a global Engineer (`paseo-engineers delete`) or unassigning an Engineer whose project instructions would be discarded.
- `edit --new-slug` only renames the global `.md` file. Check whether the old slug is referenced in any project's `.paseo/engineers.json` (or has per-Engineer memory and skills directories) and update those references if needed.
- The CLI refuses to read or write symlinked Engineer Markdown files, symlinked `.paseo` directories, or symlinked `.paseo/engineers.json` files.
- Never put API keys, tokens, passwords, or other secrets into Engineer files or `.paseo/engineers.json`.
