# Paseo Engineers

Give recurring tasks to named agents in [Paseo](https://paseo.sh). Define a role once, choose a model, and give it different instructions in each project. For example, the same reviewer can check accessibility in a web app and watch for breaking changes in an API.

![The Engineering Team page with sample roles and guild filters](assets/engineering-team.png)

## Install from GitHub

Use Paseo 0.21.2 or later with plugins enabled. The daemon needs access to GitHub. Like other Paseo plugins, this code runs unsandboxed. Review the source before trusting it.

```sh
paseo plugin add git:MagicalWOW/paseo-plugin-engineering-team
paseo plugin ls
```

Check that `paseo-engineers` shows **running**. Allow the plugin in your client when prompted. To select a specific revision, append `--ref` and a commit SHA to the install command. The plugin uses Paseo's host libraries and needs no separate build, API key or npm package.

## Try a code review

1. Configure an agent provider in Paseo. Open **Engineering Team** in the sidebar and choose **New Engineer**.
2. Name it **Reviewer**, check that the handle is `@reviewer`, and choose an Agent Profile or a configured provider and model. Give it a goal such as “Find correctness issues and missing tests. Cite the file and line for each finding.”
3. In **Projects**, assign the reviewer to a project. Add any local instructions, such as “Check public API changes against the examples in docs/.” Save the assignment.
4. In a workspace for that project, send `@reviewer Check the staged changes`. The first call opens a tab. Follow-up messages go to the active reviewer in that workspace. Check the timeline for the routing result.

You can also use `/engineer reviewer` or the workspace team panel. Short commands such as `/reviewer` are available when the name is free. To reach several active Engineers together, group them into a guild and send a message such as `/guild qa Check the release candidate`.

## Memory and skills

Each Engineer can keep notes in `memory.md` and record decisions in `decisions.md`. Keep each active file within 200 lines and 24,000 bytes. Use `/dream` in an Engineer tab to consolidate project notes, or `/dream global` for global notes. Dreaming runs a helper agent and may incur provider charges. Review changes in the journal.

Use `/learn` to capture a repeatable workflow as a skill. Project skills take precedence over Engineer global skills, then shared skills. Agent-created shared skills require activation under **Skills & Dreaming**. The plugin seeds an editable shared `skill-creator` once and preserves local edits. Start a fresh tab to pick up changed context.

## Storage and privacy

Global data is stored on the daemon host:

| What | Location |
| --- | --- |
| Engineer definitions | `~/.paseo/paseo-engineers/engineers/<slug>.md` |
| Global memory and decisions | `~/.paseo/paseo-engineers/memory/<slug>/` |
| Global and shared skills | `~/.paseo/paseo-engineers/skills/<slug>/` and `~/.paseo/paseo-engineers/skills/_shared/` |
| Dreaming settings, dream state, change journal | `~/.paseo/plugin-data/paseo-engineers/` |

Set `PASEO_ENGINEERS_DIR` to use a different Engineers directory, `PASEO_HOME` to move the base Paseo directory, or `PASEO_ENGINEERS_DATA_DIR` for the operational data directory.

Project data lives in the repository:

| What | Location |
| --- | --- |
| Team assignments and instructions | `<project>/.paseo/engineers.json` |
| Project memory and decisions | `<project>/.paseo/engineers/<slug>/memory.md`, `decisions.md`, `decisions-archive.md`, `memory/<topic>.md` |
| Project skills | `<project>/.paseo/engineers/<slug>/skills/` |

Global definitions stay on the daemon host. Sharing project assignments alone does not create the corresponding Engineers on another host. Renaming or deleting a role can leave references to its old handle in assignments and knowledge folders.

Review project files before trusting them or sharing them. Ignore `.paseo/` in Git if these instructions and notes are personal. The plugin can read project and session metadata and launch or message agents. Paseo sends prompts and tool results to the configured model provider, including role text, project instructions, team details, enabled memory and decisions, skill metadata, messages and files agents read. Keep credentials out of this material.

## Optional CLI and agent skill

Use Node.js 20 or later and a checkout on the daemon host. Run the CLI with the same environment as the daemon. The Git plugin install does not add a command to your shell.

```sh
node scripts/paseo-engineers.mjs list --json
node scripts/paseo-engineers.mjs project list --project /path/to/project --json
```

See the [CLI reference](skills/paseo-engineers/references/cli-reference.md). For an agent that supports skills, make the entire [paseo-engineers skill folder](skills/paseo-engineers/) available to it, including the references. This skill manages configuration. Use the in-session Engineer tools for live collaboration.

## Development

Use Node.js 24 or 26 for development. Run `npm ci --ignore-scripts` and `./bin/check` in a checkout. Test plugin changes on a separate daemon with sample data.

## Releases

This project ships from GitHub. Keep `"private": true` in `package.json` to prevent accidental npm publication. For a tagged release, update the package version and lockfile together, then run `./bin/deploy --dry-run` on the merged main branch before `./bin/deploy`.

For each [directory submission](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml), use **Paseo Engineers** as the title, the [repository URL](https://github.com/MagicalWOW/paseo-plugin-engineering-team) and tested commit or tag as the source, and **Orchestration** and **Workspaces** as categories. Keep the English screenshot and [listing](OVERVIEW.md) current. [Paseo reviews each Git update](https://paseo.sh/docs/plugins/publishing) separately.

[MIT license](LICENSE)
