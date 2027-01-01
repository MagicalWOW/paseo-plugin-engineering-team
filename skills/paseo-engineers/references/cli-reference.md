# Paseo Engineers CLI reference

## Contents

- [Environment variables and storage layout](#environment-variables-and-storage-layout)
- [Command and option reference](#command-and-option-reference)
- [Flag aliases and option parsing](#flag-aliases-and-option-parsing)
- [JSON output shapes](#json-output-shapes)
- [On-disk file formats (reference only)](#on-disk-file-formats-reference-only)
- [Slash command eligibility and reserved names](#slash-command-eligibility-and-reserved-names)
- [Warnings, exit codes, and error handling](#warnings-exit-codes-and-error-handling)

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

Every command supports `--json` and `-h` / `--help`. You can also run `paseo-engineers help [command]` or `paseo-engineers project help [subcommand]`.

### Global Engineer commands

| Command | Options |
| --- | --- |
| `list` | `--guild <guild>` (non-empty; matches by slug, case-insensitive) |
| `show <slug>` | `--json` |
| `create` | `--name <name>` (required, non-empty), `--slug <slug>`, `--guilds <csv>` (repeatable), role section flags, model/profile flags (excluding `--clear-profile` and `--unset-option`), `--global-memory` / `--no-global-memory`, `--global-skills` / `--no-global-skills` |
| `edit <slug>` | Requires at least one mutation flag. `--new-slug <slug>` (non-empty), `--name <name>` (non-empty), `--guilds <csv>` (`""` clears all), `--add-guild <guild>` (repeatable, non-empty), `--remove-guild <guild>` (repeatable, non-empty), role section flags, model/profile flags, `--clear-profile`, `--unset-option <key>` (repeatable, non-empty), `--global-memory` / `--no-global-memory`, `--global-skills` / `--no-global-skills` |
| `duplicate <source-slug>` | Same mutation flags as `edit`, with `--slug <slug>` instead of `--new-slug` (`--name` and `--slug` cannot be empty if passed). See naming rules below. |
| `delete <slug>` | `--json` |
| `guilds` | `--json` |

`duplicate` naming and slug rules:

- Omit both `--name` and `--slug`: strips any trailing ` Copy` / ` Copy <n>` and `-copy` / `-copy-<n>` from the source, then picks `<Base Name> Copy` and a unique `<base-slug>-copy` (or `-copy-2` / `Copy 2`, ...).
- Pass only `--name`: derives `--slug` from `--name` via `slugify`.
- Pass only `--slug`: defaults name to `<Base Name> Copy`.
- Colliding target slugs fail with an error.

Role section flags (all optional, inline or file, mutually exclusive per field; pass `""` inline to clear):

- `--goal <text>` / `--goal-file <path>`
- `--job-description <text>` / `--job-description-file <path>`
- `--success-criteria <text>` / `--success-criteria-file <path>`
- `--when-to-call <text>` / `--when-to-call-file <path>`
- `--what-not-to-do <text>` / `--what-not-to-do-file <path>`

Model and profile flags:

- `--profile <id>`: non-empty Paseo Agent Profile ID; sets `modelConfigMode` to `"profile"` and clears `provider`, `model`, `modeId`, `thinkingOptionId`, and `providerOptions`. Cannot be combined with `--clear-profile` or any custom model flag.
- `--clear-profile` (`edit` and `duplicate` only): clears `agentProfileId` and switches `modelConfigMode` to `"custom"`.
- `--provider <provider>`: non-empty provider ID; sets `modelConfigMode` to `"custom"` and clears `agentProfileId`.
- `--model <model>`, `--mode <id>`, `--thinking <id>`: set custom model fields (`""` clears on `edit` / `duplicate`). Custom mode only.
- `--provider-options <json>`: replaces the full `providerOptions` object (flat values only: `string`, finite `number`, `boolean`, or `null`; keys `__proto__`, `constructor`, `prototype` forbidden). Custom mode only.
- `--set-option <key=value>` (repeatable): sets one key in `providerOptions`. Custom mode only.
- `--unset-option <key>` (repeatable, `edit` and `duplicate` only): removes one key from `providerOptions`. Cannot target the same key as `--set-option` in the same command. Custom mode only.

Custom-mode guard on `edit` and `duplicate`: passing `--model`, `--mode`, `--thinking`, `--provider-options`, `--set-option`, or `--unset-option` on a profile-mode Engineer fails unless you also pass `--clear-profile` or `--provider <provider>`.

### Project team commands

All `project` subcommands accept `--project <path>` (must be a non-empty existing directory; defaults to the nearest enclosing `.git` root or `cwd`).

| Command | Options |
| --- | --- |
| `project list` | `--project <path>` |
| `project assign <slug>` | `--project <path>`, `--instructions <text>` / `--instructions-file <path>`, `--default` / `--no-default`, `--project-memory` / `--no-project-memory`, `--mute-global-memory` / `--no-mute-global-memory`, `--project-skills` / `--no-project-skills`, `--allow-missing` |
| `project unassign <slug>` | `--project <path>` |
| `project set-instructions <slug>` | `--project <path>`, `--instructions <text>` (`""` clears) or `--instructions-file <path>` (one required; Engineer must already be assigned) |
| `project set-default (<slug> \| --none)` | `--project <path>`, `--none` (mutually exclusive with `<slug>`; `<slug>` must already be assigned; `--none` does not create `.paseo/engineers.json` when absent) |

## Flag aliases and option parsing

Accepted flag aliases on `create`, `edit`, and `duplicate`:

- `--guild` -> `--guilds`
- `--mode-id` -> `--mode`
- `--thinking-option-id` -> `--thinking`
- `--agent-profile-id` -> `--profile`

Guild parsing:

- `--guilds`, `--add-guild`, and `--remove-guild` split on commas and trim whitespace.
- Guilds deduplicate by `slugify(label)` while preserving first-seen display casing.
- `--guilds ""` clears all guilds; empty `--add-guild` or `--remove-guild` values fail; passing the same guild (by slug) to both `--add-guild` and `--remove-guild` fails.

`--set-option key=value` scalar parsing:

- `true` / `false` -> boolean
- `null` / `~` -> `null`
- finite numeric literals (for example `2`, `0.5`, `-1`) -> number
- double-quoted JSON strings (`"123"`, `"true"`) or single-quoted strings (`'true'`) -> literal string
- anything else -> literal string (including values containing `#`)

Text and `--*-file <path>` parsing:

- Both inline text flags and `--*-file` inputs strip any leading UTF-8 BOM, normalize CRLF/CR line endings to LF, and trim trailing whitespace. Role sections on Engineers also trim leading whitespace when saved.
- Pass `-` to read from standard input (at most one file flag per command may use `-`).
- Passing both `--<field>` and `--<field>-file`, or an empty `--<field>-file ""`, fails.

## JSON output shapes

Global Engineer object (`show`, `create`, `edit`, `duplicate`; array for `list`):

```json
{
  "slug": "frontend-dev",
  "name": "Frontend Dev",
  "guilds": ["UX", "Frontend"],
  "goal": "Build accessible, fast UI components.",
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

`globalMemoryEnabled` and `globalSkillsEnabled` are omitted when unset (both default to effective `true`).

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

`projectMemoryEnabled`, `muteGlobalMemory`, and `projectSkillsEnabled` appear on assignment objects only when explicitly set. Missing global Engineers appear with `"exists": false`, `"name": null`, and `"guilds": []`.

Other JSON responses:

- `delete`: `{ "deleted": true, "slug": "<slug>" }`
- `project assign`: `{ "projectPath", "teamFile", "slug", "assigned": true, "default", "exists", "instructions", ...optional toggles }`
- `project unassign`: `{ "projectPath", "teamFile", "slug", "unassigned": true }`
- `project set-instructions`: `{ "projectPath", "teamFile", "slug", "default", "instructions" }`
- `project set-default`: `{ "projectPath", "teamFile", "defaultSlug": "<slug>" | null }`

## On-disk file formats (reference only)

> Reference only for inspection and repairing malformed files. Do not hand-edit these files during normal configuration; always use the `paseo-engineers` CLI.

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

Build accessible, fast UI components.

## Job Description

Own frontend architecture, component implementation, styling, and client state.

## Success Criteria

Components render cleanly on desktop and mobile and pass typecheck.

## When to Call

When implementing UI features, fixing layout bugs, or reviewing UX flows.

## What Not to Do

Do not modify backend schemas without coordinating first.
```

Serialization notes: `globalMemoryEnabled` and `globalSkillsEnabled` are written in frontmatter only when explicitly set. `## Goal`, `## Job Description`, `## When to Call`, and `## What Not to Do` are always written on disk (heading only when empty). Only `## Success Criteria` is omitted from disk when empty. Arbitrary `##` subheadings inside field bodies are preserved verbatim; un-fenced lines matching one of the five reserved `##` section headings are backslash-escaped on disk (for example `\## Goal`) and unescaped on parse. All empty sections are omitted from the injected session prompt.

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

Keys under `engineers` are sorted lexicographically, at most one entry carries `"default": true`, and optional toggle keys are omitted when unset.

## Slash command eligibility and reserved names

Paseo derives direct `/<command>` shortcuts from Engineer and guild slugs as follows:

- Lowercases the slug and replaces `_` with `-`.
- Requires `/^[a-z][a-z0-9-]*$/` (slugs starting with a digit get no direct `/<slug>` shortcut).
- Skips reserved command names listed below.
- Registers Engineer slugs before guild slugs (if a guild maps to the same command name as an Engineer, the Engineer claims `/<command>`).
- Engineer slash command descriptions use `${name} - ${goal}` truncated to 72 characters (or `Start or message ${name}` if `goal` is empty). Teammate team rosters truncate inline `goal` and `whenToCall` at 180 characters each.
- Every valid Engineer and guild remains reachable via `@<slug>`, `/engineer <slug>`, and `/guild <guild>` regardless of direct shortcut eligibility.

Reserved slash command names (31):

`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `engineer`, `engineers`, `exit`, `fork`, `guild`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `usage`.

## Warnings, exit codes, and error handling

- Exit code `0`: command succeeded (including `--help` and `help`).
- Exit code `1`: validation or I/O error, printed to `stderr` prefixed with `Error:`. This includes unknown flags, missing/empty required or identifier flags, no-op `edit`, conflicting boolean/guild/option/model-mode flags, custom model flags on a profile-mode Engineer without switching modes, missing targets, duplicate slugs, missing `--project` directory, symlink refusal, or malformed `.paseo/engineers.json`.

Non-fatal `Warning:` messages are written to `stderr` (never to `--json` `stdout`):

- **Unlaunchable Engineer**: created, duplicated, or switched to have no `agentProfileId` (profile mode) or no `provider` (custom mode).
- **Provider changed with existing model**: `--provider` changed on a custom-mode Engineer without passing `--model <id>` or `--model ""`.
- **Slash command restriction**: created, duplicated, or renamed slug starts with a digit or matches a reserved slash command name.
- **Rename leftovers**: `edit --new-slug` reminds that `.paseo/engineers.json` and `.paseo/engineers/<old>/` are not updated, and lists any existing global `memory/<old>/` or `skills/<old>/` directories left behind.
- **Delete / unassign leftovers**: `delete` lists existing global `memory/<slug>/` or `skills/<slug>/` directories left behind; `project unassign` lists an existing `<project>/.paseo/engineers/<slug>/` directory left behind.
- **Worktree auto-resolution**: a `project` subcommand run without `--project` inside a linked git worktree warns and prints the main repository root (when detectable).
- **Malformed global `.md` files**: `list`, `guilds`, and `project list` skip unreadable or malformed `.md` files with a `Warning:` on `stderr` and still exit `0`.
