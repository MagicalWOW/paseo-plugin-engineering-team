# Example engineering team

A portable 9-role starter team for [Paseo Engineers](../README.md). Each role ships with blank model and profile settings so you can bind it to your own Paseo Agent Profiles or providers.

## Roles

| Handle | Guild | Role |
| --- | --- | --- |
| [`@dev-orchestrator`](dev-team/engineers/dev-orchestrator.md) | `PM` | Coordinates parallel tracks across assigned Engineers and escalates decisions |
| [`@product-owner`](dev-team/engineers/product-owner.md) | `PM` | Defines user-facing requirements, acceptance criteria, and non-goals |
| [`@team-coach`](dev-team/engineers/team-coach.md) | `PM` | Runs post-task retrospectives and proposes role or `AGENTS.md` updates for approval |
| [`@software-architect`](dev-team/engineers/software-architect.md) | `dev` | Designs simple, maintainable, fast architecture before implementation |
| [`@general-developer`](dev-team/engineers/general-developer.md) | `dev` | Implements backend and frontend code consistent with the project |
| [`@skills-developer`](dev-team/engineers/skills-developer.md) | `dev` | Authors and refines reusable agent skills for external users |
| [`@code-optimizer`](dev-team/engineers/code-optimizer.md) | `QA` | Reviews and optimizes code for maintainability, reliability, and performance |
| [`@test-architect`](dev-team/engineers/test-architect.md) | `QA` | Builds meaningful unit, integration, and end-to-end test coverage |
| [`@documentor`](dev-team/engineers/documentor.md) | `QA` | Writes and verifies public-facing product documentation |

## Example team recipe

1. Ask `@product-owner` to clarify requirements and acceptance criteria when a request is ambiguous.
2. Hand the task to `@dev-orchestrator` (set as default in [engineers.json](dev-team/engineers.json)).
3. `@dev-orchestrator` calls `@software-architect` for design decisions, then runs `@general-developer` and `@skills-developer` in parallel with single-owner file boundaries.
4. Run QA with `@code-optimizer`, `@test-architect`, and `@documentor`. Guild messages (such as `@qa` or `/guild qa`) only reach Engineers that already have an active tab in the workspace, so start inactive members directly by handle first.
5. Call `@team-coach` after larger milestones to propose numbered updates to roles or `AGENTS.md`.

For smaller repositories, start with a subset (such as `dev-orchestrator`, `general-developer`, `code-optimizer`, and `test-architect`). Paseo Engineers limits each session to the roles assigned to that project.

## Manual setup (no overwriting)

1. Copy only missing role files from the repository root on the daemon host. This example uses the default directory. Adjust it if you set `PASEO_ENGINEERS_DIR` or `PASEO_HOME`.

```sh
mkdir -p "$HOME/.paseo/paseo-engineers/engineers"
for f in examples/dev-team/engineers/*.md; do
  dst="$HOME/.paseo/paseo-engineers/engineers/$(basename "$f")"
  [ -e "$dst" ] || [ -L "$dst" ] || cp "$f" "$dst"
done
```

2. Open **Engineering Team** in Paseo, select each copied Engineer, and choose one of your configured Paseo Agent Profiles (or a provider and model), then save.
3. Open **Projects** in Paseo, assign the roles you want for your repository, set `dev-orchestrator` (or your preferred lead) as default, and adapt the project instructions from [engineers.json](dev-team/engineers.json) to your stack and checks. If a repository does not have `.paseo/engineers.json` yet, you can also copy [engineers.json](dev-team/engineers.json) without overwriting existing files.

```sh
mkdir -p /path/to/your-project/.paseo
dst="/path/to/your-project/.paseo/engineers.json"
[ -e "$dst" ] || [ -L "$dst" ] || cp examples/dev-team/engineers.json "$dst"
```

## Preview in isolation

Inspect the example roles without touching your setup.

```sh
PASEO_ENGINEERS_DIR="$PWD/examples/dev-team/engineers" node scripts/paseo-engineers.mjs list
PASEO_ENGINEERS_DIR="$PWD/examples/dev-team/engineers" node scripts/paseo-engineers.mjs guilds
```
