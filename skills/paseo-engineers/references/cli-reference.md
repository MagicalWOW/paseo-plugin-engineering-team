# Paseo Engineers CLI reference

## Contents

- [Environment variables and storage layout](#environment-variables-and-storage-layout)
- [Command and option reference](#command-and-option-reference)
- [Flag aliases and option parsing](#flag-aliases-and-option-parsing)
- [JSON output shapes](#json-output-shapes)
- [On-disk file formats](#on-disk-file-formats)
- [Reserved slash command names](#reserved-slash-command-names)
- [Exit codes and error handling](#exit-codes-and-error-handling)

## Environment variables and storage layout

| Path or variable | Purpose |
| --- | --- |
| `PASEO_ENGINEERS_DIR` | Overrides the global Engineer Markdown directory directly. |
| `PASEO_HOME` | Overrides Paseo home (default `~/.paseo`), resolving engineers to `<PASEO_HOME>/paseo-engineers/engineers`. |
| `~/.paseo/paseo-engineers/engineers/<slug>.md` | Global Engineer definition (YAML frontmatter + Markdown sections). |
| `~/.paseo/paseo-engineers/memory/<slug>/` | Global Engineer memory, decisions, topics, and archive (not managed by CLI). |
| `~/.paseo/paseo-engineers/skills/<slug>/` | Global Engineer skills (not managed by CLI). |
| `~/.paseo/paseo-engineers/skills/_shared/` | Team global shared skills (not managed by CLI). |
| `<project>/.paseo/engineers.json` | Per-project team assignments (format version 1). |
| `<project>/.paseo/engineers/<slug>/` | Per-project Engineer memory, decisions, and skills (not managed by CLI). |

Valid slugs match `/^[a-z0-9][a-z0-9_-]*$/` (lowercase letters, digits, hyphens, and underscores, starting with a letter or digit).

## Command and option reference

Every command supports `--json` and `-h` / `--help`.

### Global Engineer commands

| Command | Options |
| --- | --- |
| `list` | `--guild <guild>` (matches by slug, case-insensitive) |
| `show <slug>` | `--json` |
| `create` | `--name <name>` (required), `--slug <slug>`, `--guilds <csv>` (repeatable), role section flags, model/profile flags, `--global-memory` / `--no-global-memory`, `--global-skills` / `--no-global-skills` |
| `edit <slug>` | `--new-slug <slug>`, `--name <name>`, `--guilds <csv>` (`""` clears all), `--add-guild <guild>` (repeatable), `--remove-guild <guild>` (repeatable), role section flags, model/profile flags, `--clear-profile`, `--unset-option <key>` (repeatable), `--global-memory` / `--no-global-memory`, `--global-skills` / `--no-global-skills` |
| `duplicate <source-slug>` | Same mutation flags as `edit`, plus `--slug <slug>` instead of `--new-slug`. Omit both `--name` and `--slug` to auto-generate `<Name> Copy` and a unique `<slug>-copy` (or `-copy-2`, ...). |
| `delete <slug>` | `--json` |
| `guilds` | `--json` |

Role section flags (all optional, inline or file, mutually exclusive per field):

- `--goal <text>` / `--goal-file <path>`
- `--job-description <text>` / `--job-description-file <path>`
- `--success-criteria <text>` / `--success-criteria-file <path>`
- `--when-to-call <text>` / `--when-to-call-file <path>`
- `--what-not-to-do <text>` / `--what-not-to-do-file <path>`

Model and profile flags:

- `--profile <id>`: sets `agentProfileId` and switches `modelConfigMode` to `"profile"` (unless `--provider` is also passed; empty string on `edit` switches to `"custom"`).
- `--clear-profile` (`edit` and `duplicate` only): clears `agentProfileId` and switches `modelConfigMode` to `"custom"`.
- `--provider <provider>`: sets `provider` and switches `modelConfigMode` to `"custom"`.
- `--model <model>`, `--mode <id>`, `--thinking <id>`: set custom model fields.
- `--provider-options <json>`: replaces the full `providerOptions` object (flat values only: string, finite number, boolean, or `null`).
- `--set-option <key=value>` (repeatable): sets one key in `providerOptions`.
- `--unset-option <key>` (repeatable, `edit` and `duplicate` only): deletes one key from `providerOptions`.

### Project team commands

All `project` subcommands accept `--project <path>` (defaults to nearest `.git` root or `cwd`).

| Command | Options |
| --- | --- |
| `project list` | `--project <path>` |
| `project assign <slug>` | `--project <path>`, `--instructions <text>` / `--instructions-file <path>`, `--default` / `--no-default`, `--project-memory` / `--no-project-memory`, `--mute-global-memory` / `--no-mute-global-memory`, `--project-skills` / `--no-project-skills`, `--allow-missing` |
| `project unassign <slug>` | `--project <path>` |
| `project set-instructions <slug>` | `--project <path>`, `--instructions <text>` or `--instructions-file <path>` (one required) |
| `project set-default (<slug> \| --none)` | `--project <path>`, `--none` |

## Flag aliases and option parsing

Accepted flag aliases on `create`, `edit`, and `duplicate`:

- `--guild` -> `--guilds`
- `--mode-id` -> `--mode`
- `--thinking-option-id` -> `--thinking`
- `--agent-profile-id` -> `--profile`

Guild parsing:

- `--guilds`, `--add-guild`, and `--remove-guild` split on commas and trim whitespace.
- Guilds deduplicate by `slugify(label)` while preserving first-seen display casing.

`--set-option key=value` scalar parsing:

- `true` / `false` -> boolean
- `null` / `~` -> `null`
- finite numeric literals (for example `2`, `0.5`, `-1`) -> number
- double-quoted JSON strings (`"123"`, `"true"`) or single-quoted strings (`'true'`) -> literal string
- anything else -> literal string (including values containing `#`)

`--*-file <path>` parsing:

- Pass `-` to read from standard input (at most one file flag per command may use `-`).
- CRLF line endings are normalized to LF and trailing whitespace at the end of the file is trimmed.

## JSON output shapes

Global Engineer object (`show`, `create`, `edit`, `duplicate`; array for `list`):

```json
{
  "slug": "frontend-dev",
  "name": "Frontend Dev",
  "guilds": ["UX", "Frontend"],
  "goal": "Build accessible, fast UI components and screens.",
  "jobDescription": "...",
  "successCriteria": "...",
  "whenToCall": "...",
  "whatNotToDo": "...",
  "modelConfigMode": "profile",
  "agentProfileId": "fast-default",
  "provider": "",
  "model": "",
  "modeId": "",
  "thinkingOptionId": "",
  "providerOptions": {},
  "globalMemoryEnabled": true,
  "globalSkillsEnabled": true
}
```

`globalMemoryEnabled` and `globalSkillsEnabled` are omitted when left at their unset default (both effective `true`).

`guilds --json` array items:

```json
{ "name": "Frontend", "slug": "frontend", "engineerSlugs": ["frontend-dev"], "count": 1 }
```

`project list --json`:

```json
{
  "projectPath": "/path/to/repo",
  "teamFile": "/path/to/repo/.paseo/engineers.json",
  "engineers": [
    {
      "slug": "frontend-dev",
      "exists": true,
      "name": "Frontend Dev",
      "guilds": ["UX", "Frontend"],
      "default": true,
      "instructions": "Run npm run typecheck before finishing."
    }
  ]
}
```

`projectMemoryEnabled`, `muteGlobalMemory`, and `projectSkillsEnabled` appear on assignment objects only when explicitly set.

Other JSON responses:

- `delete`: `{ "deleted": true, "slug": "<slug>" }`
- `project assign`: `{ "projectPath", "teamFile", "slug", "assigned": true, "default", "exists", "instructions", ...optional toggles }`
- `project unassign`: `{ "projectPath", "teamFile", "slug", "unassigned": true }`
- `project set-instructions`: `{ "projectPath", "teamFile", "slug", "default", "instructions" }`
- `project set-default`: `{ "projectPath", "teamFile", "defaultSlug": "<slug>" | null }`

## On-disk file formats

Global Engineer Markdown (`<slug>.md`):

```markdown
---
slug: frontend-dev
name: Frontend Dev
guilds:
  - UX
  - Frontend
modelConfigMode: custom
agentProfileId: ""
provider: codex
model: gpt-5.4
modeId: full-access
thinkingOptionId: high
providerOptions:
  fast_mode: true
---

## Goal

Build accessible, fast UI components and screens.

## Job Description

Own frontend architecture, component implementation, styling, and client state.

## Success Criteria

Components render cleanly on desktop and mobile and pass typecheck.

## When to Call

When implementing UI features, fixing layout bugs, or reviewing UX flows.

## What Not to Do

Do not modify backend database schemas without coordinating first.
```

Project team JSON (`<project>/.paseo/engineers.json`):

```json
{
  "version": 1,
  "engineers": {
    "frontend-dev": {
      "instructions": "Use the repo component library.",
      "default": true,
      "projectMemoryEnabled": true,
      "muteGlobalMemory": false,
      "projectSkillsEnabled": true
    }
  }
}
```

## Reserved slash command names

Paseo Engineers does not register `/<slug>` shortcut slash commands for these reserved names (the Engineer or guild still works via `@<slug>`, `/engineer <slug>`, and `/guild <guild>`):

`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `engineer`, `engineers`, `exit`, `fork`, `guild`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `usage`.

## Exit codes and error handling

- Exit code `0`: command succeeded (including `--help`).
- Exit code `1`: invalid option, invalid slug, missing target, duplicate target, conflicting flags, symlink refusal, or malformed `.paseo/engineers.json`. The reason is printed to `stderr` prefixed with `Error:`.
- `list` exits `0` even if an individual `.md` file is malformed; it skips that file and prints a warning to `stderr`.
