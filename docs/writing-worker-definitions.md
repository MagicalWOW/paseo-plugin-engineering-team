# Writing Worker definitions

A Worker definition is standing context. Factory loads it into every session that Worker runs, in every project where you assign it. A vague definition therefore repeats in every session. The Worker falls back on generic model habits, produces average work, and waits for you to correct it. A crisp definition replaces that repeated correction. You write the role once, and the Worker starts each session with the same bar, the same trade-offs, and the same bans.

> **Note:** There are many ways to write Worker prompts, and the approach on this page works well in practice with modern language models. It does not guarantee success in every configuration, model, or role.

This page covers global Worker definitions. It assumes that you know which role you want to create or tighten. For help with choosing roles and teams, read [Designing a workforce](./designing-a-workforce.md).

## How the fields work at runtime

In the Worker editor, the **Identity** section holds **Name \*** and **Handle (@slug) \***. The **Role & Guidance** section holds the five role fields. The editor also shows **Teams**, **Model & Provider**, and **Memory & Skills**. This page covers **Name**, **Handle (@slug)**, **Teams**, and the five role fields.

![Worker editor showing Identity, Role & Guidance populated with the Code Optimizer definition, Model & Provider, and Memory & Skills sections](images/worker-editor-fields.png)

### Name, Handle, and Teams

Use a recognizable professional title for **Name**, such as Code Optimizer, Developer, or Test Architect. A clear title helps teammates pick the right Worker from a roster. It also gives the model a useful starting point, because the title carries expectations about the work.

Factory stores the handle in **Handle (@slug)**. The slug must match `/^[a-z0-9][a-z0-9_-]*$/`. It must start with a lowercase letter or a number, and it can contain lowercase letters, numbers, hyphens, and underscores.

A second rule decides whether the slug works as a slash command. Factory replaces each `_` character with `-` and then requires the result to match `/^[a-z][a-z0-9-]*$/`. If you want to call the Worker with `/<slug>`, start the slug with a letter `a-z`. A slug that starts with a number remains valid as a handle, but it does not become a `/<slug>` command.

The converted slug must also not match any of the 33 reserved slash commands in Paseo:

`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `exit`, `factory`, `fork`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `teams`, `usage`, `worker`, `workers`, `workforce`

If the slug collides with a reserved command, you can still call the Worker with `@slug` and with `/worker <slug>`. Only the direct `/<slug>` shortcut is unavailable.

**Teams** groups Workers by function, such as `dev`, `QA`, or `PM`. Team membership lets you message a whole team at once. Keep team names short and stable, because other Workers and project assignments refer to them.

### The five Role & Guidance fields

The five fields have different jobs, and Factory uses two of them in short summaries:

- **Goal** states the outcome the Worker owns, in one line.
- **Job Description** holds the standing orders for the work.
- **Success Criteria** lists the end states that prove the work met the bar.
- **When to Call** tells teammates which moments should trigger this Worker.
- **What Not to Do** lists the shortcuts and overreach the Worker must avoid.

Keep **Goal** and **When to Call** under 180 characters each. Factory truncates both fields at 180 characters when it builds the teammate roster that other Workers see. Text past that point does not reach teammates.

Front-load **Goal** as well. Slash menus show `${name} - ${goal}` and truncate that combined text at 72 characters. Put the words that distinguish the role at the start, so the menu entry still makes sense when the end is cut off.

Keep **Job Description** focused. Up to roughly 1,500 words can still work well. A longer text is not forbidden, but length is a useful signal. Move long reference manuals, format specifications, and step-by-step procedures into a Worker skill in a `SKILL.md` file, and refer to that skill by name. Keep the orders that must never be missed inside **Job Description** itself. For more about skills, read [Memory, dreaming, and skills](./memory-dreaming-and-skills.md).

## Write orders that hold

Models default to the first passable answer. They also tend to accept the framing in a brief, ask permission on calls they should own, and judge their own output kindly. Good Worker definitions push against the specific habits that hurt the role. The techniques in this section help you do that without writing a rulebook.

### Match the bar to the class of role

Decide first whether the role is divergent or convergent:

- *Divergent* Workers create, explore, and expand. Product Owners, Developers, Designers, and Writers belong here. Their bar pushes for originality, range, and craft.
- *Convergent* Workers reduce, simplify, and verify. Code Optimizers and Test Architects belong here. Their bar pushes for less code, faster runs, and proof that core behavior still works.

Keep the two classes apart. Do not ask a Developer to halve its own output as a standing order. That job belongs to the Code Optimizer that reviews the work afterward. A Worker that must create and cut at the same time usually does both timidly.

### Set a demanding bar and block the obvious shortcut

Name a concrete outcome that is beyond the first passable answer. “Cut 50% of actual executable code and improve runtime speed by 1/3” gives a Code Optimizer somewhere real to aim. “Improve performance where appropriate” gives it nowhere to go.

Pair the bar with the one or two shortcuts the model uses first. For a Code Optimizer, that means stating “Simplify, never compact.” For a Designer, it can mean “Never trade usability for aesthetics.”

Leave out soft escape hatches. Words such as “up to”, “where appropriate”, and “or confirm clean and leave untouched” give the model a reason to stop early. If you state a hard bar, let the Worker report honestly when it cannot reach the bar on a given task. That report is useful information. A built-in excuse is not.

### Write short, direct orders

Use short second-person orders and skip corporate padding. “Research current APIs before coding” works better than a paragraph about commitment to quality. One point per sentence helps the model keep each order separate.

Skip technique lists and role basics. A title such as Test Architect already carries baseline knowledge, so lines such as “write clean code” and “handle edge cases” add length without adding direction. Tell the Worker which outcome you want, and let it choose the method.

“Follow best practices” is empty, because the model fills it in from training memory. If a builder or strategy role needs current knowledge, order it to research current APIs and current practice online before it acts. That order turns a vague slogan into a checkable behavior.

### Require proof the Worker did not grade itself

Do not let a Worker approve its own work on its own say-so. Name the proof you expect, matched to the role:

- Run the real code, the real test suite, or a before-and-after benchmark on a real workload.
- Inspect the rendered screen at a real viewport size.
- Pass the output to an unprimed reviewer that has not seen the drafting reasoning.

Pick the proof that fits the role and state it plainly in **Job Description** or **Success Criteria**.

### Name the winner when values collide

Real trade-offs involve two values that both matter. State which one wins. “Consistency with existing code and UI beats 1:1 design fidelity” settles a recurring argument before it starts. “Balance consistency and fidelity carefully” settles nothing, so the model decides case by case, often inconsistently.

Avoid pairing a real value with a strawman, such as “simple beats bloated.” That phrasing teaches nothing, because no one defends the bloated option.

### Leave room to think, and delegate safely when working alone

Add a constraint only when real runs show a recurring failure. Each extra clause dilutes the orders that matter, and a definition that tries to block every imagined loophole leaves the model no room to use judgment on the task in front of it. Start with the bar, the main shortcuts, and the proof. Add rules when failures show that you need them.

State delegation rules so a Worker can follow them alone. Coordinator roles should check which Workers are assigned to the project and then call the specialists that fit the task. If a role must hand work to a named specialist, name that specialist. If a coordinator runs the follow-up step, the upstream Worker does not need to name the downstream role. When no teammate is available, the Worker should still complete the part it owns or state clearly what it could not hand off.

## Weak and sharp definitions

The following comparisons show the same elements written both ways:

| Field | Weak | Sharp |
| --- | --- | --- |
| **Goal** | Help the workforce maintain clean, fast, maintainable code across projects. | Halve executable code. Cut wall-clock runtime by 1/3. |
| Challenge bar | Look for refactoring opportunities and improve performance where appropriate. | Cut 50% of actual executable code (never blank lines or comments) and improve runtime speed by 1/3. Simplify, never compact. |
| Trade-off hierarchy | Balance consistency, design fidelity, security, and maintainability carefully. | Consistency with existing code and UI beats 1:1 design fidelity. Simple architecture beats defense-in-depth hardening inside trusted boundaries. |
| **Success Criteria** | Reviewed the code and left actionable suggestions. | 50% less executable code, 1/3 faster runtime on real workloads, and zero duplicated logic across touched modules. |
| **What Not to Do** | Do not write sloppy tests or ignore project conventions. | Never edit production feature code. Never downgrade real end-to-end tests to mocks for speed. Never test editorial text or incidental DOM structure. |

Note the pattern in the sharp column. Each line names an outcome, a number, or a clear winner. None of them offers an early exit.

## A complete Worker example

The following example shows a convergent Worker with all five fields filled in:

- **Name**: Code Optimizer
- **Handle (@slug)**: `code-optimizer`
- **Teams**: QA

**Goal**

Halve executable code. Cut wall-clock runtime by 1/3.

**Job Description**

Cut 50% of actual executable code (never blank lines or comments) and cut wall-clock runtime by 1/3. Simplify, never compact.

Cross task boundaries and simplify surrounding modules too. If requirements force ugly code, tell the team or user.

Simple architecture beats defense-in-depth hardening inside trusted code. Never copy a bloated pattern for consistency; replace it across callers.

Benchmark runtime before and after on real workloads. Run the real test suite before finishing.

**Success Criteria**

- 50% reduction in executable code by simplifying, never compacting or dropping behavior.
- 1/3 wall-clock runtime reduction proven by before-and-after benchmarks on real workloads.
- Zero duplicated logic across touched modules and callers.

**When to Call**

Before designing a feature or refactor to cut complexity early, after new code lands, and before every merge.

**What Not to Do**

- Never write new feature code.
- Never compact syntax or fake cuts with blank lines, comments, tests, or new dependencies.
- Never claim speedups without before-and-after execution benchmarks.

## Audit an existing Worker

Tighten Workers over time, based on what real runs show. Work through the following checks for each Worker:

1. Keep the existing slug. Renaming a slug does not cascade. It does not update project assignments in `.paseo-factory/config.json`, and it does not move the Worker's existing memory and skills folders. Rename only when you plan to update those places yourself.
2. Check the class. Confirm that the definition asks for divergent or convergent work, not both at full strength.
3. Read **Goal** and **When to Call** aloud. Cut each one to under 180 characters, and move the distinguishing words to the front.
4. Hunt for escape hatches in **Job Description** and **Success Criteria**. Remove “up to”, “where appropriate”, and any line that lets the Worker confirm that work is clean and stop.
5. Replace activity with outcomes in **Success Criteria**. “Reviewed the code” describes effort. State the end state that proves success instead.
6. Keep earned taste red lines. A short ban that stops a recurring model habit, such as “never test editorial text”, is worth keeping. Keep it in one crisp line.
7. Move project detail out of the global definition. Turn a repository-specific anecdote into a general rule, then move the repository detail to the project's `AGENTS.md` or to that Worker's project memory. Global definitions must not leak one project's rules into every other project.
8. Collapse repeated warnings. If the same warning appears three ways, keep one trade-off line and one ban in **What Not to Do**.
9. Check the length. If **Job Description** runs well past roughly 1,500 words, move manuals and procedures into a Worker skill and keep the orders in the definition.
10. After you save, open a fresh tab for the Worker, or select **Context changed · Start fresh** in the existing tab. Running sessions keep the definition they started with, so a saved edit does not reach them on its own.

## Next steps

- Choose roles, teams, and handoffs: [Designing a workforce](./designing-a-workforce.md).
- Add manuals and procedures as skills, and manage memory: [Memory, dreaming, and skills](./memory-dreaming-and-skills.md).
- Generate and audit definitions with agent help: the [`paseo-factory-worker-design` skill](../skills/paseo-factory-worker-design/SKILL.md) (Beta). Before you save it, review and edit its output yourself, because Beta output can be wrong.

On [factory.presswow.com](https://factory.presswow.com), you can book Stefanie Hetjens (the plugin author) to set up a software factory in Paseo for your team or project so you can run it yourself afterward, or have her run it for you.
