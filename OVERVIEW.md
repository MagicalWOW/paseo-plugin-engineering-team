# Factory

Factory adds a reusable specialist Bot workforce to Paseo.

## What Factory does

Factory turns Paseo into a software factory. You define specialist Workers once, assign them to projects, and call them in any workspace.

A Worker is a reusable specialist role. Each Worker stores its role instructions, boundaries, and provider and model settings. You write that context once instead of repeating it in every new workspace and repository.

Workers behave like always-on bots. A Product Owner, a Developer, and a Test Architect can stay defined and ready to work. Each Worker keeps its own memory, decisions, and skills, so it learns from finished work and improves across projects.

## How it works

You define Workers globally, assign them to projects, and then start or message them inside workspaces.

### Workers and project assignment

Open Factory Workforce > Projects to assign Workers to a project. Turn on the Workers that the project can use.

Expand a Worker row to control that assignment. You can turn project memory and project skills on or off for each Worker, mute global memory for the project, and star one Worker as the default for new workspaces.

### Persistent memory and dreaming

Each Worker keeps memory in two scopes. Global memory contains knowledge that applies across projects. Project memory contains conventions and choices for one repository. Project memory takes precedence when the two scopes conflict.

Each scope stores facts in `memory.md` and choices with their reasons in `decisions.md`. Older decisions move to `decisions-archive.md`, and larger topics go into `memory/<topic>.md` files. Each active file is limited to 200 lines or 24,000 bytes.

When a file grows past its limit, a helper dreaming agent consolidates it. Dreaming runs automatically, or you can start it with `/dream` for the project scope and `/dream global` for the global scope. You choose the model for consolidation under Dreaming Model, and you can review and undo each change in the Undo history.

Open Memory and Dreaming > Worker Global Memory > Manage Knowledge to review and edit a Worker's global memory, decisions, skills, and history.

The daemon stores global Worker definitions, memory, and skills under `~/.paseo/factory/`, and dreaming settings, dream state, and the change journal under `~/.paseo/plugin-data/factory/`. The daemon stores project data in `.paseo-factory/` inside the repository. You can override the global paths with `PASEO_HOME`, `PASEO_FACTORY_DIR`, and `PASEO_FACTORY_DATA_DIR`.

### Skills and context drift

Use `/learn` to save a repeatable workflow as a skill in project scope or global scope. Project skills take precedence over global skills. You can also create, edit, and delete skills during a session.

Worker context loads when a tab starts. If role instructions, memory, or skills change during a session, the composer shows a Context changed · Start fresh pill. Select the pill to start a fresh tab with the updated context.

### Starting and messaging Workers

On a phone, open New workspace, select a project, and select the Worker field. Select an assigned Worker or None (standard session). The field appears only for projects with assigned Workers.

You can also address Workers directly in a message. Enter `@developer Fix the failing test` to send a task to that Worker. The first message opens a tab, and follow-up messages reach the active tab in that workspace.

Use `/worker <name>` to start or message a Worker, for example `/worker developer`. When the command name is free, you can use the short form `/<slug>`, such as `/developer`. Use `/team <team> <message>` to message all active Workers in a team.

Workers call each other with the `factory_call` tool. The calling workspace and the target workspace must each belong to a registered Paseo project. Factory enforces the project roster, so a Worker cannot call a specialist outside the assigned workforce for a project. A call messages an active tab by default. When you need a separate tab, set `forceNew`.

### Example flow

Follow these steps to run an autonomous three-Worker workflow in one project:

1. Create three Workers, and select a provider and model for each one. Create a Project Manager (`@project-manager`) that takes a feature request and works with the whole team to implement it properly. Create a Developer (`@developer`) that researches modern best practices for the target platform or framework and implements the requested change following those best practices. Create a Code Optimizer (`@code-optimizer`) that creates efficient tests for the changes and reduces code size without sacrificing functionality or compacting code.
2. In Factory Workforce > Projects, assign all three Workers to one project.
3. Star Project Manager as the default for new workspaces.
4. Open a workspace for that project and confirm that Project Manager is selected.
5. Send Project Manager a feature request.
6. Project Manager coordinates the rest automatically. It calls `@developer` to implement the change, and then calls `@code-optimizer` to test and optimize the result.
7. Continue in the open tabs.

## Setup

Use Paseo 0.21.2 or later with plugins enabled and a configured provider and model. Factory needs no extra service, API key, or build step. It is tested with the web client and a Linux daemon, and its interface follows the Paseo app language setting in English and Simplified Chinese.

See the [README on GitHub](https://github.com/PressWOW/paseo-plugin-factory) for install commands, workforce guides, and CLI usage.

After you change a Worker, its memory, or its skills, start a fresh tab so the next session picks up the change.

On [factory.presswow.com](https://factory.presswow.com), you can book Stefanie Hetjens, the plugin author, to set up a software factory in Paseo for your team or project. She can set it up so that you run it yourself afterward, or she can run it for you.

## Capabilities, settings, data access, permissions, and limits

Before you enable Factory, review these capabilities, storage paths, and limits:

- Factory runs with the permissions of the connected Paseo host and daemon. It reads projects, workspaces, agent sessions, and providers, and it can start and message agents on that daemon.
- Worker calls and memory consolidation can incur provider charges. Dreaming uses the Dreaming Model that you configure, or the Worker's own model when you keep the default setting.
- The daemon stores global Workers, memory, and skills under `~/.paseo/factory/`, and dreaming settings and change history under `~/.paseo/plugin-data/factory/`. Global data does not sync across hosts.
- Factory stores project assignments in `.paseo-factory/config.json` and project memory, decisions, and skills in `.paseo-factory/workers/`. Before you share or commit these files, review them, because agents read them in each new session.
- Paseo sends prompts and tool results to your configured provider. Keep secrets out of prompts, memory, and skills.
- You control memory and skills for each Worker and project, and you can mute global memory for a project. Renaming or deleting a Worker can leave references to the old handle in project assignments and messages.
