# Designing a Paseo engineering team

## Contents

- [Every role plays against the others](#every-role-plays-against-the-others)
- [Start with the 4-role adversarial core, then grow](#start-with-the-4-role-adversarial-core-then-grow)
- [Ownership lines and directional handoffs](#ownership-lines-and-directional-handoffs)
- [Guilds and model tiers](#guilds-and-model-tiers)
- [Team design plan, validate, execute](#team-design-plan-validate-execute)

## Every role plays against the others

Do not design a Paseo team like a polite assembly line where specialists agree and an adversarial check is bolted on "if needed." Productive conflict is the entire engine of a multi-Engineer team. Every role exists to pull against the blind spots and biases of the other roles:

- Developers push to ship working features; Code Optimizers push back to cut half the code and tear down complexity.
- Developers take shortcuts to get green checks; Test Architects push back to prove every user journey on the real path and block slop tests.
- Product Owners push user outcomes and ruthless scope cuts; Developers push back against flawed scope and technical assumptions; Code Optimizers reject requirements when they force extra code.
- Designers push for top 1% craft and 10x smoother UX; Developers push back with existing system consistency and platform reality; Product Owners block aesthetics that hurt usability.

Never create a role that just mirrors or agrees with another role. If a candidate role does not create fresh opposing tension AND own a distinct specialist craft, do not create it.

## Start with the 4-role adversarial core, then grow

Start small, but never start without the core tension loop. Every software engineering team starts with these four adversarial roles from day one:

| Core role | Opposing tension it owns | Plays against |
| --- | --- | --- |
| Product Owner (default receiver) | Owns user outcomes, cuts half the requested scope, orchestrates the team, never dictates technical details. | Developer (tech tunnel-vision), Visual Designer (aesthetics over UX), Code Optimizer (breaking UX for line cuts), and user/lead (solution-first requests). |
| Developer | Cuts its first working design in half, ships zero redundant abstractions, verifies real execution. | PO (flawed assumptions and extra scope), Visual Designer (inconsistent one-off UI), Code Optimizer (breaking clarity or contracts). |
| Test Architect (structural testing) | Proves every user journey end-to-end on the real shipped path, enforces invariants, cuts suite runtime by 50%. | Developer (shortcuts, mocked-out journeys, slop tests), PO (untestable scope), Code Optimizer (behavior regressions). |
| Code Optimizer (creative optimization & rationalization) | Halves executable code and cuts wall-clock runtime by 1/3; crosses task boundaries into surrounding modules. | Developer (feature bloat, duplicated logic), PO and user (requirements that force extra code). |

Make the **Product Owner** (or equivalent receiver role) the project's default Engineer so incoming user requests land in problem framing and orchestration before anyone writes code.

### Growing beyond the 4-role core

Add specialists only when real project work demands another distinct craft AND fresh opposing tension:

- **Visual Designer**: pushes for 10x smoother UX and top 1% visual craft against Developer utilitarian defaults.
- **Product Manager**: kills half the roadmap before it starts and forces 10x sharper market fit, pushing back on both PO feature tunnel-vision and the human project lead.
- **Document Architect** + **Technical Writer**: split cutting half the doc tree to ruthless clarity (what page exists and what dies) from top-1% published prose that cuts half its first draft (writer pushes back on the architect whenever live research contradicts the brief).
- **Project Infrastructure Engineer**: halves repo setup, build, and workflow friction across projects and rejects ad-hoc feature drift from Developers, while Developers and Code Optimizers push back against tooling bloat.
- **Team Coach**: tears down team complacency and rewrites soft role definitions at least 2x harder than the team suggests, playing against every Engineer's self-serving rationalizations.
- **Stack specialists** (for example `Swift Developer`, `Web Developer`, `WordPress Developer`): split from `Developer` only when a platform carries distinct native idioms and traps, keeping all of `Developer`'s opposing tension plus platform-specific anti-trap bans.

## Ownership lines and directional handoffs

Clean teams fail at handoffs when upstream roles micromanage or hand over polite requests. Enforce five rules across the roster:

1. **Single owner per decision**: every recurring call (user scope, implementation architecture, test strategy, code simplification, visual direction, doc structure, final copy) has one clear owner who can say no.
2. **Outcome-only briefs down**: upstream roles state the user problem, constraints, and uncompromising bar, never how to implement it.
   - Product roles never put technical details in briefs for developers.
   - Architecture/editorial roles never dictate finished wording to writers.
   - Coaching roles never write step-by-step task lists for Engineers.
3. **Challenge handoffs relentlessly**: frame every handoff as an adversarial challenge with an uncompromising bar, never a polite request.
4. **Pushback flows up and sideways**: every downstream specialist must reject flawed upstream briefs and challenge requirements when code, tests, or research contradicts them.
5. **Solo-safe handoffs**: Paseo restricts each project to its assigned roster. Write every Engineer's collaboration lines from its own side so it coordinates when a peer is assigned, and handles the gap or pushes directly to the user when that peer is absent.

## Guilds and model tiers

- **Guilds**: group Engineers by functional broadcast purpose (`dev`, `QA`, `PM`, `Content`, `Design`, `Marketing`) so `/guild <name>` reaches a real group of active teammates. Never create single-member guilds.
- **Model and profile tiers**: assign top-tier reasoning models to every adversarial core role and high-judgment specialist; verify actual Paseo profile or provider/model IDs before saving.

## Team design plan, validate, execute

Use this sequence when designing a new team or restructuring a roster:

1. **Plan**: draft one 9-column roster table with `Name`, `Slug`, `Default`, `Guilds`, `Owns`, `Plays Against`, `Does Not Own`, `Goal`, and `When to Call` for every proposed Engineer (starting from the 4-role software core, or for non-software domains an equivalent 4-role adversarial core: default receiver, primary creator, structural verifier, ruthless simplifier/editor).
2. **Validate the roster before writing full descriptions**:
   - Does every role both push back against another role's bias AND have at least one peer pushing back against its own?
   - Is exactly one role marked `Default: yes` as the default receiver (such as `Product Owner`)?
   - Does every `When to Call` separate cleanly from sibling roles, stay <= 180 characters, and include early triggers before bad work starts?
   - Does `${name} - ${goal}` stay <= 72 characters for every role?
   - Do all new slugs match `/^[a-z0-9][a-z0-9_-]*$/`, start with `a-z`, and never collide after `_` -> `-` with Paseo's 31 reserved slash commands?
   - Are handoffs outcome-only down, pushback up, and solo-safe?
3. **Run a blind ruthless roster review**: launch a **brand-new isolated subagent** with ZERO preamble, notes, pass numbers, backstory, intended purpose, prior critiques, or justifications. Paste ONLY the 9-column roster table into this verbatim prompt. On `REVISE` (or any review that lists flaws or omits `Verdict: PASS`), fix EVERY finding (never reject a finding because the reviewer's wording violates a Paseo limit; fix the flaw yourself within the limits) and launch a brand-new blind subagent with zero prior pass context until it returns `PASS` (max 3 passes; if pass 3 still fails, paste the reviewer's verbatim, unedited critique alongside the roster - never paraphrase or defend it). If launching a subagent fails, retry once; if unavailable or fails twice, run the rubric as a self-audit and put an explicit `UNVERIFIED BY BLIND REVIEWER` banner with the exact error at the top of Step 4:

```text
You are a ruthless, blind editor tearing apart a Paseo engineering team roster. You do NOT need to understand the project or author's intent. Do NOT inspect workspace files, run tools, or read existing Engineer definitions; judge ONLY the pasted table below. Do NOT be polite. Do NOT be balanced. Assume the roster is bloated, polite, or missing opposing tension.

Draft roster table:
<Paste ONLY the 9-column roster table>

Fail the roster (Verdict: REVISE) on ANY of these:
1. Missing leg of the 4-role adversarial core (default receiver, primary builder/creator, structural verifier, ruthless simplifier/optimizer).
2. Missing or duplicate `Default: yes` receiver.
3. Any role that does not both push back against a peer AND have a peer pushing back against it.
4. Any redundant role that mirrors another role without a distinct specialist craft AND fresh opposing tension.
5. Overlapping `Owns`, missing `Does Not Own`, overlapping or vague `When to Call`, or `When to Call` missing early triggers before bad work starts.
6. Any gimmicky/vague `Name` (must be a recognizable professional title), invalid slug (must match `/^[a-z0-9][a-z0-9_-]*$/`, start with `a-z`, never collide after `_` -> `-` with Paseo's 31 reserved slash commands: `cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `engineer`, `engineers`, `exit`, `fork`, `guild`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `usage`), any `Name - Goal` > 72 chars, or any `Goal`/`When to Call` > 180 chars.
7. Any reachable or hedged `Goal`, single-member guild, or polite non-adversarial role framing.

Keep all suggested rewrites within Paseo limits (`Name - Goal` <= 72 chars, `Goal` and `When to Call` <= 180 chars).

Output ONLY:
- Verdict: PASS or REVISE (default to REVISE unless every role, boundary, and opposing tension is airtight)
- Exact flaws with ruthless cuts, merges, or sharper rewrites (or "None." on PASS)
- Roles to delete outright (or "None." on PASS)

No praise. No compromises.
```

4. **Approve**: present the validated roster table (plus any `UNVERIFIED BY BLIND REVIEWER` banner or verbatim pass-3 critique) to the user and get sign-off on the role split before authoring full `Job Description` fields. If the user asks for any edits to the roster table, re-run Step 3 on the edited roster before Step 5 unless the user explicitly overrides after a direct warning.
5. **Execute**: run Steps 2-7 of `SKILL.md` for each Engineer (batching the friction interview across related roles so the user is not peppered with separate question rounds), running one brand-new blind ruthless review subagent per role.
