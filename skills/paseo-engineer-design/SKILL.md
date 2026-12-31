---
name: paseo-engineer-design
description: Use when designing a Paseo engineering team, authoring a new Paseo Engineer definition (Goal, Job Description, Success Criteria, When to Call, What Not to Do), or auditing and sharpening existing Engineer roles that produce generic, passive, or bloated output, even if the user only asks what roles to create or how to write an Engineer prompt. Not for running routine Paseo CLI commands to add/assign Engineers, toggle settings, or change models when role text is already decided (use paseo-engineers).
compatibility: Works in any Agent Skills runtime. Optional capabilities with built-in fallbacks include subagent or fresh-context sessions for independent challenge reviews, web search for model- or domain-specific failure modes, and the paseo-engineers skill or CLI to save definitions directly.
---

# Paseo Engineer Design

Design adversarial Paseo engineering teams and write sharp, demanding Engineer definitions that force models past polite competence.

## Before you start

1. Inspect existing Engineers, guilds, and current-repo assignments first so new roles do not overlap existing ones and handoffs stay directional (outcome-only down, pushback up) and non-overlapping. If the `paseo-engineers` CLI is available (on `PATH`, or resolved via the `paseo-engineers` skill at `<plugin-path>/scripts/paseo-engineers.mjs`), run `paseo-engineers list --json`, `paseo-engineers guilds --json`, and (when inside a repository) `paseo-engineers project list --json`. Otherwise ask the user for their current roster (plus the full existing Engineer definitions and project instructions when auditing or rewriting) or confirm they are starting from scratch.
2. Determine the workflow branch (combine branches when a request mixes auditing an existing role with evaluating a new or split role, or when auditing a full roster: read both `references/team-design.md` and `references/audit-and-rewrite.md`, and settle the ownership split and blind roster review before drafting):
   1. Designing a team from scratch or restructuring several roles: read `references/team-design.md`, pass the blind roster review and get roster sign-off first, then run Steps 2-7 for each Engineer.
   2. Auditing or rewriting a single existing Engineer: read `references/audit-and-rewrite.md` first, then run Steps 2-7.
   3. Creating a single new Engineer: run Steps 1-7 directly.

## Steps

### 1. Scope by adversarial tension and pick a familiar title

1. Split roles so they play against each other (Product Owner vs. Developer vs. Test Architect vs. Code Optimizer), not by copying a human org chart. Every role must pull against another role's bias and have a peer pulling back against its own.
2. Give the role a recognizable professional title (`Test Architect`, `Code Optimizer`, `Visual Designer`, `Product Owner`). The title already activates baseline domain competence inside the model, so cut all role-101 basics. Write only the delta: impossible goals, anti-cheating constraints, trade-off winners, and hard boundaries.
3. Choose a valid, slash-command-safe slug: match `/^[a-z0-9][a-z0-9_-]*$/`, start with a letter `a-z` (never a digit), and never collide after underscore-to-hyphen normalization (`_` -> `-`) with Paseo's 31 reserved slash commands (`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `engineer`, `engineers`, `exit`, `fork`, `guild`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `usage`).

### 2. Interview for friction, trade-offs, and boundaries

Ask the user one compact, numbered batch of non-obvious questions before drafting (skip anything they already answered). State a blunt recommendation for every question:

1. What annoys you most when an AI does this job today? (Names the concrete defaults to break.)
2. When two good values collide in this role (for example consistency vs. 1:1 design fidelity, simplicity vs. defense-in-depth hardening inside trusted boundaries, real E2E coverage vs. speed), which one wins?
3. What does this Engineer decide autonomously, what must it push back on (including bad briefs, requirements, and human assumptions), and what must it escalate?
4. Which other roles does this Engineer play against, and where does its ownership stop?
5. Will a specific model family or fast-moving domain run this role?

If the user names a fast-moving domain or specific model family and web search is available, run one search for its concrete failure modes. Otherwise skip search and use `references/challenge-calibration.md`.

### 3. Place each rule in the right layer

Sort every requirement into one of three layers before writing:

| Layer | What belongs here | Default rule |
| --- | --- | --- |
| Global Engineer definition | Cross-project impossible goals, anti-cheating constraints, trade-off winners, pushback and autonomy boundaries, verification rules, and short taste red lines. | Keep `Job Description` lean, blunt, and under 300 words. |
| Referenced skill | Multi-item checklists, style guides, domain manuals, multi-step procedures, or format specifications. | Extract into a dedicated skill and require the Engineer to load it by name. |
| Project instructions (`.paseo/engineers.json`) | Repo paths, tech stack, build/test commands, product or brand names, and repo-specific constraints. | Never put these in a global Engineer. |

Do not inline multi-item checklists, style guides, or manuals inside `Job Description`. Extract them into a referenced skill; keep a non-negotiable rulebook inline only if the user explicitly overrides after a direct warning about context bloat. Never put step-by-step "how-to" procedures inside `Job Description` regardless of length.

### 4. Draft the five Paseo fields as short, sharp orders

Read `references/challenge-calibration.md` before drafting. Set an impossible goal the model cannot satisfy on a first or second pass (50% less executable code, 1/3 faster wall-clock runtime, 10x smoother UX, top 1% craft), pair it ONLY with the 1-2 key anti-cheating bans (zero escape hatches), and write short, blunt second-person orders. Practice restraint: leave room for the model to think, and never turn a role into a legal contract plugging every hypothetical loophole.

Use this exact structure (keep all five `##` field delimiters; inside any field body, use `###` or `####` only, never `##`):

```markdown
- **Name**: <Recognizable professional title>
- **Slug**: <valid-slash-safe-slug>
- **Guilds**: <Comma-separated functional guilds, or none>

## Goal

<One sharp outcome line. Hard ceiling: `${name} - ${goal}` <= 72 characters.>

## Job Description

<Short, blunt second-person orders: the impossible bar + key anti-cheating bans (zero escape hatches), explicit trade-off winners, pushback against bad briefs or peers, live verification so the role cannot self-grade, and solo-safe collaboration. Leave everything else unsaid. Never tell the model HOW to solve problems. Inside any field body, use `###` or `####` only, never `##`.>

## Success Criteria

<Uncompromising end-states tied directly to the impossible bar, never activities or soft "confirm clean" outs.>

## When to Call

<Front-loaded trigger line <= 180 characters naming exact moments, including early triggers before bad work starts, clearly separated from teammates.>

## What Not to Do

<A few short, blunt bans on real model traps, key shortcuts, and ownership overreach.>
```

### 5. Run a blind, ruthless review subagent

You will unconsciously hedge your own drafts and rationalize polite phrasing as "reasonable". Never trust your own judgment on whether a draft is sharp enough.

1. **If the runtime can launch an independent subagent or fresh-context session**: launch a **brand-new isolated subagent** using the verbatim prompt in `references/challenge-calibration.md` with **ZERO** added preamble, notes, pass numbers, backstory, intended purpose, prior critiques, or justifications. Paste **ONLY** the raw draft fields (`Name`, `Slug`, `Goal`, `Job Description`, `Success Criteria`, `When to Call`, `What Not to Do`). When drafting or rewriting multiple Engineers, run one isolated subagent per role (in parallel when supported). The reviewer does not need to understand the context; understanding makes reviewers sympathetic and soft.
2. **If launching a subagent fails**: retry once. If the runtime has no subagent capability or fails twice, run the rubric in `references/challenge-calibration.md` as a self-audit AND put a blunt banner at the top of Step 6 stating `UNVERIFIED BY BLIND REVIEWER` plus the exact failure reason.
3. **On `REVISE` (or any review that lists flaws or omits an explicit `Verdict: PASS`)**: fix EVERY flagged flaw across all rubric categories and launch a brand-new blind subagent with ZERO prior pass context until it returns `PASS` (max 3 passes). If pass 3 still returns `REVISE`, paste the reviewer's **verbatim, unedited** critique alongside the draft in Step 6 - never paraphrase or defend it.

### 6. Calibrate with the user

Report the blind reviewer verdict (plus any `UNVERIFIED BY BLIND REVIEWER` banner or verbatim pass-3 critique), present the reviewed draft, any companion skills, and any separated project instructions. State the impossible targets and trade-off winners plainly. When creating a new Engineer, propose the model or profile tier and project assignment in the same round. Wait for explicit approval before saving. If the user asks for any edits to `Name`, `Slug`, `Goal`, `Job Description`, `Success Criteria`, `When to Call`, or `What Not to Do`, re-run Step 5 on the revised draft before saving unless the user explicitly insists on a specific override after a direct warning.

### 7. Save or deliver the approved definition

- **If the `paseo-engineers` skill or CLI is available and the user wants to save now**: follow the `paseo-engineers` skill if installed, or ask the user for verified Paseo profile, provider, and model IDs before creating via the CLI. Save the Engineer, assign it to the project, and write any separated project instructions through `paseo-engineers`; never hand-edit `<slug>.md` or `.paseo/engineers.json`. Verify the saved state with `paseo-engineers show <slug> --json` (and `paseo-engineers project list --json` whenever project assignments or instructions changed). Remind the user to open a fresh Engineer tab if an existing Engineer was updated.
- **If `paseo-engineers` is unavailable or the user wants text only**: output clean, copy-paste-ready blocks for `Name`, `Slug`, `Guilds`, `Goal`, `Job Description`, `Success Criteria`, `When to Call`, `What Not to Do`, plus any separate project instructions.

## Rules

- **Ban self-grading across all roles**: every role that claims completion must verify against real executed/rendered output or an unprimed reviewer with zero drafting rationale.
- **Keep global roles free of project specifics and secrets**: never put personal names, repository paths, brand names, or credentials inside global Engineer definitions.
- **Never skip the blind ruthless review when subagents are available**: there are no exceptions for "simple" roles, "small" edits, or team rosters.

### Discipline red flags and rationalizations

Catch yourself if you think any of these while drafting or reviewing:

| Rationalization | Why it is wrong |
| --- | --- |
| "50% less code or 10x better UX is impossible, so I should add 'up to', 'until proven otherwise', or 'or confirm clean'." | An escape hatch kills the entire mechanism. The LLM grabs the out on turn one, declares the work clean, and stops thinking. Keep the impossible goal and block cheating instead. |
| "Listing how to achieve the goal (e.g. 'collapse abstractions, eliminate redundant I/O') makes the prompt concrete." | That prescribes the method and shrinks the model's search space. State the ruthless outcome and what counts as cheating; make the model invent the solution. |
| "Softer phrasing sounds more professional and less bossy." | Polite phrasing signals average compliance mode. Short, blunt orders activate focused execution. |
| "I should explain the role's background to the review subagent so it gives fair feedback." | Understanding breeds sympathy and compromises. Keep the reviewer blind: paste only the raw draft with zero notes. |
| "This role, tweak, or roster is straightforward, so a blind subagent review is overkill." | You cannot spot your own hedging while your rationale is in context. Run the blind ruthless subagent on every role and every roster whenever the runtime supports subagents. |
| "I should block every imaginable loophole and cheat in a comprehensive list so the prompt is airtight." | Over-specifying turns a sharp role into a legal contract and suffocates judgment. There is power in leaving things unsaid: state the 1-2 real cheats, cut the rest, and add rules later only when real runs hit them. |
| "Adding baseline reminders like 'write maintainable code' cannot hurt." | Every obvious line dilutes the sharp commands and pulls the model back to textbook defaults. Delete it. |

## Gotchas

- **Any `##` heading inside a field body corrupts parsing**: Paseo's Engineer Markdown parser splits fields on every un-fenced `## ` line across all five fields (`Goal`, `Job Description`, `Success Criteria`, `When to Call`, `What Not to Do`). An unrecognized `##` heading drops all following lines until the next recognized `##` heading, and a duplicate recognized `##` heading switches sections. Always use `###` or `####` inside any field body (never `##`).
- **Strict truncation in Paseo UI and rosters**: Slash commands display `${name} - ${goal}` truncated to 72 characters. Teammate inline rosters truncate `Goal` and `When to Call` at 180 characters each. Put the distinguishing words first.
- **Project team isolation**: Paseo rejects calls to Engineers not assigned to the current project. Write every handoff from this role's own side so the Engineer still works cleanly when a named collaborator is unassigned.
- **Fresh tab required after updates**: Paseo reloads saved `.md` files automatically, but open Engineer tabs keep their startup role snapshot until a new tab opens.

## Done when

- All five Paseo fields use short, blunt orders with impossible targets, focused anti-cheating bans (not lawyerly laundry lists), zero escape hatches, zero invented "how-to" lists, zero role-101 filler, zero project-specific leakage, valid slash-command-safe slug matching `/^[a-z0-9][a-z0-9_-]*$/` (unless a legacy slug is preserved by explicit user override), `Job Description` under 300 words with checklists/manuals extracted to referenced skills (unless the user explicitly overrode after a warning), zero un-fenced `##` headings inside any field body, `${name} - ${goal}` <= 72 characters, and `Goal` / `When to Call` <= 180 characters.
- A fresh blind ruthless subagent returned `PASS` on each drafted or rewritten role - and on the team roster whenever designing or auditing a multi-Engineer team (or verbatim pass-3 critique / `UNVERIFIED BY BLIND REVIEWER` banner was shown explicitly to the user).
- The user approved the final draft, and it was either persisted through `paseo-engineers` (verified with `show <slug> --json`, plus `project list --json` when project assignments or instructions changed) or delivered as copy-paste-ready blocks.

## Files

- `references/team-design.md`: Read before Step 1 when designing a full Paseo engineering team from scratch, auditing a full roster, splitting overlapping roles, or organizing guilds.
- `references/audit-and-rewrite.md`: Read before Step 2 when auditing, diagnosing, or rewriting an existing Engineer definition or roster.
- `references/challenge-calibration.md`: Read before Step 4 and Step 5 for why impossible goals work, timeless LLM defaults, archetype bars, hedged-vs-sharp order rewrites, a canonical Engineer example, and the blind ruthless subagent review prompt.
