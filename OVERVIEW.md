# Paseo Engineers

## What the plugin does

This plugin defines reusable specialist roles, called Engineers, and assigns them to Paseo projects with persistent memory and skills. Use named roles for recurring work across workspaces.

Define each Engineer once with a goal, instructions, and either an Agent Profile or its own provider, model, mode, and thinking settings. A single reviewer role can check accessibility in a web app and breaking changes in an API. The role adapts to each project through that repository's own project memory, decisions, and skills.

## How it works

### Roles and project assignment

Open Engineering Team > Projects and switch on the Engineers for a project. Expand a row to choose which memory and skills that assignment can use. You can mute global memory for a project and star one Engineer as the default for new workspaces.

### Memory across sessions

Each Engineer keeps notes in two scopes. The global scope holds techniques that apply across projects on this host, and the project scope holds local conventions and decisions for one repository. A new session receives the enabled notes and decisions for that role, and project notes take precedence when they conflict.

Each scope has a `memory.md` file for facts and a `decisions.md` file for choices and their reasons, each limited to 200 lines or 24,000 bytes. When an active file exceeds its limit, a helper agent consolidates it (dreaming) automatically or on request through `/dream` for the project or `/dream global` for the global scope. You can review and undo consolidation changes in the journal. Consolidation can incur provider charges.

The **Memory and Dreaming** tab lists all defined Engineers under **Engineer Global Memory**, above **Dreaming Model**. Open **Manage Knowledge** for any Engineer in that list to review and edit the Engineer's global memory, decisions, skills, and history next to the dreaming model settings.

The daemon stores global definitions, memory, and skills in `~/.paseo/paseo-engineers/`, and dreaming settings, state, and history in `~/.paseo/plugin-data/paseo-engineers/`. You can override these paths with `PASEO_HOME`, `PASEO_ENGINEERS_DIR`, and `PASEO_ENGINEERS_DATA_DIR`. Inside a repository, Paseo Engineers stores project assignments in `.paseo/engineers.json` and project memory, decisions, and skills in `.paseo/engineers/`.

### Skills

Use `/learn` to save a repeatable workflow as a skill in project or global scope. Project skills take precedence over global Engineer skills.

### Starting and messaging Engineers

In a workspace, open Engineers in the composer to filter by guild (a named group of Engineers), switch to an open tab, or start an Engineer without sending a message. You can also send direct messages from the workspace team panel. Enter `@reviewer Check the staged changes` to send a task to that role. The first message opens a tab, and follow-up messages reach the active tab in that workspace.

Use `/engineer <name>` to start a role, for example `/engineer reviewer`. When the command name is unused, you can also use the `/<slug>` short form, such as `/reviewer`. Guild messages like `/guild qa Check the release candidate` reach multiple active Engineers at once, and guild filters limit which roles appear.

Agents call each other with `engineers_call`. Both the calling and target workspaces must belong to registered Paseo projects that have the called Engineer assigned. The call messages an active tab by default. When you need a separate tab, use `forceNew`.

On a phone, select a project in New Workspace, open the Engineer field, and select an assigned Engineer or None (standard session). This field appears only for projects with assigned Engineers.

### Example flow

Follow these steps to configure and use a two-role team in a project:

1. Create a Developer and a Reviewer, each with its own Agent Profile or provider and model.
2. In Engineering Team > Projects, assign both Engineers to one project.
3. Star the Developer as the default for new workspaces and save the team.
4. In a workspace for that project, message `@developer` with a fix request.
5. Message `@reviewer` with a review request.
6. In the timeline, check the routing result.
7. Continue in the open tabs.

## Setup

Use Paseo 0.21.2 or later with plugins enabled and a configured agent provider or Agent Profile. The plugin needs no extra service, API key, or build step. It is tested with the web client and a Linux daemon. Its interface follows the Paseo app language setting in English and Simplified Chinese. See the [README on GitHub](https://github.com/PressWOW/paseo-plugin-engineering-team) for install commands and the code review example.

After changing an Engineer, memory, or skills, start a fresh tab so the next session picks up the change. Providers without system instruction support receive the role after the first request starts, so a queued provider may answer before the role arrives.

## Capabilities, settings, data access, permissions, and limits

Review these capabilities, storage paths, and limits before enabling the plugin:

- The plugin reads projects, workspaces, agent sessions, providers, and profiles. It can start and message agents on the connected daemon. Calls and memory consolidation (dreaming) can incur provider charges.
- The daemon stores global roles, memory, and skills under `~/.paseo/paseo-engineers/`, and settings and change history under `~/.paseo/plugin-data/paseo-engineers/`. Global roles do not sync across hosts.
- Paseo Engineers stores project assignments in `.paseo/engineers.json`, and project memory, decisions, and skills in `.paseo/engineers/`. Review these files before sharing or committing them, because their contents can steer agents.
- Paseo sends prompts and tool results to the configured provider. They can include role instructions, the team roster, enabled memory and decisions, skill descriptions and paths, files agents read, and messages. Keep secrets out.
- You can control memory and skills for each Engineer and project. Renaming or deleting an Engineer can leave references to the old handle.
