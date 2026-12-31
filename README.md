# Paseo Engineers

Paseo Engineers is a Paseo plugin for defining reusable specialist Engineers with their own models or Agent Profiles. Assign them to projects with local instructions, persistent memory, and skills, then call them across workspaces by @mention, guild, or `engineers_call`. For example, the same reviewer can check accessibility in a web app and watch for breaking changes in an API.

![Headline “Give each agent a name and a job”, three steps (define a role, assign to a project, call @reviewer), and a workspace view routing an @reviewer message to the Reviewer tab](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/hero-en.png)

## Install

Use Paseo 0.21.2 or later with plugins enabled. Like other Paseo plugins, this code runs unsandboxed. Review the source before trusting it.

Run the following commands to install the plugin from npm and verify that it appears in the plugin list:

```sh
paseo plugin add npm:@presswow/paseo-engineers
paseo plugin ls
```

Or install from Git and check the plugin list (the daemon needs access to GitHub for this option):

```sh
paseo plugin add git:PressWOW/paseo-plugin-engineering-team
paseo plugin ls
```

Confirm that `paseo-engineers` shows `running`. When prompted, allow the plugin in your client. To install a specific Git revision, run `paseo plugin add git:PressWOW/paseo-plugin-engineering-team --ref <commit-sha>`, replacing `<commit-sha>` with the commit SHA you want. The plugin uses the host libraries in Paseo and needs no separate build or API key.

## Try a code review

Before you start, configure an agent provider in Paseo.

To create a Reviewer Engineer and run a code review:

1. In the sidebar, select **Engineering Team** > **New Engineer**.
2. Enter “Reviewer” as the name, and verify that the handle is `@reviewer`.
3. Select an Agent Profile or a configured provider and model, then enter a goal such as “Find correctness issues and missing tests. Cite the file and line for each finding.” Select **Create**.
4. In **Projects**, select a project and switch on Reviewer.
5. Optional: Open the Reviewer row and add local instructions, such as “Check public API changes against the `docs/` examples.”
6. Select **Save changes**.
7. In a workspace for that project, send `@reviewer Check the staged changes`, then check the timeline for the routing result. The first call opens a tab, and follow-up messages go to the active Reviewer in that workspace.

You can also use `/engineer reviewer` or the workspace team panel. Short commands such as `/reviewer` are available when the name is free. To reach several active Engineers together, group them into a guild and send a message such as `/guild qa Check the release candidate`.

## Build a project team

Build the team from roles you define yourself. For each role, write a goal, responsibilities, success criteria, and guidance on when to call it, then select a model or Agent Profile.

Start small: create a developer to reproduce and resolve an issue and a tester to check regressions, then add product or coordination roles for larger features.

Select **Engineering Team** > **Projects** and choose a project. Switch on the Engineers you want, then open an Engineer row to set project instructions and choose which memory and skills that Engineer can use. Star one Engineer to make it the default for new workspaces, then select **Save changes**.

![One Reviewer role defined once and assigned to each project, with local instructions and memory and skills switches on the project roster](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-assignments-en.png)

On a phone, open **New workspace**, select a project, and select **Engineer** to choose an assigned Engineer or **None (standard session)**. Send a message to start the first chat with that choice. An empty workspace has no initial chat, and the **Engineer** field appears only for projects with assigned Engineers.

![Phone New workspace screen with the Engineer picker, the default Reviewer selected, and the first message addressed to @reviewer](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-mobile-en.png)

In a workspace, select **Engineers** in the composer bar to filter by guild, switch to an open tab, or start an Engineer without sending a message. Use the main composer for requests such as `@test-architect Check the search regression`. The workspace team panel also supports direct messages.

To start an Engineer from an agent, use `engineers_call`. Both workspaces must belong to registered Paseo projects, and both projects must assign the same Engineer. The built-in `create_agent` labels in Paseo alone cannot start an Engineer.

Providers that support system instructions receive the role when the tab opens. For other providers, the plugin sends the role as a follow-up to your first message. If the provider queues messages, it may answer before it receives the role.

![Workspace collaboration showing an @reviewer message routed to the already-open Reviewer tab, with the reviewer reply and the assigned Engineers panel](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-collaboration-en.png)

## How Engineers remember

An Engineer can maintain its own notes while it works. A new tab receives the enabled notes and decisions for that Engineer, and the previous tab can stay closed. Each Engineer keeps notes in two scopes:

| Scope | What the Engineer keeps | Example for a Test Architect |
| --- | --- | --- |
| Global | Techniques that apply across projects on this host | Use a controllable clock to test retry delays. |
| Project | Local conventions, decisions, and their rationale | This app must work offline, so test search with the network disabled. |

Project guidance takes precedence when the two conflict. The plugin instructs Engineers to put uncertain cases in project memory and keep global notes reusable. You can mute global memory for a project or turn off project memory without deleting the files.

Each scope has a `memory.md` file for facts and a `decisions.md` file for choices and their rationale. If either exceeds 200 lines or 24,000 bytes after a turn, the plugin can start a helper agent to consolidate it. Run `/dream` for the project or `/dream global` for the global scope, and review changes in the journal, where you can undo any entry. The helper uses a configured model and may incur charges.

Use `/learn` to capture a repeatable workflow as a skill. Project skills take precedence over global Engineer skills, which take precedence over shared skills. You must activate agent-created shared skills under **Skills & Dreaming** before Engineers can use them. The plugin seeds an editable shared `skill-creator` once and preserves local edits. Start a fresh tab to load updated context.

![Global memory and project memory side by side showing project precedence, and a Skills and Dreaming history with journal entries you can undo](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-knowledge-en.png)

## Storage and privacy

The daemon stores global data on its host:

| What | Location |
| --- | --- |
| Engineer definitions | `~/.paseo/paseo-engineers/engineers/<slug>.md` |
| Global memory and decisions | `~/.paseo/paseo-engineers/memory/<slug>/` |
| Global and shared skills | `~/.paseo/paseo-engineers/skills/<slug>/` and `~/.paseo/paseo-engineers/skills/_shared/` |
| Dreaming settings, dream state, and change journal | `~/.paseo/plugin-data/paseo-engineers/` |

Set `PASEO_ENGINEERS_DIR` to use a different Engineers directory, `PASEO_HOME` to move the base Paseo directory, or `PASEO_ENGINEERS_DATA_DIR` for the operational data directory.

Each repository stores its project data under `.paseo/`:

| What | Location |
| --- | --- |
| Team assignments and instructions | `<project>/.paseo/engineers.json` |
| Project memory and decisions | `<project>/.paseo/engineers/<slug>/memory.md`, `decisions.md`, `decisions-archive.md`, `memory/<topic>.md` |
| Project skills | `<project>/.paseo/engineers/<slug>/skills/` |

Global definitions stay on the daemon host. Sharing project assignments alone does not create the corresponding Engineers on another host. Renaming or deleting an Engineer can leave references to its old handle in assignments and knowledge folders.

Review project files before trusting them or sharing them. If these instructions and notes are personal, ignore `.paseo/` in Git. The plugin can read project and session metadata and launch or message agents. Paseo sends prompts and tool results to the configured model provider, including role text, project instructions, team details, enabled memory and decisions, skill metadata, messages, and files that agents read. Keep credentials out of this material.

## Optional CLI and agent skill

Installing the Paseo plugin does not add a `paseo-engineers` command to your shell. To use the CLI, run it on the daemon host with Node.js 20 or later and the same environment variables (`PASEO_HOME`, `PASEO_ENGINEERS_DIR`) as the daemon.

Run the following commands to invoke the CLI directly from the published npm package with `npx`. Replace `<project-path>` with your repository path:

```sh
npx @presswow/paseo-engineers list --json
npx @presswow/paseo-engineers project list --project <project-path> --json
```

To add `paseo-engineers` to your `PATH`, install the package globally and run the command directly:

```sh
npm install -g @presswow/paseo-engineers
paseo-engineers list --json
```

You can also run the CLI from a Git checkout of this repository, replacing `<project-path>` with your repository path:

```sh
node scripts/paseo-engineers.mjs list --json
node scripts/paseo-engineers.mjs project list --project <project-path> --json
```

See the [CLI reference](skills/paseo-engineers/references/cli-reference.md) for all commands, options, and JSON output shapes. For an agent that supports skills, make the entire [paseo-engineers skill folder](skills/paseo-engineers/) available to it, including the references. This skill manages configuration; use the in-session Engineer tools for live collaboration.

## Development

Use Node.js 24 or 26 for development. In a Git checkout, install dependencies with `npm ci --ignore-scripts` and run `./bin/check` to verify syntax, types, and tests locally. Test plugin changes on a separate daemon with sample data.

## Releases

This project publishes to npm as `@presswow/paseo-engineers` and creates a GitHub Release from the same version tag.

On the merged `main` branch, run `./bin/release [--dry-run] {major|minor|patch|security|<version>}`. Replace `<version>` with an explicit `X.Y.Z` version (or the current version to release it as is), and include `--dry-run` to check the release without pushing. The command runs `./bin/check`, commits any version bump in `package.json` and `package-lock.json`, tags `v<version>`, and pushes `main` and the tag together. It does not need `gh` or a browser approval.

The pushed tag runs the release workflow in GitHub Actions. The workflow checks that the tag matches the package name and version, publishes the package to npm with provenance, and then creates the GitHub Release. Run `./bin/deploy --dry-run` to check release readiness and print the next steps, including how to verify a fresh npm install.

For each [directory submission](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml), enter “Paseo Engineers” as the title, `npm:@presswow/paseo-engineers` as the source, and select **Orchestration** and **Workspaces** as categories. Keep the English listing ([OVERVIEW.md](OVERVIEW.md)), the Simplified Chinese listing ([OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)), and the media current.

## License

[MIT license](LICENSE) - Copyright (c) 2026 Stefanie Hetjens.
