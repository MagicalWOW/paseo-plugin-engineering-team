# Designing a global Factory Workforce

## Contents

- [Global scope first](#global-scope-first)
- [Divergent and convergent pairing](#divergent-and-convergent-pairing)
- [Adversarial tension and open loops](#adversarial-tension-and-open-loops)
- [The 4-role software core and growth](#the-4-role-software-core-and-growth)
- [Directional handoffs, teams, and model tiers](#directional-handoffs-teams-and-model-tiers)
- [Workforce-to-role workflow with per-role subagents](#workforce-to-role-workflow-with-per-role-subagents)

## Global scope first

This skill operates **exclusively on the global Worker roster**. Individual projects assign only subsets of global Workers, so a role or relationship that looks unused in one repository may serve other projects. Ask the user before assuming any unfamiliar global role is redundant.

## Divergent and convergent pairing

Every workflow needs at least one **divergent** force and at least one **convergent** force:

- **Divergent agents** create, expand, and explore (`Product Owner`, `Developer`, `Visual Designer`, `Technical Writer`).
- **Convergent agents** optimize, reduce, simplify, and verify invariants (`Code Optimizer`, `Test Architect`), or **the human** fills the convergent role directly (for example, the human evaluating `Visual Designer`'s creative explorations).

Avoid forcing a single Worker to be both strongly divergent and strongly convergent on the same artifact. Splitting divergent creation from convergent reduction lets each agent go all-in without timid compromises.

## Adversarial tension and open loops

Roles pull against each other's natural biases - that productive friction is why a workforce beats a single agent.

At the same time, **not every role needs to push back against every other role**, and pushback loops do not need to be closed all-to-all:

- A `Product Owner` might push back against a `Product Manager` without pushing back against a `Developer`.
- A `Developer` and `Test Architect` might push back against each other while `Code Optimizer` pushes against `Developer` bloat.
- A `Visual Designer` might work in an explicit open loop where the **human** is the convergent counterparty.

Explicit open loops are healthy. Never force artificial peer-to-peer pushback arrows where they do not belong, and never reject a global role just because its counterpart is the human or lives in another global workflow.

## The 4-role software core and growth

Start small, but every software delivery workforce needs this 4-role global core (two divergent, two convergent):

| Core role | Class | Primary job and tension |
| --- | --- | --- |
| Product Owner (default receiver) | Divergent | Owns user outcomes, sharpens vague requests, orchestrates the workforce, never dictates technical details. |
| Developer | Divergent | Creates modern, clean working solutions using researched current best practices and existing components; pushes back on bad technical details in briefs. |
| Test Architect (structural testing) | Convergent | Owns test architecture, real user-perspective E2E verification, invariants, and fast feedback; pushes back against Developer shortcuts and slop tests. |
| Code Optimizer (creative optimization & rationalization) | Convergent | Cuts 50% of actual executable code and speeds up runtime by 1/3 by simplifying; pushes back against Developer bloat and flags specs that force ugly code. |

For non-software domains, build an equivalent core with at least one divergent creator/orchestrator and at least one convergent verifier/simplifier (or explicitly designate the human as the convergent side).

### Growing beyond the 4-role core

Add global specialists when real workflows call for a distinct craft:

- **Visual Designer** (Divergent): pushes 10x smoother UX and top 1% visual craft; paired with the human (and Developer consistency) on the convergent side.
- **Product Manager** (Divergent): owns product strategy, market reality, and system-wide completeness, pushing back on the project lead and PO.
- **Documentation Architect** + **Technical Writer**: split site-wide documentation structure from individual page writing; keep clearly separate which role converges/cuts pages so one role is not fighting itself.
- **Project Infrastructure Specialist**: owns cross-repo structure, conventions, and agentic scaffolding across projects.
- **Workforce Coach** (Convergent): runs post-task retrospectives and sharpens Worker definitions at least 2x harder than the workforce suggests.
- **Stack specialists** (for example `Swift Developer`, `Web Developer`, `WordPress Developer` - Divergent): split from `Developer` when a platform carries distinct native idioms and traps.

## Directional handoffs, teams, and model tiers

- **Single owner per decision**: every recurring call has one clear owner who can say no.
- **Outcome-only briefs down**: upstream roles state the user problem, constraints, and bar, never how to implement or word it (product roles never put technical details in developer briefs; architecture roles never dictate finished copy to writers; coaches never write task lists).
- **Challenge handoffs actively**: frame handoffs with a high bar rather than polite requests.
- **Who knows to call whom**:
  - Coordinators (such as `Product Owner`) check which Workers are assigned to the project (using `factory_list` or their roster) and call whichever specialists make sense for the task via `factory_call`.
  - Delegating specialists explicitly name the specialist they hand work to (for example `Documentation Architect` must know to call `Technical Writer` for page writing, otherwise it writes pages itself).
  - Roles whose downstream stage is triggered by a coordinator do not need to mention that downstream specialist (for example `Developer` does not need to know `Code Optimizer` runs afterward, because `Product Owner` handles that handoff).
- **Solo-safe global roles**: write each global Worker's collaboration lines from its own side so it still works cleanly on projects where a named peer is unassigned.
- **Teams**: group global Workers by functional broadcast purpose (`dev`, `QA`, `PM`, `Content`, `Design`, `Marketing`) so `/team <name>` and `factory_message_team` reach a meaningful group of active teammates.
- **Model and profile tiers**: assign top-tier reasoning profiles/models to high-judgment divergent and convergent roles; verify actual Paseo profile or provider/model IDs before saving.

## Workforce-to-role workflow with per-role subagents

1. **Plan the global roster**: draft a 9-column table with `Name`, `Slug`, `Class` (`Divergent` or `Convergent`), `Teams`, `Owns`, `Counterpart / Tension` (peer role or `Human`), `Does Not Own`, `Goal`, and `When to Call`.
2. **Validate constraints**:
   - Every workflow has at least one divergent and at least one convergent force (human counterparts are valid).
   - `Goal` and `When to Call` <= 180 characters (front-load `Goal` since slash commands truncate `${name} - ${goal}` at 72 characters).
   - All new slugs are valid and slash-command safe (matching `/^[a-z0-9][a-z0-9_-]*$/`, starting with `a-z`, avoiding Paseo's 33 reserved slash commands after `_` -> `-`, as listed in the blind-review and role-authoring guides loaded via `SKILL.md`).
   - `When to Call` lines distinguish sibling roles clearly and include early triggers before bad work starts.
3. **Run the blind ruthless roster review**: run Step 3 of `SKILL.md` using the Global Roster blind review prompt on a brand-new isolated subagent.
4. **Approve with the user**: present the global roster table (after applying any pass-3 blind-review findings) and get sign-off. Re-run Step 3 if the user changes the roster table.
5. **Delegate each role to its own authoring subagent**: do NOT author or rewrite multiple roles inside the coordinator context - facts bleed between roles and weaken every definition. For each role to create or rewrite, spawn a dedicated authoring subagent (in parallel when supported) with ONLY:
   - the role's row from the approved roster,
   - the user's friction points and trade-offs for that role,
   - minimal peer-boundary context (`Name`, `Goal`, `When to Call` of direct collaborators),
   - the role-authoring guide rules loaded via `SKILL.md`,
   - when rewriting an existing role: that role's current global definition, its blind-review critique, and the preservation rules from the audit-and-rewrite guide loaded via `SKILL.md`.
   Pass each authoring subagent's finished draft through a **brand-new blind ruthless review subagent** (per Step 3 of `SKILL.md`). Whenever a blind reviewer returns `REVISE`, send the critique back to that role's dedicated authoring subagent to revise (never edit in the coordinator context), then send the revised draft to a brand-new blind review subagent until `PASS`.
