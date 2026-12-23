# Paseo Engineers

Paseo Engineers lets you define reusable global Engineers, organize them into guilds, assign them to projects with project-specific instructions, manage per-Engineer memory, decision logs, and skills, and collaborate with them across tabs and workspaces in Paseo.

## How it works

1. Create global Engineers with a display name, slug, guilds, role sections (goal, job description, success criteria, when to call, and what not to do), global memory and skills switches (enabled by default), and either a Paseo Agent Profile or a custom provider, model, mode, thinking level, and provider options.
2. Assign global Engineers to a project with project-specific instructions and per-project switches for project memory and decisions, project skills (both enabled by default), and muting global memory.
3. Reach an Engineer or an entire guild from a workspace using `@<slug>` mentions, slash commands, tools, or the workspace panel. Paseo Engineers starts an Engineer instance or routes the message to an active one, then records the routing result in the timeline.
4. Maintain durable Engineer knowledge in global and project scopes: `memory.md` (plus `memory/<topic>.md` overflow topics) and `decisions.md` (plus `decisions-archive.md`) are injected under a 200-line / 24 KB budget and consolidated on demand or at budget limits via dreaming (`/dream` or UI).
5. Manage skills across three tiers: team global (`_shared`, shipping a built-in editable `skill-creator`; skills created in the Team UI are active immediately, while Engineer-created shared skills require activation in the Team UI), Engineer global, and Engineer project skills, with `/learn` and skill-management tools.
6. Inspect every UI, agent, dreaming, and disk change in the change journal with diffs and one-click undo. When Engineer settings or knowledge files change while a session is open, a context drift notice lets you start a fresh tab with updated context.

## Setup

Paseo Engineers requires Paseo 0.21.2 or newer and runs on desktop, web, and mobile clients connected to a supported daemon.

- Global Engineer definitions, global memory, skills, dreaming settings, and change journals are stored on the daemon host under `~/.paseo/paseo-engineers/` (or `$PASEO_ENGINEERS_DIR` / `$PASEO_HOME/paseo-engineers`).
- Project assignments and project-specific instructions live in `<project>/.paseo/engineers.json` (format version 1), and per-Engineer project memory, decision logs, and skills live under `<project>/.paseo/engineers/<slug>/`.
- Configure at least one Paseo provider or Agent Profile on the daemon before launching Engineers. Dreaming defaults to the Engineer's configured model and can optionally use a dedicated Agent Profile or custom provider and model.
- Engineers, project assignments, knowledge files, dreaming settings, and change history can be managed from the plugin UI in Paseo or edited directly on disk.

## Capabilities and limits

- Reads and writes global Engineer Markdown files, memory, skills, settings, and journal files under `~/.paseo/paseo-engineers/`, as well as per-project team files at `<project>/.paseo/engineers.json` and `<project>/.paseo/engineers/<slug>/`.
- Reads registered projects, workspaces, Agent Profiles, provider catalogs, and active session state on the daemon to resolve assignments, locate running Engineer instances, detect context drift, and launch or message Engineers.
- Attaches `paseo-engineers` metadata and labels to sessions it creates so active Engineer instances can be tracked across tabs and workspaces.
- Sends no data outside Paseo and the model providers you already configured in Paseo.
- Global Engineer, memory, and shared skill files live on the local daemon filesystem and are not synced automatically across hosts. Project files under `.paseo/engineers.json` and `.paseo/engineers/<slug>/` live inside each repository and can be versioned with git.
- Built-in slash command names (such as `help`, `clear`, `model`, `status`, `engineer`, `guild`, `team`, `dream`, and `learn`) are reserved and cannot be overridden by Engineer or guild slugs.
