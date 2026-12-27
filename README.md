# Paseo Engineers

Define reusable specialist Engineers with their own models and profiles, assign them to projects with local instructions and persistent memory and skills, and collaborate with them by @mention, guild, or engineers_call across workspaces. For example, the same reviewer can check accessibility in a web app and watch for breaking changes in an API.

![Designed graphic with the headline “Give each agent a name and a job”, three steps (define a role, assign to a project, call @reviewer), and a workspace mock routing an @reviewer message to the Reviewer tab](assets/hero-en.png)

## Install

Use Paseo 0.21.2 or later with plugins enabled. Like other Paseo plugins, this code runs unsandboxed. Review the source before trusting it.

Install from npm:

```sh
paseo plugin add npm:@magicalwow/paseo-engineers
paseo plugin ls
```

Or install from Git. The daemon needs access to GitHub for this option:

```sh
paseo plugin add git:MagicalWOW/paseo-plugin-engineering-team
paseo plugin ls
```

Check that `paseo-engineers` shows **running**. Allow the plugin in your client when prompted. To select a specific Git revision, append `--ref` and a commit SHA to the Git install command. The plugin uses Paseo's host libraries and needs no separate build or API key.

## Try a code review

1. Configure an agent provider in Paseo. Open **Engineering Team** in the sidebar and choose **New Engineer**.
2. Name it **Reviewer**, check that the handle is `@reviewer`, and choose an Agent Profile or a configured provider and model. Give it a goal such as “Find correctness issues and missing tests. Cite the file and line for each finding.”
3. In **Projects**, assign the reviewer to a project. Add any local instructions, such as “Check public API changes against the examples in docs/.” Save the assignment.
4. In a workspace for that project, send `@reviewer Check the staged changes`. The first call opens a tab. Follow-up messages go to the active reviewer in that workspace. Check the timeline for the routing result.

You can also use `/engineer reviewer` or the workspace team panel. Short commands such as `/reviewer` are available when the name is free. To reach several active Engineers together, group them into a guild and send a message such as `/guild qa Check the release candidate`.

## Build a project team

The [example team](examples/README.md) contains nine roles adapted from a working development team. Each includes a goal, responsibilities, success criteria and guidance on when to call it. Choose your own model or Agent Profile for each role.

Start small. For a bug fix, ask a [General Developer](examples/dev-team/engineers/general-developer.md) to reproduce and fix the issue, then have a [Test Architect](examples/dev-team/engineers/test-architect.md) check the regression. For a larger feature, add a [Product Owner](examples/dev-team/engineers/product-owner.md) to define acceptance criteria and a [Dev Orchestrator](examples/dev-team/engineers/dev-orchestrator.md) to coordinate the work.

Open **Engineering Team → Projects** and select a project. Switch on the Engineers you want, then open a row to set project instructions and choose which memory and skills it can use. Star one Engineer to make it the default for new workspaces. Choose **Save changes**.

![Designed graphic of one Reviewer role defined once and assigned per project, with local instructions and memory and skills switches on the project roster](assets/showcase-assignments-en.png)

On a phone, select a project in **New workspace** and tap **Engineer** above **What to launch**. Choose an assigned teammate or **None (standard session)**. Send a message to start the first chat with that choice. An empty workspace has no initial chat. The field appears only for projects with assigned Engineers.

![Designed graphic of the phone New workspace screen with the Engineer picker, the default Reviewer selected, and the first message addressed to @reviewer](assets/showcase-mobile-en.png)

In a workspace, open **Engineers** above the message box. Filter by guild, switch to an open tab, or start an Engineer without sending a message. Use the main composer for requests such as `@test-architect Check the search regression`. The workspace team panel also supports direct messages.

To start a teammate from an agent, use `engineers_call`. Both workspaces must belong to registered Paseo projects, and both projects must assign the same Engineer. Paseo’s native `create_agent` labels alone cannot start an Engineer.

Providers that support system instructions receive the role when the tab opens. For other providers, the plugin sends the role as a follow-up to your first message. If the provider queues messages, it may answer before it receives the role.

![Designed graphic of workspace collaboration: an @reviewer message routed to the already-open Reviewer tab, with the reviewer reply and the assigned Engineers panel](assets/showcase-collaboration-en.png)

## How Engineers remember

An Engineer can maintain its own notes while it works. A new session receives the enabled notes and decisions for that role. The previous chat can stay closed.

| Scope | What the Engineer keeps | Example for a Test Architect |
| --- | --- | --- |
| Global | Techniques that apply across projects on this host | Use a controllable clock to test retry delays. |
| Project | Local conventions, decisions and their rationale | This app must work offline, so test search with the network disabled. |

Project guidance takes precedence when the two disagree. Engineers are instructed to put uncertain cases in project memory and keep global notes reusable. You can mute global memory for a project or turn off project memory without deleting the files.

Each scope has a `memory.md` for facts and a `decisions.md` for choices and their rationale. If either exceeds 200 lines or 24,000 bytes after a turn, the plugin can start a helper agent to consolidate it. Run `/dream` for the project or `/dream global` for the global scope. Review changes in the journal, where entries can be undone. The helper uses a configured model and may incur charges.

Use `/learn` to capture a repeatable workflow as a skill. Project skills take precedence over Engineer global skills, then shared skills. Agent-created shared skills require activation under **Skills & Dreaming**. The plugin seeds an editable shared `skill-creator` once and preserves local edits. Start a fresh tab to pick up changed context.

![Designed graphic of global memory and project memory side by side with project precedence, and a Skills and Dreaming history with journal entries that can be undone](assets/showcase-knowledge-en.png)

## Storage and privacy

The daemon stores global data on its host.

| What | Location |
| --- | --- |
| Engineer definitions | `~/.paseo/paseo-engineers/engineers/<slug>.md` |
| Global memory and decisions | `~/.paseo/paseo-engineers/memory/<slug>/` |
| Global and shared skills | `~/.paseo/paseo-engineers/skills/<slug>/` and `~/.paseo/paseo-engineers/skills/_shared/` |
| Dreaming settings, dream state, change journal | `~/.paseo/plugin-data/paseo-engineers/` |

Set `PASEO_ENGINEERS_DIR` to use a different Engineers directory, `PASEO_HOME` to move the base Paseo directory, or `PASEO_ENGINEERS_DATA_DIR` for the operational data directory.

Project data lives in the repository.

| What | Location |
| --- | --- |
| Team assignments and instructions | `<project>/.paseo/engineers.json` |
| Project memory and decisions | `<project>/.paseo/engineers/<slug>/memory.md`, `decisions.md`, `decisions-archive.md`, `memory/<topic>.md` |
| Project skills | `<project>/.paseo/engineers/<slug>/skills/` |

Global definitions stay on the daemon host. Sharing project assignments alone does not create the corresponding Engineers on another host. Renaming or deleting a role can leave references to its old handle in assignments and knowledge folders.

Review project files before trusting them or sharing them. Ignore `.paseo/` in Git if these instructions and notes are personal. The plugin can read project and session metadata and launch or message agents. Paseo sends prompts and tool results to the configured model provider, including role text, project instructions, team details, enabled memory and decisions, skill metadata, messages and files agents read. Keep credentials out of this material.

## Optional CLI and agent skill

Use Node.js 20 or later and a checkout on the daemon host. Run the CLI with the same environment as the daemon. A plugin install does not add a command to your shell.

```sh
node scripts/paseo-engineers.mjs list --json
node scripts/paseo-engineers.mjs project list --project /path/to/project --json
```

See the [CLI reference](skills/paseo-engineers/references/cli-reference.md). For an agent that supports skills, make the entire [paseo-engineers skill folder](skills/paseo-engineers/) available to it, including the references. This skill manages configuration. Use the in-session Engineer tools for live collaboration.

## Development

Use Node.js 24 or 26 for development. Checks run locally. Run `npm ci --ignore-scripts` and `./bin/check` in a checkout. Test plugin changes on a separate daemon with sample data.

## Releases

This project publishes to npm as `@magicalwow/paseo-engineers` and creates a GitHub Release from the same version tag.

On the merged `main` branch, run `./bin/release <major|minor|patch|security|X.Y.Z>` to release a new version, or `./bin/release <version>` with the current version to release it as is. Use `./bin/release --dry-run <...>` to check the release first. The command runs `./bin/check`, commits any version bump in `package.json` and `package-lock.json`, tags `v<version>`, and pushes `main` and the tag together. It does not need `gh` or a browser approval.

The pushed tag runs the release workflow in GitHub Actions. The workflow checks that the tag matches the package name and version, publishes the package to npm with provenance, and then creates the GitHub Release. Run `./bin/deploy --dry-run` to check release readiness and print the next steps, including how to verify a fresh npm install.

For each [directory submission](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml), use **Paseo Engineers** as the title, `npm:@magicalwow/paseo-engineers` as the source, and **Orchestration** and **Workspaces** as categories. Keep the English listing ([OVERVIEW.md](OVERVIEW.md)), the Simplified Chinese listing ([OVERVIEW.zh-CN.md](OVERVIEW.zh-CN.md)), and the media current.

## License

[MIT license](LICENSE) - Copyright (c) 2026 Stefanie Hetjens.
