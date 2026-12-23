# Paseo Engineers

Create reusable agent roles in Paseo and choose which ones can work on each project. For example, give a reviewer a checklist, assign it to a repository, then type `@reviewer Check the staged changes` in a workspace.

## How it works

An Engineer combines instructions with an Agent Profile or a provider and model. A call opens an agent tab or sends a message to the Engineer already active in that workspace. Group Engineers into guilds to message several active teammates together. Assigned Engineers can also call each other.

## Setup

Use Paseo 0.21.2 or newer with plugins enabled and a configured agent provider. The plugin uses the daemon's filesystem and Paseo's built-in libraries. It requires no additional account, keys, build step or external service. Tested with the web client and a Linux daemon.

Open **Engineering Team** in the sidebar, choose **New Engineer**, and save a role and model. Under **Projects**, assign the Engineer to a project and add any instructions specific to that repository.

## Memory, skills and data access

- The plugin reads projects, workspaces, agent sessions, providers and profiles. It can start and message agents on the connected daemon. Calls and memory consolidation can incur provider charges.
- The daemon stores global roles, memory and skills under `~/.paseo/paseo-engineers/`. Settings and change history live under `~/.paseo/plugin-data/paseo-engineers/`. Global roles do not sync across hosts.
- Project assignments and instructions live in `.paseo/engineers.json`. Project memory, decisions and skills live in `.paseo/engineers/`. Review these files before using a shared repository or committing them. Their contents can steer agents.
- Paseo sends prompts and tool results to the configured provider. They can include role and project instructions, the team roster, enabled memory and decisions, skill descriptions and paths, files agents read, and messages. Dreaming uses a helper agent to consolidate notes and sends them to its configured provider. Keep secrets out of these files.
- Control memory and skills per Engineer and project. Project skills take precedence over global and shared skills. Review agent-created shared skills before enabling them. Start a fresh tab to pick up changed instructions.
