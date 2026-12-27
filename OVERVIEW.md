# Paseo Engineers

## What the plugin does

This plugin defines reusable specialist roles, called Engineers, and assigns them to Paseo projects with local instructions and persistent notes. Named roles handle repeat work across workspaces.

Each Engineer is defined once with a goal and instructions and its own Agent Profile or provider, model, mode, and thinking settings. The same role can then act differently in each project because each project adds its own instructions. A reviewer can check accessibility in a web app and watch for breaking changes in an API, while keeping one shared definition.

## How it works

### Roles and project assignment

Open Engineering Team, then Projects, and switch on the Engineers for a project. Expand a row to add project-specific instructions and to choose which memory and skills that assignment can use. You can mute global memory for a project and star one Engineer as the default for new workspaces.

### Memory across sessions

Each Engineer keeps two scopes of notes. Global scope holds techniques that apply across projects on this host. Project scope holds local conventions and decisions for one repository. A new session receives the enabled notes and decisions for that role, and project notes take precedence when the two disagree.

Each scope has a `memory.md` file for facts and a `decisions.md` file for choices and their reasons. Each file has a limit of 200 lines or 24,000 bytes. When an active file exceeds its limit, a helper agent consolidates it on request through `/dream` for the project or `/dream global` for the global scope, or automatically. Changes are reviewable in the journal, where entries can be undone, and consolidation can incur provider charges.

Global definitions, memory, and skills live under `~/.paseo/paseo-engineers/`. Dreaming settings, state, and history live under `~/.paseo/plugin-data/paseo-engineers/`. You can move these locations with `PASEO_HOME`, `PASEO_ENGINEERS_DIR`, and `PASEO_ENGINEERS_DATA_DIR`. Project assignments live in `.paseo/engineers.json`, and project memory, decisions, and skills live in `.paseo/engineers/`.

### Skills

Use `/learn` to save a repeatable workflow as a skill. Project skills take precedence over global Engineer skills, followed by shared skills. Agent-created shared skills need review and activation under Skills & Dreaming before other Engineers can use them. The plugin seeds one editable built-in shared skill, `skill-creator`, once and does not overwrite local edits.

### Starting and messaging Engineers

In a workspace, open Engineers above the composer to filter by guild, switch to an open tab, or start an Engineer without sending a message. The workspace team panel also supports direct messages. Type `@reviewer Check the staged changes` to send a task to that role. The first message opens a tab and follow-up messages reach the active tab in that workspace.

Use `/engineer <name>` to start a role, for example `/engineer reviewer`. The `/<slug>` short form, for example `/reviewer`, is available where the name is free. Guild messages reach several active Engineers together, for example `/guild qa Check the release candidate`, and guild filters limit which roles are shown.

Agents call each other with `engineers_call`. Both workspaces must belong to registered Paseo projects and both projects must assign the same Engineer. The call messages an active tab by default. Use `forceNew` only when you need a separate parallel tab.

On a phone, choose a project in New Workspace, then tap Engineer above What to launch and pick an assigned Engineer or None (standard session). The field shows only for projects with assigned Engineers.

### Example flow

1. Create a Developer and a Reviewer, each with its own Agent Profile or provider and model.
2. Assign both to one project under Engineering Team, then Projects, and add local instructions for that repository.
3. Star the Developer as the default for new workspaces and save the team.
4. Open a workspace for that project and send `@developer` with the fix request.
5. Send `@reviewer` with the check request.
6. Follow the routing result in the timeline and continue in the existing tabs.

## Setup

Use Paseo 0.21.2 or newer with plugins enabled and a configured agent provider or Agent Profile. The plugin needs no extra service, API key, or build step. It is tested with the web client and a Linux daemon. The plugin interface follows Paseo's app language setting and is available in English and Simplified Chinese. See the [README on GitHub](https://github.com/MagicalWOW/paseo-plugin-engineering-team) for install commands and the review example.

Start a fresh tab after changing instructions, memory, or skills so the next session picks up the change. Providers without system instruction support receive the role after the first request starts, so a queued provider may answer before the role arrives.

## Capabilities, settings, data access, permissions and limits

- The plugin reads projects, workspaces, agent sessions, providers, and profiles, and can start and message agents on the connected daemon. Calls and memory consolidation (dreaming) can incur provider charges.
- Daemon stores global roles, memory, and skills under `~/.paseo/paseo-engineers/`. Settings and change history live under `~/.paseo/plugin-data/paseo-engineers/`. Global roles do not sync across hosts.
- Project assignments/instructions in `.paseo/engineers.json`; project memory, decisions, and skills in `.paseo/engineers/`. Review before sharing/committing; contents can steer agents.
- Paseo sends prompts and tool results to the configured provider. They can include role/project instructions, team roster, enabled memory/decisions, skill descriptions/paths, files agents read, and messages. Keep secrets out.
- Per-Engineer/project controls for memory and skills. Rename/delete can leave old-handle references.
