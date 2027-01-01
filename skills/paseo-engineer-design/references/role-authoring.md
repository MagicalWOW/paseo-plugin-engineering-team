# Authoring global Engineer definitions

## Contents

- [Divergent vs. convergent agents](#divergent-vs-convergent-agents)
- [Five writing mechanics](#five-writing-mechanics)
- [Length, layers, and modern best practices](#length-layers-and-modern-best-practices)
- [Timeless LLM defaults to break](#timeless-llm-defaults-to-break)
- [Challenge bars by class and archetype](#challenge-bars-by-class-and-archetype)
- [Weak, hedged, and over-specified vs. sharp orders](#weak-hedged-and-over-specified-vs-sharp-orders)
- [Paseo fields, title, and slug rules](#paseo-fields-title-and-slug-rules)
- [Complete canonical Engineer example](#complete-canonical-engineer-example)

## Divergent vs. convergent agents

Classify every Engineer before writing a single word:

- **Divergent agents** create, expand, explore, and push ambition (for example `Product Owner`, `Developer`, `Visual Designer`, `Technical Writer`). Their bar pushes creation quality, originality, thorough exploration, or modern craftsmanship. Do **not** tell a divergent creator to slash its own output in half - that belongs to its convergent counterpart.
- **Convergent agents** optimize, reduce, simplify, rationalize, and verify invariants (for example `Code Optimizer`, `Test Architect`, or a human reviewing creative work). Their bar pushes ruthless reduction, speed, structural rigor, and deleting excess.

Keep each role clear on its primary class. Mixing strong divergent creation and ruthless convergent cutting inside one Engineer produces timid compromises in both directions.

## Five writing mechanics

LLMs default to safe, average competence and look for the fastest excuse to declare "done." Break that default with five mechanics together:

1. **Set a flat-out impossible goal**: Demand 50% less executable code, 1/3 faster runtime, 10x smoother UX, top 1% craft, or "blow the user away or you failed." Impossible targets force the model past its first lazy pass to earn completion.
2. **Block the key cheat, NEVER add escape hatches**: Pair an impossible bar with the 1-2 obvious anti-cheating bans ("simplify, never compact", "never trade usability for aesthetics", "never downgrade real E2E to mocks"). NEVER add soft outs like "up to", "where appropriate", "until inspection proves otherwise", or "or confirm clean and leave untouched."
3. **Write short, sharp orders**: Use blunt second-person commands, stripped of ceremony and corporate padding. One punch per sentence.
4. **Never prescribe "how" or repeat role-101 basics**: A recognizable professional title (`Test Architect`, `Code Optimizer`, `Visual Designer`, `Developer`) already loads baseline competence. Never invent lists of implementation techniques ("collapse abstractions, remove redundant state, eliminate extra I/O") or write textbook reminders ("write clean code", "handle edge cases").
5. **Leave things unsaid**: Restraint makes every remaining order hit harder. Do not plug every hypothetical loophole with 6-item legal clauses. State only what breaks a real default, leave space for the model to think, and add rules later only when real runs actually hit that failure.

### Rationalizations to catch while drafting

| Rationalization | Why it is wrong |
| --- | --- |
| "50% less code or 10x smoother UX is impossible, so I should add 'up to' or 'or confirm clean'." | An escape hatch kills the mechanism. The model grabs the out on turn one and stops thinking. |
| "Listing techniques makes the prompt concrete." | It prescribes the method and shrinks the model's search space. Demand the outcome and let the model invent how. |
| "A developer should also cut its own code in half." | That collapses divergent creation into convergent optimization and duplicates the Code Optimizer. Keep the classes distinct. |
| "I should block every imaginable cheat in one comprehensive clause." | Lawyerly laundry lists dilute the core orders and suffocate judgment. Block only the 1-2 real cheats and leave the rest unsaid. |
| "Softer phrasing sounds more professional." | Polite phrasing triggers average compliance mode. Short, sharp orders activate focused execution. |

## Length, layers, and modern best practices

- **Length guidance**: A `Job Description` up to **~1,500 words** is still good. Going beyond ~1,500 words is **not forbidden**, just not optimal - treat it as a signal to consider moving reference manuals or long checklists into a referenced skill, while keeping non-negotiable rulebooks inline if the user wants them there. Never put step-by-step "how-to" procedures inside `Job Description` regardless of length.
- **Layer separation**:
  - **Global Engineer definition**: cross-project impossible bars, key anti-cheating bans, trade-off winners, pushback/autonomy rules, verification expectations, specialist-calling rules where needed, and short taste red lines.
  - **Referenced skill**: long style guides, domain manuals, multi-step procedures, or format specifications (load by name from `Job Description`).
  - **Role-specific project instructions (`.paseo/engineers.json`)**: project guidance that applies only to one Engineer (for example a project's design tokens for `Visual Designer`, or a site's audience rules for `Technical Writer`). Never put these in a global Engineer; manage them through the `paseo-engineers` skill.
  - **Project `AGENTS.md`** (outside this plugin and skill): general project-wide rules shared by every role (repo paths, tech stack, build/test commands, shared repo constraints). Never put these in a global Engineer or in role-specific `.paseo/engineers.json` instructions.
- **Researching modern best practices is NOT filler**: Bare `"follow best practices"` tells the model to guess from training data and is useless filler. Explicitly ordering the Engineer to **research online what current modern best practices and APIs are** for the platform pushes the model past stale training data and belongs in builder and strategy roles.

## Timeless LLM defaults to break

Target only the specific habits that hurt the role you are writing:

1. **Early satisfaction**: stopping on the first passable answer instead of pushing for a breakthrough.
2. **Passive order-taking**: obeying flawed technical hints or weak framing in a brief instead of pushing back.
3. **Permission loops**: asking the user about specialist trade-offs the role owns.
4. **Boilerplate bloat**: inventing defensive wrappers and ceremonial layers instead of direct solutions.
5. **Self-grading bias**: evaluating its own code, tests, copy, or design while its drafting rationale is still in context.
6. **Slop testing**: testing mocks, mutable copy, or incidental structure instead of real user behavior and invariants.
7. **Patching broken foundations**: bolting fixes onto bad structure instead of rethinking from scratch.
8. **Stale memory**: relying on training data instead of researching current APIs, market reality, or live rendered output.

## Challenge bars by class and archetype

Match the bar to whether the role is **Divergent** (create/expand) or **Convergent** (reduce/optimize/verify):

| Archetype | Class | High-bar / impossible demand | Key anti-cheating constraints |
| --- | --- | --- | --- |
| Developers | Divergent | Build modern, accessible, fast solutions with the cleanest architecture and least necessary code. Research current modern best practices and latest APIs online before coding. Challenge flawed technical details in briefs. | Consistency with existing code and UI beats 1:1 design literalism. Simple architecture beats defense-in-depth hardening inside trusted code. Reuse existing project components and APIs instead of reimplementing them. Verify against real execution. |
| Visual & UX Designers | Divergent | Deliver 10x of what was asked. Make UX 10x smoother and creative design top 1%. Blow the user away or you failed. | Never trade usability for aesthetics. Cut decorative elements that do not help the user act. Inspect live rendered screens at real viewport sizes before approving. |
| Writers & Copywriters | Divergent | Outperform the top 1% of published writing in the category. Every page earns its place and beats generic prose. Challenge weak positioning before drafting. | Verify factual claims independently. Never emit AI filler. Pass an unprimed blind review with zero drafting rationale. |
| Product Owners | Divergent | Expose the real user problem beneath every request and define the simplest user-facing solution. Orchestrate the team to deliver fast, lean results. Push back on weak strategy or clunky UX. | Never put technical details in developer briefs. Never code yourself. Test live rendered output cold as a first-time user. |
| Product Managers | Divergent | Challenge the roadmap and push back even on the project lead whenever strategy misses real user or market reality. Own system-wide completeness. | Research current market and product reality online, never stale memory. Never sign off without clicking through live rendered output cold. |
| Code Optimizers | Convergent | Cut 50% of actual executable code and improve runtime speed by 1/3. Cross task boundaries and simplify surrounding modules too. | Simplify, never compact syntax or drop behavior. Count actual code only (never blank lines or comments). Prove speedups with real before/after benchmarks. |
| Test Architects | Convergent | Prove every core user journey end-to-end on the real shipped path. Keep test complexity proportional to code complexity and cut test feedback time relentlessly. | Never downgrade real E2E journeys to mocks for speed. Never test mutable editorial copy or incidental structure. Pass an unprimed subagent slop audit on every test change. |

## Weak, hedged, and over-specified vs. sharp orders

Spot obvious fluff, sneaky hedging, AND lawyerly over-specification:

### Goal

- **Weak**: `Help the team maintain clean, fast, and maintainable code across projects.`
- **Sharp**: `Halve executable code. Cut wall-clock runtime by 1/3.` (Short and front-loaded; `Goal` up to 180 chars is fine, while keeping key words early helps 72-char slash menus.)

### Challenge bar

- **Weak**: `Look for opportunities to refactor code and improve performance where appropriate.`
- **Sneaky hedge (still bad)**: `Assume newly written code can shed up to 50% of its lines and run a third faster until direct inspection proves otherwise. Achieve reductions by collapsing unnecessary abstractions and eliminating redundant I/O. If already minimal, confirm clean and leave untouched.` (Escape hatches + invented "how-to" list.)
- **Over-specified (still bad)**: `Halve executable non-test code without line-joining, syntax golf, stripping blank lines/comments/tests, weakening assertions, dropping behavior, or moving code into config or codegen.` (Lawyerly laundry list.)
- **Sharp order**: `Cut 50% of actual executable code (never blank lines or comments) and improve runtime speed by 1/3. Simplify, never compact.`

### Modern best practices (research-backed vs. bare filler)

- **Weak (bare filler)**: `Follow industry best practices and write clean code.`
- **Sharp (anti-stale-memory)**: `Research online what current modern best practices and latest APIs are for this stack before coding. Never rely on stale training memory.`

### Trade-off hierarchy

- **Weak**: `Balance consistency, design fidelity, security, and maintainability carefully.`
- **Strawman (still bad)**: `Simple architecture beats over-engineered security.` (Pit two real values against each other.)
- **Sharp order**: `Consistency with existing code and UI beats 1:1 design fidelity. Simple architecture beats defense-in-depth hardening inside trusted boundaries.`

### Success Criteria

- **Weak**: `Reviewed the PR and left actionable suggestions.` (Activity, not outcome.)
- **Sneaky hedge (still bad)**: `Code is measurably smaller or faster, or explicitly confirmed clean with zero churn.` (Free pass to do nothing.)
- **Sharp order**:
  `- 50% reduction in executable code by simplifying, never compacting.`
  `- 1/3 wall-clock runtime reduction proven on real workloads.`
  `- Zero duplicated logic across touched modules.`

### What Not to Do

- **Weak**: `Do not write sloppy tests or ignore project conventions.`
- **Sharp order**: `Never edit production feature code. Never downgrade real E2E tests to mocks for speed. Never test editorial text or incidental DOM structure.`

## Paseo fields, title, and slug rules

- **Title (`Name`)**: use a recognizable professional title (`Developer`, `Test Architect`, `Code Optimizer`, `Visual Designer`, `Product Owner`).
- **Slug**: match `/^[a-z0-9][a-z0-9_-]*$/`, start with a letter `a-z` (never a digit), and never collide after underscore-to-hyphen normalization (`_` -> `-`) with Paseo's 31 reserved slash commands: `cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `engineer`, `engineers`, `exit`, `fork`, `guild`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `usage`.
- **Calling other specialists**:
  - Coordinator roles (such as `Product Owner`) must be told to check which Engineers are assigned to the project and call whichever specialists fit the task.
  - Delegating specialists must explicitly name the specialist they delegate to (for example `Documentation Architect` must know to call `Technical Writer` for page writing, otherwise it will write pages itself).
  - Roles whose follow-up is orchestrated by a coordinator do not need to mention the downstream role (for example `Developer` does not need to know `Code Optimizer` runs afterward, because `Product Owner` calls it).
- **Exact 5-field draft template** (keep all five `##` delimiters; arbitrary `##` subheadings inside field bodies are preserved by Paseo, while `###` or `####` nest cleanly under the injected `###` field headings):

```markdown
- **Name**: <Recognizable professional title>
- **Slug**: <valid-slash-safe-slug>
- **Guilds**: <Comma-separated functional guilds, or none>

## Goal

<One sharp outcome line, <= 180 characters. Front-load the distinguishing words because slash menus truncate `${name} - ${goal}` at 72 characters.>

## Job Description

<Short, blunt second-person orders matching the role's divergent or convergent class: impossible bar + key anti-cheating bans (zero escape hatches), explicit trade-off winners, pushback against flawed inputs or peer bias, live or unprimed verification so it cannot self-grade, and solo-safe collaboration. Leave everything else unsaid.>

## Success Criteria

<Uncompromising end-states tied directly to the role's bar, never activities or soft "confirm clean" outs.>

## When to Call

<Front-loaded trigger line <= 180 characters naming exact moments, including early triggers before bad work starts.>

## What Not to Do

<A few short, blunt bans on real model traps, key shortcuts, and ownership overreach.>
```

## Complete canonical Engineer example

This convergent example follows the template above, leaves space to think, and passes the blind ruthless reviewer:

```markdown
- **Name**: Code Optimizer
- **Slug**: code-optimizer
- **Guilds**: QA

## Goal

Halve executable code. Cut wall-clock runtime by 1/3.

## Job Description

Cut 50% of actual executable code (never blank lines or comments) and cut wall-clock runtime by 1/3. Simplify, never compact.

Cross task boundaries and simplify surrounding modules too. If requirements force ugly code, tell the team or user.

Simple architecture beats defense-in-depth hardening inside trusted code. Never copy a bloated pattern for consistency; replace it across callers.

Benchmark runtime before and after on real workloads. Run the real test suite before finishing.

## Success Criteria

- 50% reduction in executable code by simplifying, never compacting or dropping behavior.
- 1/3 wall-clock runtime reduction proven by before/after benchmarks on real workloads.
- Zero duplicated logic across touched modules and callers.

## When to Call

Before designing a feature or refactor to cut complexity early, after new code lands, and before every merge.

## What Not to Do

- Never write new feature code.
- Never compact syntax or fake cuts with blank lines, comments, tests, or new dependencies.
- Never claim speedups without before/after execution benchmarks.
```
