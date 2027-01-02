# Factory

Factory is a Paseo plugin that runs a software factory of reusable specialist Workers. You define each Worker once, with its own role, model, memory, and skills. The Worker then works across multiple projects like an always-on bot, ready in every workspace without repeating the specialist context.

You assign your Workforce to projects, call them by `@mention`, team, or your agents call each other with `factory_call`, and let them keep what they learn in global and project memory. Over time, Workers consolidate growing notes through dreaming and keep improving across sessions.

## Install

Use Paseo `0.21.2` or later with plugins enabled. Like other Paseo plugins, Factory runs unsandboxed on the daemon host. Read the source before you trust it.

Run the following commands to install Factory from npm and list the installed plugins:

```sh
paseo plugin add npm:@presswow/factory
paseo plugin ls
```

Or install Factory from Git. The daemon needs access to GitHub for this option:

```sh
paseo plugin add git:PressWOW/paseo-plugin-factory
paseo plugin ls
```

To install a specific Git revision, replace `<commit-sha>` with the commit SHA you want:

```sh
paseo plugin add git:PressWOW/paseo-plugin-factory --ref <commit-sha>
```

Confirm that `factory` shows `running` in the plugin list. When prompted, allow the plugin in your client. Factory uses the host libraries in Paseo and needs no separate build or API key.

## Quickstart: run a three-Worker workflow

Configure an agent provider in Paseo before you start. The workflow uses three Workers: a Project Manager who coordinates the work, a Developer who implements it, and a Code Optimizer who tests and reviews the result.

### Create the three Workers

Follow these steps to create a Project Manager Worker, a Developer Worker, and a Code Optimizer Worker:

1. In the sidebar, select **Factory Workforce**.
2. Select **New Worker**.
3. Enter `Project Manager` as the name. The handle shows as `@project-manager`.
4. Select a Paseo Agent Profile or a provider and model.
5. Enter a goal such as `Take a feature request, call @developer to implement it, and call @code-optimizer to test and review the work`.
6. Select **Create Worker**.
7. Repeat steps 2 through 6 to create a second Worker named `Developer` (handle `@developer`), with a goal such as `Research modern best practices for the target platform or framework. Implement the requested change following those best practices`.
8. Repeat steps 2 through 6 to create a third Worker named `Code Optimizer` (handle `@code-optimizer`), with a goal such as `Test the changes and review the code for correctness, maintainability, and performance. Cite the file and line for each finding`.

### Assign all three Workers to a project

To assign all three Workers to your project:

1. On the **Factory** screen, select **Projects**.
2. Select your project.
3. Switch on **Project Manager**, **Developer**, and **Code Optimizer**.
4. Select the star next to **Project Manager** to make Project Manager the default for new workspaces.
5. Select **Save changes**.

### Run the workflow

To run the three-Worker workflow in a workspace:

1. Open a workspace for that project. Select the Project Manager from the dropdown, if not already selected.
2. Send the new feature request you want to get implemented.

Project Manager coordinates the rest automatically. Project Manager calls `@developer` to implement the feature, then calls `@code-optimizer` to test and review Developer’s changes.

The first message opens a Worker tab. Follow-up messages go to the active Worker tab in that workspace. 

Workforce design takes more thought than this quickstart covers. For guidance about roles and teams, see [Guides](#guides).

## Build a project workforce and collaborate

You define Workers globally, then assign a subset to each project. A project workforce can be small, such as one Developer and one Reviewer, or larger, with product, testing, and coordination roles. You choose which Workers each project uses.

### Assign Workers to a project

To assign Workers to a project:

1. On the **Factory** screen, select **Projects**.
2. Select a project.
3. Switch on the Workers that belong to that project.
4. Select the star next to one Worker to set the default for new workspaces, normally a coordination role such as Project Manager.
5. Select **Save changes**.

![Project workforce assignment showing one Worker assigned to projects with memory and skills switches and a starred default](https://raw.githubusercontent.com/PressWOW/paseo-plugin-factory/main/assets/showcase-assignments-en.png)

### Start a Worker in a new workspace

The **Worker** field on the new workspace screen appears only for projects with assigned Workers. To start a Worker in a new workspace on a desktop computer or mobile device:

1. Open **New workspace**.
2. Select a project.
3. Select **Worker**, then choose an assigned Worker or **None (standard session)**.
4. Send a message to start the first chat. An empty workspace has no initial chat.

![Mobile New workspace screen with the Worker picker and the default Worker selected](https://raw.githubusercontent.com/PressWOW/paseo-plugin-factory/main/assets/showcase-mobile-en.png)

### Work with Workers in a workspace

Factory adds three collaboration surfaces to a workspace:

- The composer **Workers** pill filters Workers by team, switches to an open tab, or starts a Worker without sending a message.
- The workspace header **Workers** popover lists assigned Workers and teams, focuses or starts tabs, and sends quick messages.
- The **Factory** workspace panel lists assigned Workers, shows active tabs, and sends direct messages.

From the Command Center, **Open Factory** opens the global Factory screen. **Open Workspace Factory** opens the workspace panel.

You can also address Workers from the main composer:

- `@developer` messages one Worker by handle.
- `/worker <handle> [<message>]` starts or messages a Worker or a team.
- `/team <team> <message>` messages all active Workers in a team.
- `/<handle>` starts or messages the Worker with that handle when no other command uses that name. For example, `/developer` opens the Developer Worker.

Workers can call other Workers with `factory_call`. The calling workspace and the target workspace must each belong to a registered Paseo project. Factory enforces the project roster, so a Worker cannot call a specialist who is outside the assigned workforce for a project. The built-in `create_agent` tool alone cannot start a Worker.

![Workspace collaboration showing an @mention routed to an open Worker tab beside the workspace Factory panel](https://raw.githubusercontent.com/PressWOW/paseo-plugin-factory/main/assets/showcase-collaboration-en.png)

## How Workers learn and improve

Workers keep memory as they work. A new tab receives the memory for that Worker, so knowledge is available across sessions without reopening old tabs.

### Global and project scopes

Each Worker keeps knowledge in two scopes:

| Scope | Location | What it holds |
| --- | --- | --- |
| Global | `~/.paseo/factory/memory/<slug>/` | Techniques and decisions that apply across projects on this host |
| Project | `<project>/.paseo-factory/workers/<slug>/` | Local conventions, decisions, and rationale for one repository |

Each scope has a `memory.md` file for facts, a `decisions.md` file for choices and rationale, and a `decisions-archive.md` file for archived decisions. Larger topics are in `memory/<topic>.md` files. Project memory takes precedence when global and project notes conflict. Factory instructs Workers to put uncertain cases in project memory and to keep global notes reusable.

You can edit these files in the UI. On the **Memory and Dreaming** tab, the **Worker Global Memory** section lists all defined Workers. Select **Manage Knowledge** on any Worker to open the knowledge manager for global memory, decisions, skills, dreaming, and undo history. In the knowledge manager, you can review diffs in **History** and select **Undo** to revert a change.

![Knowledge manager showing global and project memory with the Memory and Dreaming tab and undo history](https://raw.githubusercontent.com/PressWOW/paseo-plugin-factory/main/assets/showcase-knowledge-en.png)

### Dreaming

Dreaming consolidates memory and decisions when files grow too large. If `memory.md` or `decisions.md` exceeds 200 lines or 24,000 bytes after a turn, Factory can start a helper agent to consolidate the file. Automatic dreaming aims for 120 to 140 lines and at most 16,800 bytes. From an active Worker tab, you can also run `/dream` for the project scope or `/dream global` for the global scope.

The helper uses the **Dreaming Model** that you configure on the **Memory and Dreaming** tab. You can inherit the Worker model or select a provider and model. Every dreaming run writes to the change journal, and you can undo it from **History**.

After you change a Worker, memory, or skills, open a fresh tab so the next session loads the updated context. Open tabs keep their startup snapshot.

### Skills and context drift

From a Worker tab, use `/learn [project|global] [instructions]` to capture a repeatable workflow as a skill in project or global scope. Workers can also manage skills with the `factory_skill_manage` tool. Project Skills take precedence over Global Skills.

When a Worker’s role, memory, or skills change after a tab starts, the composer shows the **Context changed · Start fresh** pill. Select the pill to start a fresh session with the updated context. Opening a fresh tab also clears the drift state.

## Guides

The following guides cover workforce design, Worker definitions, and memory in depth:

- [Designing a workforce](https://github.com/PressWOW/paseo-plugin-factory/blob/main/docs/designing-a-workforce.md): how to assemble a global workforce, pair divergent and convergent roles, and use teams.
- [Writing Worker definitions](https://github.com/PressWOW/paseo-plugin-factory/blob/main/docs/writing-worker-definitions.md): how to write and audit the five Worker fields, with weak and sharp examples.
- [Memory, dreaming, and skills](https://github.com/PressWOW/paseo-plugin-factory/blob/main/docs/memory-dreaming-and-skills.md): how global and project memory interact, how dreaming and undo work, and how Factory detects context drift.

## Storage and privacy

In the paths in this section, `<slug>` is the Worker handle without `@`. The daemon stores global data on its host:

| What | Location |
| --- | --- |
| Worker definitions | `~/.paseo/factory/workers/<slug>.md` |
| Global memory and decisions | `~/.paseo/factory/memory/<slug>/` |
| Global skills | `~/.paseo/factory/skills/<slug>/` |
| Dreaming settings, dream state, and change journal | `~/.paseo/plugin-data/factory/` |

Set `PASEO_FACTORY_DIR` to override the global Workers directory (`~/.paseo/factory/workers`, with global memory and skills alongside its parent directory), `PASEO_HOME` to move the base Paseo directory, or `PASEO_FACTORY_DATA_DIR` to override the operational data directory.

Each project stores its data under `.paseo-factory/`:

| What | Location |
| --- | --- |
| Project assignments and toggles | `<project>/.paseo-factory/config.json` |
| Project memory, decisions, archive, and topics | `<project>/.paseo-factory/workers/<slug>/` (`memory.md`, `decisions.md`, `decisions-archive.md`, `memory/<topic>.md`) |
| Project skills | `<project>/.paseo-factory/workers/<slug>/skills/` |

Global definitions stay on the daemon host. Sharing project assignments alone does not create the corresponding Workers on another host. At runtime, Paseo reads `<worktree>/.paseo-factory/config.json` first and falls back to `<main-repo>/.paseo-factory/config.json` only when the worktree file does not exist.

Renaming or deleting a Worker does not update project assignments or knowledge folders. A deleted handle can remain in `.paseo-factory/config.json` and in `workers/<slug>/` folders until you remove it. Unassigning a Worker from a project also leaves `<project>/.paseo-factory/workers/<slug>/` on disk.

Keep credentials and secrets out of Worker definitions, memory, skills, and project files. Paseo sends prompts and tool results to the configured model provider, including role text, team details, enabled memory and decisions, skill metadata, messages, and files that agents read.

Factory can also read project and session metadata and launch or message agents. Read project files before you trust or share them, and add `.paseo-factory/` to `.gitignore` if project notes are personal.

## Optional CLI and agent skills

Installing the Paseo plugin does not add a `factory` shell command. To use the CLI, run it on the daemon host with Node.js 20 or later and the same environment variables as the daemon.

To list defined Workers and project assignments as JSON from the published npm package with `npx`, run the following commands. Replace `<project-path>` with your repository path:

```sh
npx @presswow/factory list --json
npx @presswow/factory project list --project <project-path> --json
```

To add `factory` to your `PATH`, install the package globally:

```sh
npm install -g @presswow/factory
factory list --json
```

To list defined Workers and project assignments as JSON from a Git checkout of this repository, run the following commands. Replace `<project-path>` with your repository path:

```sh
node scripts/factory.mjs list --json
node scripts/factory.mjs project list --project <project-path> --json
```

See the [CLI reference](skills/paseo-factory/references/cli-reference.md) for all commands, options, and JSON output shapes. For an agent that supports skills, make the full skill folders available, including their `references/` directories:

- [paseo-factory](skills/paseo-factory/): configures Workers, Teams, model or profile settings, and memory and skills toggles, plus `.paseo-factory/config.json` assignments through the CLI. Use the in-session `factory_*` tools for live collaboration with active Workers.
- [paseo-factory-worker-design](skills/paseo-factory-worker-design/) (Beta): guides workforce design and Worker definition writing, with an independent review step. The skill is in Beta, so you must review and edit its output before you save it.

## Set up a software factory

If you want help setting up a software factory for your team or project in Paseo, go to [factory.presswow.com](https://factory.presswow.com). On this site, you can book Stefanie Hetjens (the plugin author) to set up your software factory so you can run it yourself afterward, or have her run it for you.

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
