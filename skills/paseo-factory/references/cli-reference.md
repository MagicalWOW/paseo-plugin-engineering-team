# Paseo Factory CLI reference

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
| `PASEO_FACTORY_DIR` | Overrides the global Worker Markdown directory directly. |
| `PASEO_HOME` | Overrides Paseo home (default `~/.paseo`), resolving workers to `<PASEO_HOME>/factory/workers`. |
| `~/.paseo/factory/workers/<slug>.md` | Global Worker definition (YAML frontmatter + Markdown sections). |
| `~/.paseo/factory/memory/<slug>/` | Global Worker memory, decisions, topics, and archive (not managed by CLI). |
| `~/.paseo/factory/skills/<slug>/` | Global Worker skills (not managed by CLI). |
| `<project>/.paseo-factory/config.json` | Per-project workforce assignments (format version 1). |
| `<project>/.paseo-factory/workers/<slug>/` | Per-project Worker memory, decisions, and skills (not managed by CLI). |

Valid slugs match `/^[a-z0-9][a-z0-9_-]*$/` (lowercase letters, digits, hyphens, and underscores, starting with a letter or digit).

## Command and option reference

Invoke as `factory <command>` (or `npx @presswow/factory <command>` / `node scripts/factory.mjs <command>`). Every command supports `--json` and `-h` / `--help`. You can also run `factory help [command]` or `factory project help [subcommand]`.

### Global Worker commands

| Command | Options |
| --- | --- |
| `list` | `--team <team>` (non-empty; matches by slug, case-insensitive) |
| `show <slug>` | `--json` |
| `create` | `--name <name>` (required, non-empty), `--slug <slug>`, `--teams <csv>` (repeatable), role section flags, model/profile flags (excluding `--clear-profile` and `--unset-option`), `--global-memory` / `--no-global-memory`, `--global-skills` / `--no-global-skills` |
| `edit <slug>` | Requires at least one mutation flag. `--new-slug <slug>` (non-empty), `--name <name>` (non-empty), `--teams <csv>` (`""` clears all), `--add-team <team>` (repeatable, non-empty), `--remove-team <team>` (repeatable, non-empty), role section flags, model/profile flags, `--clear-profile`, `--unset-option <key>` (repeatable, non-empty), `--global-memory` / `--no-global-memory`, `--global-skills` / `--no-global-skills` |
| `duplicate <source-slug>` | Same mutation flags as `edit`, with `--slug <slug>` instead of `--new-slug` (`--name` and `--slug` cannot be empty if passed). See naming rules below. |
| `delete <slug>` | `--json` |
| `teams` | `--json` |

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

Custom-mode guard on `edit` and `duplicate`: passing `--model`, `--mode`, `--thinking`, `--provider-options`, `--set-option`, or `--unset-option` on a profile-mode Worker fails unless you also pass `--clear-profile` or `--provider <provider>`.

### Project workforce commands

All `project` subcommands accept `--project <path>` (must be a non-empty existing directory; defaults to the nearest enclosing `.git` root or `cwd`).

| Command | Options |
| --- | --- |
| `project list` | `--project <path>` |
| `project assign <slug>` | `--project <path>`, `--default` / `--no-default`, `--project-memory` / `--no-project-memory`, `--mute-global-memory` / `--no-mute-global-memory`, `--project-skills` / `--no-project-skills`, `--allow-missing` |
| `project unassign <slug>` | `--project <path>` |
| `project set-default (<slug> \| --none)` | `--project <path>`, `--none` (mutually exclusive with `<slug>`; `<slug>` must already be assigned; `--none` does not create `.paseo-factory/config.json` when absent) |

## Flag aliases and option parsing

Accepted flag aliases on `create`, `edit`, and `duplicate`:

- `--team` -> `--teams`
- `--mode-id` -> `--mode`
- `--thinking-option-id` -> `--thinking`
- `--agent-profile-id` -> `--profile`

Team parsing:

- `--teams`, `--add-team`, and `--remove-team` split on commas and trim whitespace.
- Teams deduplicate by `slugify(label)` while preserving first-seen display casing.
- `--teams ""` clears all teams; empty `--add-team` or `--remove-team` values fail; passing the same team (by slug) to both `--add-team` and `--remove-team` fails.

`--set-option key=value` scalar parsing:

- `true` / `false` -> boolean
- `null` / `~` -> `null`
- finite numeric literals (for example `2`, `0.5`, `-1`) -> number
- double-quoted JSON strings (`"123"`, `"true"`) or single-quoted strings (`'true'`) -> literal string
- anything else -> literal string (including values containing `#`)

Text and `--*-file <path>` parsing:

- Both inline role section flags and `--*-file` inputs strip any leading UTF-8 BOM, normalize CRLF/CR line endings to LF, and trim leading and trailing whitespace when saved.
- Pass `-` to read from standard input (at most one file flag per command may use `-`).
- Passing both `--<field>` and `--<field>-file`, or an empty `--<field>-file ""`, fails.

## JSON output shapes

Global Worker object (`show`, `create`, `edit`, `duplicate`; array for `list`):

```json
{
  "slug": "frontend-dev",
  "name": "Frontend Dev",
  "teams": ["UX", "Frontend"],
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

`teams --json` array items:

```json
{ "name": "Frontend", "slug": "frontend", "workerSlugs": ["frontend-dev"], "count": 1 }
```

`project list --json`:

```json
{
  "projectPath": "/path/to/repo",
  "configFile": "/path/to/repo/.paseo-factory/config.json",
  "workers": [
    {
      "slug": "frontend-dev",
      "exists": true,
      "name": "Frontend Dev",
      "teams": ["UX", "Frontend"],
      "default": true
    }
  ]
}
```

`projectMemoryEnabled`, `muteGlobalMemory`, and `projectSkillsEnabled` appear on assignment objects only when explicitly set. Missing global Workers appear with `"exists": false`, `"name": null`, and `"teams": []`.

Other JSON responses:

- `delete`: `{ "deleted": true, "slug": "<slug>" }`
- `project assign`: `{ "projectPath", "configFile", "slug", "assigned": true, "default", "exists", ...optional toggles }`
- `project unassign`: `{ "projectPath", "configFile", "slug", "unassigned": true }`
- `project set-default`: `{ "projectPath", "configFile", "defaultSlug": "<slug>" | null }`

## On-disk file formats (reference only)

> Reference only for inspection and repairing malformed files. Do not hand-edit these files during normal configuration; always use the `factory` CLI.

Global Worker Markdown (`<slug>.md`):

```markdown
---
slug: frontend-dev
name: Frontend Dev
teams:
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

Project workforce JSON (`<project>/.paseo-factory/config.json`):

```json
{
  "version": 1,
  "workers": {
    "frontend-dev": {
      "default": true,
      "projectMemoryEnabled": true,
      "muteGlobalMemory": false,
      "projectSkillsEnabled": true
    }
  }
}
```

Keys under `workers` are sorted lexicographically, at most one entry carries `"default": true`, and optional toggle keys are omitted when unset.

## Slash command eligibility and reserved names

Paseo derives direct `/<command>` shortcuts from Worker and Team slugs as follows:

- Lowercases the slug and replaces `_` with `-`.
- Requires `/^[a-z][a-z0-9-]*$/` (slugs starting with a digit get no direct `/<slug>` shortcut).
- Skips reserved command names listed below.
- Registers Worker slugs before Team slugs (if a Team maps to the same command name as a Worker, the Worker claims `/<command>`).
- Worker slash command descriptions use `${name} - ${goal}` truncated to 72 characters (or `Start or message ${name}` if `goal` is empty). Teammate workforce rosters truncate inline `goal` and `whenToCall` at 180 characters each.
- Every valid Worker and Team remains reachable via `@<slug>`, `/worker <slug>`, and `/team <team>` regardless of direct shortcut eligibility.

Reserved slash command names (33):

`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `exit`, `factory`, `fork`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `teams`, `usage`, `worker`, `workers`, `workforce`.

## Warnings, exit codes, and error handling

- Exit code `0`: command succeeded (including `--help` and `help`).
- Exit code `1`: validation or I/O error, printed to `stderr` prefixed with `Error:`. This includes unknown flags, missing/empty required or identifier flags, no-op `edit`, conflicting boolean/team/option/model-mode flags, custom model flags on a profile-mode Worker without switching modes, missing targets, duplicate slugs, missing `--project` directory, symlink refusal, or malformed `.paseo-factory/config.json`.

Non-fatal `Warning:` messages are written to `stderr` (never to `--json` `stdout`):

- **Unlaunchable Worker**: created, duplicated, or switched to have no `agentProfileId` (profile mode) or no `provider` (custom mode).
- **Provider changed with existing model**: `--provider` changed on a custom-mode Worker without passing `--model <id>` or `--model ""`.
- **Slash command restriction**: created, duplicated, or renamed slug starts with a digit or matches a reserved slash command name.
- **Rename leftovers**: `edit --new-slug` reminds that `.paseo-factory/config.json` and `.paseo-factory/workers/<old>/` are not updated, and lists any existing global `memory/<old>/` or `skills/<old>/` directories left behind.
- **Delete / unassign leftovers**: `delete` lists existing global `memory/<slug>/` or `skills/<slug>/` directories left behind; `project unassign` lists an existing `<project>/.paseo-factory/workers/<slug>/` directory left behind.
- **Worktree auto-resolution**: a `project` subcommand run without `--project` inside a linked git worktree warns and prints the main repository root (when detectable).
- **Malformed global `.md` files**: `list`, `teams`, and `project list` skip unreadable or malformed `.md` files with a `Warning:` on `stderr` and still exit `0`.
