# Designing a Factory Workforce

A global Factory Workforce is a set of Workers that you define once and assign in subsets to different projects. Each Worker acts like an always-on specialist bot. You or another Worker can call it by `@mention`, by team, or with `factory_call`. The same Developer can build features in one repository and fix defects in another, whereas a Tester that one project never uses can be central to a second project.

This guide helps you decide which global Workers to create, how to split ownership between them, and how to set up handoffs that still work when a project assigns only part of the roster.

> **Note:** There are many ways to organize AI Workers, and no single structure guarantees results for every team. The patterns in this guide work well in practice with modern language models, so start small and change the roster when your projects show a clear need.

## Design the global roster first

A global roster keeps each role reusable. Project assignment controls where that role runs. Design your roster globally, then assign specific Workers to each project. 

Start with a small core that covers creation and verification for your main type of work. Add a specialist only when a recurring task needs distinct judgment, distinct tools, or a distinct quality bar. Each new Worker adds routing, handoffs, and maintenance, so a clear gap is a better reason to grow than a complete-looking chart.

## Split divergent and convergent work

Every effective workforce needs at least one divergent role and at least one convergent role. The split describes the direction of the work.

*Divergent Workers* explore and build. They widen the set of options or produce a first complete artifact. Typical examples are Product Owner, Developer, and Designer.

*Convergent Workers* simplify, trim, and verify invariants. They narrow the work to what is correct, maintainable, and sufficient. Typical examples are Tester and Optimizer. You can also act as the convergent reviewer yourself, for example when you judge visual explorations, but it's recommended to outsource that to a Worker.

Keep divergent creation and convergent reduction in separate Workers for the same artifact. A Worker asked to invent freely and cut ruthlessly in the same pass often produces safe, compromised work. A divergent Worker can commit to a strong draft because a convergent Worker challenges it next. A convergent Worker can cut or reject work without also having to replace it. The result is a clearer output.

## Use productive tension and open loops

Opposing biases improve output when each side has a different question. The Developer builds the complete solution. The Tester probes how that solution could fail for a real user, and the Optimizer looks for code it can remove without changing behavior. Each Worker can push back inside its own mandate, and the owner of the next decision must resolve the conflict or escalate it to you.

Pushback loops do not need to connect every role to every other role. Connect only the pairs that exchange work often enough to benefit from a direct challenge:

- A Product Owner can push back on a Product Manager about user outcomes, and the Developer receives the settled brief without joining that dispute.
- A Developer and a Tester can challenge each other on shortcuts and weak tests, and the Optimizer pushes back separately on bloat.
- A Designer can work in an open loop where you act as the convergent reviewer who selects, rejects, or redirects the exploration.

An *open loop* leaves one side of the tension with you or with a coordinator instead of another Worker. Open loops work well when you state them plainly. Avoid artificial counterpart links that only make a diagram look complete.

![Four-role software core split into Divergent and Convergent Workers with directional factory_call handoffs and three-layer separation](images/workforce-core-loop.png)

## Start with the four-role software core

For software delivery, start with four global Workers. The core has two divergent roles and two convergent roles, and it covers a request from intake to verified code.

If you start with the three-Worker quickstart in [`README.md`](../README.md), with a Project Manager as default coordinator, a Developer, and an Optimizer handling tests and code reduction, the natural next step as complexity grows is to split verification into a separate Tester and Optimizer and use a Product Owner as the default receiver.

| Worker | Direction | What the Worker owns |
| --- | --- | --- |
| Product Owner | Divergent | User outcomes, problem framing, acceptance bar, and orchestration. Acts as the default receiver for new work. |
| Developer | Divergent | Working code that follows current best practices and reuses existing components. Pushes back on technical details that would harm the result. |
| Tester | Convergent | Test architecture, invariant checks, and verification from the perspective of a real user. Pushes back on shortcuts and weak tests. |
| Optimizer | Convergent | Simpler code, less executable code, and faster runtime. Pushes back on bloat and on specifications that force awkward code. |

The Product Owner is the default receiver because most requests arrive as problems, not as finished specifications. It sharpens the request, sets the bar, and routes the work without dictating technical design. The Developer owns implementation choices inside the brief. The Tester and Optimizer then test and reduce the result from different directions.

Adapt the same shape to non-software work: at least one divergent creator or coordinator and at least one convergent verifier or simplifier. For writing, a Technical Writer drafts and a Documentation Architect cuts structure you do not need. For research, one Worker gathers and compares options, and another checks sources and removes unsupported claims. Give the convergent review to a Worker where one fits. Stay the reviewer yourself only where no Worker fits, and write that duty into the workflow.

### Grow beyond the core

When real work calls for a distinct craft, add global specialists:

- **Designer** (divergent): owns visual and interaction craft. Pair the role with a named convergent Worker as reviewer. Keep human review for open loops where no Worker fits.
- **Product Manager** (divergent): owns product strategy, market facts, and completeness across the whole product, and pushes back on both you and the Product Owner when the plan misses market or user needs.
- **Documentation Architect** (convergent) and **Technical Writer** (divergent): the architect owns site structure and page purpose, and the writer owns the wording and evidence on one page. Keep structural cuts with the architect so the writer does not judge the whole structure alone.
- **Project Infrastructure**: owns cross-repository structure, conventions, and agent scaffolding that applies across projects.
- **Workforce Coach** (convergent): runs retrospectives after completed work and sharpens Worker definitions. The coach challenges weak role text instead of writing task lists for delivery Workers.
- **Stack specialists** (usually divergent): own work on a platform such as web, Swift, or WordPress. When that platform’s idioms, tooling, and failure modes recur across projects, split a specialist from the general Developer.

Grow one role at a time. Run the new Worker on real tasks, check whether its handoffs reduce confusion, and only then add the next specialist.

## Keep global Workers clean

A global Worker stays reusable when you keep project facts out of the global definition. Use three layers, and put each fact in the layer that matches its scope. In the paths in this table, replace `<slug>` with the Worker’s lowercase identifier, for example `developer`.

| Layer | Store here | Keep out |
| --- | --- | --- |
| Global Worker definition in `~/.paseo/factory/workers/<slug>.md` | Role, goal, ownership, boundaries, quality bar, collaboration rules, and judgment that apply in every project. | Repository paths, local commands, product facts, and one-project conventions. |
| Project `AGENTS.md` | Stack, repository layout, shared paths, build and test commands, and rules that apply to every Worker in that repository. | Instructions for one role that other Workers should not inherit. |
| Worker memory, decisions, and skills | Lessons and reusable methods for one Worker. Use global scope in `~/.paseo/factory/` for knowledge that transfers across projects, and project scope in `.paseo-factory/workers/<slug>/` for knowledge tied to one repository. | Facts that every Worker in the project needs. Put those facts in `AGENTS.md`. |

Keeping the three layers separate avoids both failures. A global definition that names one repository path misleads the Worker in every other project. If only one Worker stores project guidance in its memory, teammates who need the same fact cannot use it. When scopes conflict, project guidance takes precedence. Keep uncertain local lessons in project scope until they prove reusable.

For details about memory scopes, dreaming, and skills, read [Memory, dreaming, and skills](./memory-dreaming-and-skills.md).

## Set up handoffs, teams, and model tiers

Set the handoff rules while you design the roster, or nobody knows who decides or who calls whom.

### Give each decision one owner

Assign one owner to each recurring decision. That owner can accept, reject, or escalate the work. Other Workers advise and produce evidence, but shared ownership leaves disagreements unresolved. Record ownership in each Worker’s definition in plain language: what the Worker owns, what it does not own, and which decisions it must hand back to you.

Brief downstream Workers with outcomes, not steps. State the problem to solve, constraints, evidence, and bar. Let the receiving Worker choose the implementation or wording inside its craft. A product brief that prescribes code structure removes the Developer judgment that you created the role to supply. A documentation brief that dictates finished sentences leaves the Technical Writer with transcription instead of writing. Challenge the result hard at review instead of narrowing the brief until only one answer remains.

### Distinguish three calling patterns

Workers call each other in three patterns, and each pattern needs a different line in the global definition:

- **Coordinator:** A coordinator such as Product Owner runs `factory_list` to check which Workers are assigned to the current project, then uses `factory_call` to call the specialists that fit the task. Coordinators need broad routing rules because they decide which handoffs happen.
- **Delegating specialist:** A specialist that owns an upstream stage must name its downstream specialist. A Documentation Architect, for example, must know to call a Technical Writer for page writing. Without that line, the specialist often does the downstream work itself.
- **Downstream specialist:** A Worker whose stage a coordinator triggers does not need to name the next stage. A Developer does not need to route work to the Optimizer when the Product Owner owns that handoff. Keep the downstream definition focused on receiving work, reporting results, and pushing back on a defective brief.

Write every global definition so a Worker can operate without its usual counterpart, and write collaboration rules from its own side. State what the Worker does when a named counterpart is unavailable: escalate to you, hand the decision to the coordinator, or complete only the part it owns. If a definition requires a counterpart that is not assigned, the Worker stalls or invents a handoff.

### Group Workers into functional teams

Teams give you a broadcast route for work that needs several active Workers at once. Group global Workers by function, for example `dev`, `QA`, `PM`, `Content`, `Design`, and `Marketing`. Use team names for the audience, not for a single task or repository.

In a workspace, `/team` messages every active Worker in a team. Between Workers, `factory_message_team` does the same. When each member needs the same context and can act in parallel, use a team message. When one owner must respond or members need different briefs, use `factory_call` or a direct message. Keep team membership current as you add specialists, because a stale team silently omits the new role from broadcasts.

### Match model tiers to judgment

Assign model tiers by the judgment the role requires. High-judgment divergent and convergent roles need your strongest reasoning tier, because they frame problems, invent solutions, or reject plausible but weak work. Narrow roles with a tight checklist and a stable format can often run on a faster or lower-cost tier.

Before you save a Worker, verify the provider and model in Paseo. A plausible name that does not exist on the host does not route as you expect. Recheck the tier after real tasks: promote a Worker that keeps missing subtle defects, and move routine work down a tier only when quality stays steady without extra review.

## Build and grow your workforce

To build or revise a roster, follow these steps:

1. List the recurring outcomes that your projects need, without naming Workers yet.
2. Mark each outcome as mainly divergent or convergent.
3. Draft the smallest roster that covers those outcomes, starting from the four-role software core or its non-software equivalent.
4. Write each Worker’s ownership, non-ownership, reviewer or counterpart, and fallback when that counterpart is not assigned.
5. In **Factory Workforce** > **Projects**, assign the roster to each project.
6. Optional: If a project needs a single entry point for new work, in **Factory Workforce** > **Projects**, set one default receiver.
7. Group the Workers into functional teams.

After you run real work through the roster, add, split, or remove a role only when the same friction repeats.

## Next steps

Use the following resources to continue building your workforce:

- Write or sharpen each global role with [Writing Worker definitions](./writing-worker-definitions.md).
- Set up persistent learning with [Memory, dreaming, and skills](./memory-dreaming-and-skills.md).
- Use the [Paseo Factory Worker Design skill](../skills/paseo-factory-worker-design/SKILL.md) to draft or audit a roster with agent help. The skill is in Beta, and its output requires human review and editing before you save it.
- Book Stefanie Hetjens, the plugin author, at [factory.presswow.com](https://factory.presswow.com) to set up a software factory in Paseo for your team or project, so you can run it yourself afterward or have her run it for you.
