# Paseo Engineers

Build a team of reusable agents and choose who works on each project. A developer can fix a bug while a test specialist prepares a regression test. A coordinator can call both and follow up in their existing tabs.

## Assign a team

Define an Engineer once with a role and a model. Under **Engineering Team → Projects**, open a project and switch on its team members. Expand a row to add local instructions or adjust memory and skills. Star the default Engineer for new workspaces and save the team.

Open **Engineers** above the message box to filter by guild, switch tabs or start an Engineer. Type `@reviewer Check the staged changes` to send a task. Guild messages reach active teammates in the workspace.

## Memory across sessions

Engineers can maintain their own notes and record decisions as they work. A test specialist might remember a testing technique globally and keep a particular app's offline requirements in project memory. New sessions receive both enabled scopes. Project decisions take precedence. You can mute global memory for a project and review changes in the journal.

## Setup

Use Paseo 0.21.2 or newer with plugins enabled and a configured agent provider. Choose **New Engineer** and select an Agent Profile or a provider and model. The [example team](https://github.com/MagicalWOW/paseo-plugin-engineering-team/tree/main/examples) includes nine roles you can adapt. The plugin needs no additional service or build step. Tested with the web client and a Linux daemon.

## Data access and limits

- The plugin reads projects, workspaces, agent sessions, providers and profiles. It can start and message agents on the connected daemon. Calls and memory consolidation can incur provider charges.
- The daemon stores global roles, memory and skills under `~/.paseo/paseo-engineers/`. Settings and change history live under `~/.paseo/plugin-data/paseo-engineers/`. Global roles do not sync across hosts.
- Project assignments and instructions live in `.paseo/engineers.json`. Project memory, decisions and skills live in `.paseo/engineers/`. Review these files before using a shared repository or committing them. Their contents can steer agents.
- Paseo sends prompts and tool results to the configured provider. They can include role and project instructions, the team roster, enabled memory and decisions, skill descriptions and paths, files agents read, and messages. Dreaming sends notes to a helper agent for consolidation, on request or automatically when active files exceed their limits. Keep secrets out of these files.
- Control memory and skills per Engineer and project. Project skills take precedence over global and shared skills. Review agent-created shared skills before enabling them. Start a fresh tab to pick up changed instructions. Providers without system instruction support may receive the role after the first request starts.
