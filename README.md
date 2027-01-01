# Paseo Engineers

Paseo Engineers is a Paseo plugin for defining reusable specialist Engineers with their own models or Agent Profiles. Assign them to projects with persistent memory and skills, then call them across workspaces by @mention, guild, or `engineers_call`. For example, the same reviewer can check accessibility in a web app and watch for breaking changes in an API, with memory and skills that fit each project.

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

To create a Reviewer Engineer and run a code review, follow these steps:

1. In the sidebar, select **Engineering Team** > **New Engineer**.
2. Enter “Reviewer” as the name. The handle shows as `@reviewer`.
3. Select an Agent Profile or a configured provider and model, then enter a goal such as “Find correctness issues and missing tests. Cite the file and line for each finding.” Select **Create Engineer**.
4. In **Projects**, select a project and switch on Reviewer.
5. Select **Save changes**.
6. In a workspace for that project, send `@reviewer Check the staged changes`. The timeline shows the routing result. The first call opens a tab, and follow-up messages go to the active Reviewer in that workspace.

You can also use `/engineer reviewer` or the workspace team panel. Short commands such as `/reviewer` are available when the name is free. To reach several active Engineers together, group them into a guild and send a message such as `/guild qa Check the release candidate`.

## Build a project team

Build the team from roles you define yourself. For each role, write a goal, responsibilities, success criteria, and guidance on when to call it, then select a model or Agent Profile.

Start small: create a developer to reproduce and resolve an issue and a tester to check regressions, then add product or coordination roles for larger features.

Select **Engineering Team** > **Projects** and select a project. Switch on the Engineers you want, then open an Engineer row to choose which memory and skills that Engineer can use in that project. Star one Engineer to make it the default for new workspaces, then select **Save changes**.

![One Reviewer role defined once and assigned to each project, with Project Memory and Decisions, Project Skills, and Global Memory and Decisions switches and a starred default Engineer on the project roster](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-assignments-en.png)

On a phone, open **New workspace**, select a project, and select **Engineer** to choose an assigned Engineer or **None (standard session)**. Send a message to start the first chat with that choice. An empty workspace has no initial chat, and the **Engineer** field appears only for projects with assigned Engineers.

![Phone New workspace screen with the Engineer picker, the default Reviewer selected, and the first message addressed to @reviewer](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-mobile-en.png)

In a workspace, in the composer bar, select **Engineers** to filter by guild, switch to an open tab, or start an Engineer without sending a message. Use the main composer for requests such as `@test-architect Check the search regression`. The workspace team panel also supports direct messages.

To start an Engineer from an agent, use `engineers_call`. The calling workspace and the target workspace must each belong to a registered Paseo project, and both projects must assign the same Engineer. The built-in `create_agent` labels in Paseo alone cannot start an Engineer.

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

Use `/learn [project|global] [instructions]` to capture a repeatable workflow as a skill in project or global scope. Project Skills take precedence over Global Skills. Start a fresh tab to load updated context.

On the **Memory and Dreaming** tab, the **Engineer Global Memory** section lists all defined Engineers above **Dreaming Model**. Select **Manage Knowledge** on any Engineer to review and edit its global memory, decisions, skills, dreaming, and undo history directly, without opening each Engineer’s edit dialog.

![Global memory and project memory side by side showing project precedence, with the Memory and Dreaming tab active beside a Project chip for /learn offline-search-checklist, and Memory and Dreaming · History showing consolidation and /learn journal entries each with an Undo button](https://raw.githubusercontent.com/PressWOW/paseo-plugin-engineering-team/main/assets/showcase-knowledge-en.png)

## Storage and privacy

The daemon stores global data on its host:

| What | Location |
| --- | --- |
| Engineer definitions | `~/.paseo/paseo-engineers/engineers/<slug>.md` |
| Global memory and decisions | `~/.paseo/paseo-engineers/memory/<slug>/` |
| Global skills | `~/.paseo/paseo-engineers/skills/<slug>/` |
| Dreaming settings, dream state, and change journal | `~/.paseo/plugin-data/paseo-engineers/` |

Set `PASEO_ENGINEERS_DIR` to use a different Engineers directory, `PASEO_HOME` to move the base Paseo directory, or `PASEO_ENGINEERS_DATA_DIR` for the operational data directory.

Each repository stores its project data under `.paseo/`:

| What | Location |
| --- | --- |
| Team assignments and knowledge and skills settings | `<project>/.paseo/engineers.json` |
| Project memory and decisions | `<project>/.paseo/engineers/<slug>/memory.md`, `decisions.md`, `decisions-archive.md`, `memory/<topic>.md` |
| Project skills | `<project>/.paseo/engineers/<slug>/skills/` |

Global definitions stay on the daemon host. Sharing project assignments alone does not create the corresponding Engineers on another host. Renaming or deleting an Engineer can leave references to its old handle in assignments and knowledge folders.

Review project files before trusting them or sharing them. If these notes are personal, ignore `.paseo/` in Git. The plugin can read project and session metadata and launch or message agents. Paseo sends prompts and tool results to the configured model provider, including role text, team details, enabled memory and decisions, skill metadata, messages, and files that agents read. Keep credentials out of this material.

## Optional CLI and agent skills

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

See the [CLI reference](skills/paseo-engineers/references/cli-reference.md) for all commands, options, and JSON output shapes. For an agent that supports skills, make the full skill folders available, including their `references/` directories:

- [paseo-engineers](skills/paseo-engineers/): configures Engineers, guilds, model or profile settings, memory and skills toggles, and `.paseo/engineers.json` assignments through the CLI. Use the in-session Engineer tools for live collaboration.
- [paseo-engineer-design](skills/paseo-engineer-design/) (Beta): guides humans through designing a global Paseo engineering team, writing sharp Engineer role definitions, and auditing or sharpening existing roles with an independent challenge review. Output requires human review and editing.

## Development

Use Node.js 24 or 26 for development. The test suite uses `node:module` `registerHooks` and TypeScript stripping, which require one of those versions.

In a Git checkout, install dependencies, run the typecheck, and run the tests:

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

Test plugin changes on a separate daemon with sample data.

## License

[MIT license](LICENSE) - Copyright (c) 2026 Stefanie Hetjens.
