# Memory, dreaming, and skills

Factory Workers keep working notes, decisions, and reusable procedures between sessions. The global scope follows a Worker across projects, the project scope stays with one project, and the project scope wins where both scopes cover the same topic.

## Two scopes, and which one wins

Each Worker has a global scope and, for each project assignment, a project scope.

- Global knowledge is stored under `~/.paseo/factory/`. It follows the Worker across projects.
- Project knowledge is stored under `<project>/.paseo-factory/workers/<slug>/`. It stays with that project.

When the same information exists in both scopes, the project scope takes precedence. A project decision overrides a global decision on the same topic, and a project skill overrides a global skill with the same ID. Global knowledge still applies where the project scope defines nothing, unless you mute it for that project.

### Memory and skills switches

Switches control whether Factory loads a scope in a new tab. Turning a switch off does not delete files, and the files stay editable in **Manage Knowledge**.

On the Worker, under **Global Memory & Skills**, set these switches:

- **Global Memory & Decisions** controls the global `memory.md` and `decisions.md`.
- **Global Skills** controls the Worker’s global skills. The hint in the editor reads “Use this Worker’s global skills across projects.”

On the project assignment, under **Memory & Skills**, set these switches:

- **Project Memory & Decisions** controls the project `memory.md` and `decisions.md`.
- **Project Skills** controls skills stored in the project scope.
- **Global Memory & Decisions** controls whether the Worker’s global `memory.md` and `decisions.md` load in this project. Turn it off to exclude global memory and decisions from this project, while the project scope stays active. It does not control global skills, which **Global Skills** on the Worker controls.

All memory and skills switches default to on, and muting defaults to off. Unsaved switch changes apply after you save the Worker or the project settings. Open tabs keep the context that they loaded at startup, so see “Context drift” for open tabs.

## File locations by scope

The following table lists the files in each scope. Replace `<slug>` with the Worker handle.

| File | Location | Purpose |
| --- | --- | --- |
| `memory.md` | Global: `~/.paseo/factory/memory/<slug>/memory.md`. Project: `<project>/.paseo-factory/workers/<slug>/memory.md` | Working notes that the Worker loads at startup |
| `decisions.md` | Same folders as `memory.md` | Decisions and the rationale behind them |
| `decisions-archive.md` | Same folders as `memory.md` | Archived decisions that Factory loads on demand |
| `memory/<topic>.md` | `memory/` subfolder in the same folders | Bulky topic reference files that Factory loads on demand |
| `skills/<id>/SKILL.md` | Global: `~/.paseo/factory/skills/<slug>/<id>/SKILL.md`. Project: `<project>/.paseo-factory/workers/<slug>/skills/<id>/SKILL.md` | One reusable procedure per skill |
| Supporting files | Next to `SKILL.md`, for example `references/guide.md` or `scripts/helper.sh` | Reference material or scripts that a skill needs |

Keep `memory.md` and `decisions.md` focused on notes that the Worker needs at startup. Move bulky reference material into `memory/<topic>.md`, and move settled, older decisions into `decisions-archive.md`. Factory loads the archive and topic files on demand, so they do not consume startup context.

![Factory Memory and Dreaming screen with Manage Knowledge showing core files, topics, skills, Dream now, Dreaming Model, undoable History diffs, and the Context changed · Start fresh pill](images/knowledge-manager-dreaming.png)

## Manage files in the UI

Open **Memory and Dreaming** to reach a Worker’s knowledge. Select **Manage Knowledge** to open the file manager for the global or project scope.

In **Manage Knowledge**, you can:

- Edit the **Core files** (`memory.md`, `decisions.md`, and `decisions-archive.md`).
- Create and edit topic files under **Topics**.
- Create and edit skills under **Skills**, including supporting files with relative paths such as `references/guide.md`.
- Run **Dream now** and review changes under **History**.

If a switch is off, **Manage Knowledge** shows a notice such as “Memory & Decisions is off. Files stay editable here.” You can still open and edit the files. The change takes effect in the context that Factory loads for fresh tabs after you save.

## Dreaming: memory consolidation

*Dreaming* consolidates a Worker’s memory and decisions. A dreaming run rewrites `memory.md` and `decisions.md` into a shorter, current form and archives older decisions.

Factory keeps the active prompt within a hard limit. Each of `memory.md` and `decisions.md` must stay at or under 200 lines and 24,000 bytes. Factory checks both files after a turn. If either file exceeds the limit, Factory queues automatic consolidation for that scope, subject to Factory's cooldown and unchanged-content checks.

You can also start consolidation yourself:

- In **Manage Knowledge** for the scope that you have open, select **Dream now**.
- Run `/dream` in a Worker tab to consolidate the project scope.
- Run `/dream global` to consolidate the global scope.

### Choose the Dreaming Model

Under **Dreaming Model** in **Memory and Dreaming**, choose which model runs consolidation:

- **Inherit worker model (default)** uses the Worker’s own model.
- **Paseo Agent Profile** uses a profile that you select.
- **Custom provider & model** uses a provider and model that you select.

The setting applies when Factory consolidates memory and archives old decisions. Dreaming sends the memory and decisions to the selected provider. Choose a model that you already trust with the content in that scope.

### Inspect and undo a dreaming run

Every edit and dreaming run appears under **History** in **Manage Knowledge**. Select an entry to inspect its diff before you decide whether to keep it.

To undo a change, follow these steps:

1. Select **Manage Knowledge** for the scope that contains the change.
2. Select **History**.
3. Select the change entry to review the diff.
4. Select **Undo**.

**Undo** is unavailable when another change already reverted or superseded the entry, or when the files changed after Factory recorded it. Factory then reports that it cannot undo the entry because the files changed after recording. Edit the current files directly, or run dreaming again on the current content.

![Side-by-side view of global and project knowledge scopes, the /learn capture flow, and undoable journal history](../assets/showcase-knowledge-en.png)

## Skills: capture a repeatable workflow

A skill stores a procedure that a Worker can reuse, such as a release checklist or a review routine. Capture a skill when you have a workflow that the Worker should repeat in the same way.

You have three ways to create and manage skills:

- Run `/learn [project|global] [instructions]` in a Worker tab. Without a scope, `/learn` captures the skill in the project scope. Add instructions that describe the procedure, or let the Worker derive the procedure from the current session.
- Use the `factory_skill_manage` tool inside a session to list, read, create, edit, or delete skills.
- Open **Manage Knowledge** and use **Skills** to edit `SKILL.md` and supporting files directly.

Write the procedure in `SKILL.md`, and keep long reference material or helper scripts in supporting files. Use a relative path such as `references/guide.md` or `scripts/helper.sh`. Factory rejects paths that escape the skill folder.

If a project skill and a global skill share the same ID, Factory uses the project skill. If you need both procedures available in the same project, rename one of them.

## Context drift

An open Worker tab keeps the role, memory, and skills snapshot that Factory loaded when the tab started. Editing files or changing switches on disk does not rewrite the context in a tab that is already open.

When Factory detects that the files or settings changed after the tab started, it shows the **Context changed · Start fresh** pill in the composer. Its tooltip reads “Worker context changed since this tab started. Start a fresh session with updated context.”

Select the pill to start a fresh tab with the updated context in one click. If you want to finish the current task on the original snapshot, keep working in the old tab. When you need the new memory, decisions, or skills, start fresh.

## Git worktrees, sharing, and privacy

Factory reads project settings from `<project>/.paseo-factory/config.json`. In a Git worktree, Factory checks the worktree first. If `<worktree>/.paseo-factory/config.json` exists, that file overrides `<main-repo>/.paseo-factory/config.json`. Project knowledge in the worktree follows the same rule, so Workers in different worktrees can hold separate project memory and skills until you reconcile the files yourself.

Before you commit, check `.paseo-factory/`. The folder can contain project memory, decisions, and skills that describe how you work. Commit the files that the team should share, and add personal notes to your Git ignore list instead.

Keep secrets out of memory and skills. Factory sends enabled memory, decisions, and skills to the model provider that runs the Worker, and dreaming sends memory and decisions to the **Dreaming Model** provider. Do not store tokens, passwords, or private keys in these files.

Deleting or renaming a Worker, or removing a Worker from a project, does not silently delete the Worker's knowledge folders. The folders stay on disk. Only when you are sure that no other project or Worker still needs them, delete them yourself.

## Next steps

- Assemble the workforce that uses this knowledge in [Designing a workforce](./designing-a-workforce.md).
- Write the role that loads this context in [Writing Worker definitions](./writing-worker-definitions.md).
- Return to the [Factory README](../README.md) for installation and the quickstart.

If you want a software factory for your team or project in Paseo, book Stefanie Hetjens, the plugin author, at [factory.presswow.com](https://factory.presswow.com). She can set up your software factory so that you can run it yourself afterward, or she can run it for you.
