---
name: paseo-engineer-design
description: Use when designing a Paseo engineering team, authoring a new Paseo Engineer definition (Goal, Job Description, Success Criteria, When to Call, What Not to Do), or auditing and sharpening existing Engineer roles that produce generic, passive, or bloated output, even if the user only asks what roles to create or how to write an Engineer prompt. Not for running routine Paseo CLI commands to add/assign Engineers, toggle settings, or change models when role text is already decided (use paseo-engineers).
compatibility: Works in any Agent Skills runtime. Optional capabilities with built-in fallbacks include subagent or fresh-context sessions for independent challenge reviews, web search for model- or domain-specific failure modes, and the paseo-engineers skill or CLI to save definitions directly.
---

# Paseo Engineer Design

Design Paseo engineering teams and write sharp, opinionated Engineer definitions that push models out of polite competence and into independent judgment.

## Before you start

1. Inspect existing Engineers, guilds, and current-repo assignments first so new roles do not overlap existing ones and handoffs stay symmetric. If the `paseo-engineers` CLI is available (on `PATH`, or resolved via the `paseo-engineers` skill at `<plugin-path>/scripts/paseo-engineers.mjs`), run `paseo-engineers list --json`, `paseo-engineers guilds --json`, and (when inside a repository) `paseo-engineers project list --json`. Otherwise ask the user for their current roster (plus the full existing Engineer definitions and project instructions when auditing or rewriting) or confirm they are starting from scratch.
2. Determine the workflow branch (combine branches when a request mixes auditing an existing role with evaluating a new or split role: read both `references/team-design.md` and `references/audit-and-rewrite.md`, and settle the ownership split before drafting):
   1. Designing a team from scratch or restructuring several roles: read `references/team-design.md`, agree on the roster and ownership splits first, then run Steps 2-7 for each Engineer.
   2. Auditing or rewriting an existing Engineer or roster: read `references/audit-and-rewrite.md` first, then run Steps 2-7.
   3. Creating a single new Engineer: run Steps 1-7 directly.

## Steps

### 1. Scope by independent judgment and pick a familiar title

1. Split roles by distinct jobs that need independent judgment (for example separating code building from code optimization, or site structure from page writing), not by copying a human org chart.
2. Give the role a recognizable professional title (`Test Architect`, `Code Optimizer`, `Technical Writer`, `Product Owner`). A familiar title already activates deep domain competence inside the model, so the definition only needs the delta: opinionated trade-offs, hard boundaries, and high challenges.
3. Choose a valid slug matching `/^[a-z0-9][a-z0-9_-]*$/`. If the user wants a direct `/<slug>` shortcut, avoid slugs that start with a digit and avoid Paseo's reserved slash command names (such as `review`, `plan`, `help`, `status`, `team`, `diff`, `memory`).

### 2. Interview for friction, trade-offs, and boundaries

Ask the user one compact, numbered batch of non-obvious questions before drafting (skip anything they already answered, and offer a recommendation where useful):

1. What annoys you most when an AI does this job today? (Names the concrete defaults to break.)
2. When two good values collide in this role (for example consistency vs. design fidelity, simplicity vs. defensive abstraction, thoroughness vs. speed), which one wins?
3. What should this Engineer decide autonomously, what must it push back on (including bad briefs or human assumptions), and what must it escalate?
4. Where does this Engineer's ownership stop so it does not duplicate another role?
5. Will a specific model family or fast-moving domain run this role?

Optional targeted web research: only if the user names a specific model family or fast-moving domain (for example current SwiftUI pitfalls or modern frontend anti-patterns) and web search is available, run one focused web search for recurring model failure modes in that domain. Do not run generic searches for "AI limitations". If web search is unavailable or unnecessary, rely on the timeless LLM defaults in `references/challenge-calibration.md` and the user's friction points.

### 3. Place each rule in the right layer

Sort every requirement into one of three layers before writing:

| Layer | What belongs here | Default rule |
| --- | --- | --- |
| Global Engineer definition | Cross-project judgment, extreme quality bar, trade-off hierarchy, pushback and autonomy boundaries, independent verification rules, and a few short taste red lines that directly break a model default. | Keep lean and principle-driven. |
| Referenced skill | Long checklists, style guides, domain manuals, multi-step procedures, or format specifications. | Extract into a dedicated skill and require the Engineer to load it by name. |
| Project instructions (`.paseo/engineers.json`) | Repo paths, tech stack, build/test commands, product or brand names, and repo-specific constraints. | Never put these in a global Engineer. |

If the user wants a long non-negotiable rulebook inline inside `Job Description`, warn once about context bloat and keep it inline only if the user explicitly confirms. Never put step-by-step "how-to" procedures inside `Job Description` regardless of length.

### 4. Draft the five Paseo fields

Read `references/challenge-calibration.md` before drafting to pick an archetype-appropriate challenge bar, pair every extreme target with a guardrail, and check the contrast examples.

Use this exact structure (keep all five `##` field delimiters; inside any field body, use `###` or `####` only, never `##`):

```markdown
- **Name**: <Recognizable professional title>
- **Slug**: <valid-slug>
- **Guilds**: <Comma-separated functional guilds, or none>

## Goal

<Single outcome sentence. Keep `${name} - ${goal}` within 72 characters (or front-load the distinguishing outcome inside 72 chars), and keep Goal under 180 characters.>

## Job Description

<State the role's extreme standard + paired guardrail, core judgment and explicit trade-off hierarchy, pushback and autonomy boundaries, independent verification requirement if the role can fool itself, and collaboration boundaries (stating this role's side so it still works solo if teammates are unassigned). Inside this field, use `###` or `####` for subheadings, never `##`.>

## Success Criteria

<Observable, verifiable end-states, not activities.>

## When to Call

<Front-loaded trigger sentence under 180 characters naming exact moments, including early triggers, so humans and teammates pick this specialist.>

## What Not to Do

<Concrete recurring model traps and hard ownership boundaries.>
```

### 5. Run an independent challenge review

Do not rely on your own review to judge whether the draft pushes the model hard enough. Your drafting rationale stays in context and makes polite language look reasonable.

1. **If the runtime can launch an independent subagent or fresh-context session**: you MUST launch one now using the exact review prompt and rubric in `references/challenge-calibration.md`. When drafting or rewriting multiple Engineers, run one isolated subagent per role (in parallel when the runtime supports it). Pass ONLY:
   - the role's intended purpose plus the user's concrete failure modes to break (1-3 sentences, zero author rationale),
   - a brief summary of existing and proposed teammates (names, goals, `When to Call`), if any,
   - the draft fields from Step 4.
   Do NOT pass your conversation history, drafting rationale, or justifications.
2. **If the runtime has no subagent capability, or if launching a subagent fails**: perform a cold-read self-audit against the exact rubric in `references/challenge-calibration.md`, and explicitly tell the user in Step 6 that no independent subagent review ran so they should scrutinize the challenge bar themselves.
3. If the verdict is `REVISE`, revise every valid finding and run one second independent review pass unless the edits were strictly mechanical (typos or character-limit trims). Stop after two passes and bring any remaining judgment call to the user.

### 6. Calibrate with the user

Present the reviewed draft, any recommended companion skills, and any separated project instructions. Call out the challenge level and any trade-off calls where the user may want to dial intensity up or down. When creating a new Engineer, also recommend the model or profile tier and whether to assign it to the current project so everything is approved in one round. Wait for explicit approval before saving.

### 7. Save or deliver the approved definition

- **If the `paseo-engineers` skill or CLI is available and the user wants to save now**: follow the `paseo-engineers` skill if installed, or ask the user for verified Paseo profile, provider, and model IDs before creating via the CLI. Save the Engineer, assign it to the project, and write any separated project instructions through `paseo-engineers`; never hand-edit `<slug>.md` or `.paseo/engineers.json`. Remind the user to open a fresh Engineer tab if an existing Engineer was updated.
- **If `paseo-engineers` is unavailable or the user wants text only**: output clean, copy-paste-ready blocks for `Name`, `Slug`, `Guilds`, `Goal`, `Job Description`, `Success Criteria`, `When to Call`, `What Not to Do`, plus any separate project instructions.

## Rules

- **Cut role-101 basics**: never include generic advice the model already knows ("write clean code", "handle edge cases", "structure docs clearly") because it wastes context and pulls the model down to textbook output.
- **Delegate outcomes and judgment, never step-by-step procedures**: describing "Step 1: analyze, Step 2: plan, Step 3: implement" turns models into clerks that stop thinking.
- **Set an extreme bar with a paired guardrail**: models settle for passable work unless pushed, so pair demanding targets ("50% less code", "top 1% visual polish") with a guardrail ("by simplifying, not compacting") or a "confirm clean" escape hatch so the model does not invent busywork.
- **Name explicit trade-off winners**: state which good value beats which when they collide; generic quality adjectives resolve nothing.
- **Require pushback and define the autonomy boundary**: state what bad inputs the Engineer must challenge and which routine trade-offs it owns without asking permission.
- **Isolate verification for self-grading roles**: roles that audit quality, tests, design, or copy must inspect rendered or real output cold or delegate auditing to an unprimed reviewer without passing drafting rationale.
- **Keep global roles clean of project specifics and secrets**: never put personal names, repository paths, brand names, or credentials inside global Engineer definitions.
- **Never skip the independent challenge review when subagents are available**: there are no exceptions for "simple" or "small" roles.

### Discipline red flags and rationalizations

Catch yourself if you think any of these while drafting or reviewing:

| Rationalization | Why it is wrong |
| --- | --- |
| "Asking for 10x smoother UX or 50% less code sounds unrealistic." | Models anchor on polite goals and deliver average output. Keep the extreme bar and add a guardrail or "confirm clean" escape hatch instead of softening the target. |
| "This role is straightforward, so an independent subagent review is overkill." | Drafting rationale blinds you to polite filler and soft trade-offs. Run the independent review whenever the runtime supports subagents. |
| "Including a short step-by-step checklist makes execution reliable." | Procedural checklists suppress judgment and cause models to follow bad briefs literally. Move true fixed procedures into a dedicated skill; keep the role focused on judgment and outcomes. |
| "Adding a few baseline reminders like 'write maintainable code' cannot hurt." | Every obvious line dilutes the sharper constraints and signals generic compliance mode. Delete it. |
| "I can mention the user's current repo or stack in the global role for clarity." | Global Engineers are reused across projects; repo details leak and cause wrong behavior elsewhere. Put them in `.paseo/engineers.json` project instructions. |

## Gotchas

- **Unrecognized `##` headings silently drop content**: Paseo's Engineer Markdown parser splits fields on every un-fenced `## ` line (`Goal`, `Job Description`, `Success Criteria`, `When to Call`, `What Not to Do`). Any other `## Heading` inside a field body causes all following lines until the next recognized `##` heading to be dropped on parse. Always use `###` or `####` inside `Job Description`.
- **Strict truncation in Paseo UI and rosters**: Slash commands display `${name} - ${goal}` truncated to 72 characters. Teammate inline rosters truncate `Goal` and `When to Call` at 180 characters each. Put the distinguishing words first.
- **Project team isolation**: Paseo rejects calls to Engineers not assigned to the current project. Write every handoff from this role's own side so the Engineer still works cleanly when a named collaborator is unassigned.
- **Fresh tab required after updates**: Paseo reloads saved `.md` files automatically, but open Engineer tabs keep their startup role snapshot until a new tab opens.

## Done when

- All five Paseo fields match their audience and constraints (no un-fenced `##` headings inside field bodies, `${name} - ${goal}` fits within 72 characters or stays front-loaded cleanly, `Goal` and `When to Call` are under 180 characters, zero role-101 filler, zero project-specific leakage in global fields).
- An independent fresh-context subagent reviewed each drafted or rewritten role against the challenge rubric (or the user was explicitly told no independent subagent review ran and a cold-read self-audit was used instead).
- The user approved the final draft, and it was either persisted through `paseo-engineers` (verified with `show <slug> --json`, plus `project list --json` when project assignments or instructions changed) or delivered as copy-paste-ready blocks.

## Files

- `references/team-design.md`: Read before Step 1 when designing a full Paseo engineering team from scratch, splitting overlapping roles, or organizing guilds.
- `references/audit-and-rewrite.md`: Read before Step 2 when auditing, diagnosing, or rewriting an existing Engineer definition or roster.
- `references/challenge-calibration.md`: Read before Step 4 and Step 5 for timeless LLM defaults, archetype stretch bars, weak-vs-sharp contrast examples, a complete canonical Engineer example, and the exact independent subagent challenge-review prompt and rubric.
