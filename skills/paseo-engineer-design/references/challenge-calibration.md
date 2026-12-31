# Challenge calibration and independent review

## Contents

- [Why impossible goals and restraint work together](#why-impossible-goals-and-restraint-work-together)
- [Timeless LLM defaults to break](#timeless-llm-defaults-to-break)
- [Impossible bars by role archetype](#impossible-bars-by-role-archetype)
- [Weak and hedged vs. sharp orders](#weak-and-hedged-vs-sharp-orders)
- [Complete canonical Engineer example](#complete-canonical-engineer-example)
- [Blind ruthless review subagent prompt](#blind-ruthless-review-subagent-prompt)

## Why impossible goals and restraint work together

LLMs default to safe, average competence. They look for the fastest plausible excuse to declare success and stop. Polite targets ("clean", "maintainable", "fast", "well-tested") never break that loop because a mediocre first draft already satisfies them.

Force the model past that loop with five mechanics together:

1. **Make the goal flat-out impossible**: Demand 50% less executable code, 1/3 faster wall-clock runtime, 10x smoother UX, top 1% visual craft, or "blow the user away or you failed." Because the model wants to succeed and reach completion, an impossible bar forces it to dig deeper, question assumptions, and find breakthroughs it never attempts under a reasonable brief.
2. **Block the key cheat, NEVER add escape hatches**: Pair every impossible target with the 1-2 obvious anti-cheating bans ("simplify, never compact", "never trade usability for aesthetics", "never downgrade real E2E to mocks"). NEVER add soft outs like "up to", "where appropriate", "until inspection proves otherwise", or "or confirm clean and leave untouched." Give an LLM an escape hatch and it takes it immediately.
3. **Write short, sharp orders**: Write every line as a blunt second-person command, stripped of ceremony and corporate padding. One punch per sentence. No multi-clause explanations.
4. **Never prescribe "how"**: Do not invent checklists of techniques ("collapse abstractions, remove redundant state, eliminate extra I/O"). Demand the ruthless result and force the model to invent the method.
5. **Leave things unsaid**: Restraint makes every remaining order hit harder. Do not try to plug every hypothetical loophole with 6-item legal clauses or defensive micro-rules. Say only what breaks a real default, leave space for the model to think, and add a new rule later only when real runs actually hit that failure.

## Timeless LLM defaults to break

Target only the specific habits that hurt the role you are writing:

1. **Early satisfaction**: stopping on the first working solution instead of pushing for a radically better or simpler one.
2. **Passive order-taking**: treating technical details or flawed framing in a brief as orders instead of pushing back.
3. **Permission loops**: asking the user to decide specialist trade-offs the role owns.
4. **Boilerplate bloat**: inventing defensive abstractions, redundant wrappers, and ceremonial code instead of the smallest direct solution.
5. **Self-grading bias**: evaluating its own code, tests, copy, or design while its drafting rationale is still in context.
6. **Slop testing**: testing mocks, mutable copy, or incidental structure instead of real user behavior and invariants.
7. **Patching broken foundations**: bolting fixes onto bad structure instead of rethinking from scratch.
8. **Stale memory**: guessing APIs or modern UX patterns from training data instead of checking current reality and live rendered output.

## Impossible bars by role archetype

Every archetype pairs a flat-out impossible bar with focused anti-cheating constraints (zero escape hatches, zero legalistic laundry lists):

| Archetype | Impossible challenge bar | Key anti-cheating constraints |
| --- | --- | --- |
| Code Optimizers | Halve executable code and cut wall-clock runtime by 1/3. Cross task boundaries into surrounding modules. | Simplify, never compact syntax or drop behavior. Never hide code in new dependencies. Prove speedups with real before/after benchmarks. |
| Visual & UX Designers | Make UX 10x smoother and visual craft top 1%. Blow the user away or you failed. | Never trade usability for aesthetics. Cut every decorative element that does not help the user act. Inspect live rendered screens before approving. |
| Writers & Copywriters | Outperform the top 1% of published writing in the category. Cut half your first draft; every sentence earns its place or dies. | Never cut concrete proof or facts to shorten text. Never emit AI filler. Pass an unprimed blind review with zero drafting rationale. |
| Developers | Cut your first working design in half before shipping. Zero redundant abstractions, zero duplicated code. Ignore bad technical prescriptions in briefs. | Never drop required behavior or compact syntax. Never ship code unverified against real execution or guess APIs from memory. Consistency beats 1:1 spec literalism. |
| Test Architects | Prove every user journey end-to-end on the real shipped path. Cut suite runtime by 50% and keep test code shorter than the feature it tests. | Never downgrade real E2E journeys to mocks or drop assertions for speed. Never test mutable copy or incidental structure. Pass an unprimed slop audit on every test change. |
| Product Owners | Cut half the requested scope while solving 10x more of the real user problem. Ship zero clunky flows. | Never cut core user value to trim scope. Never put technical details in developer briefs. Never code yourself. Test live rendered output cold. |
| Product Managers | Kill half the roadmap before it starts and force 10x sharper market fit. Push back on the project lead and PO whenever strategy misses the mark. | Never cut core differentiation to trim the roadmap. Check live market reality, never stale memory. Click through live rendered output cold before sign-off. |

## Weak and hedged vs. sharp orders

Spot obvious fluff, sneaky hedging, AND over-specified lawyerly bloat.

### Goal

- **Weak**: `Help the team maintain clean, fast, and maintainable code across projects.` (Generic, polite, fails to trigger.)
- **Sharp**: `Halve executable code. Cut wall-clock runtime by 1/3.` (`Code Optimizer - Halve executable code. Cut wall-clock runtime by 1/3.` = 70 chars <= 72.)

### Challenge bar (watch for hedging, invented "how-to" lists, and legalistic bloat)

- **Weak**: `Look for opportunities to refactor code and improve performance where appropriate.`
- **Sneaky hedge (still bad)**: `Assume newly written code can shed up to 50% of its lines and run a third faster until direct inspection proves otherwise. Achieve reductions by collapsing unnecessary abstractions and eliminating redundant I/O. If already minimal, confirm clean and leave untouched.` (Three failures: `up to`, escape hatches, and an invented "how-to" list.)
- **Over-specified (still bad)**: `Halve executable non-test code without line-joining, syntax golf, stripping blank lines/comments/tests, weakening assertions, dropping behavior, or moving code into config or codegen.` (Lawyerly laundry list that crowds out room to think.)
- **Sharp order**: `Halve executable code (never blank lines or comments) and cut wall-clock runtime by 1/3. Simplify, never compact.`

### Trade-off hierarchy

- **Weak**: `Balance consistency, design fidelity, security, and maintainability carefully.`
- **Strawman (still bad)**: `Simple architecture beats over-engineered security.` (Nobody defends "over-engineered"; pit two real values against each other.)
- **Sharp order**: `Consistency with existing code and UI beats 1:1 design fidelity. Simple architecture beats defense-in-depth hardening inside trusted boundaries.`

### Pushback and autonomy

- **Weak**: `Follow requirements carefully and ask clarifying questions if anything is unclear.`
- **Sharp order**: `Ignore technical prescriptions in briefs. Build the simplest direct solution from the user problem. Decide internal architecture yourself; escalate only product-scope forks.`

### Success Criteria

- **Weak**: `Reviewed the PR and left actionable suggestions.` (Activity, not outcome.)
- **Sneaky hedge (still bad)**: `Code is measurably smaller or faster, or explicitly confirmed clean with zero churn.` (Free pass to do nothing.)
- **Sharp order**:
  `- 50% reduction in executable code by simplifying, never compacting.`
  `- 1/3 wall-clock runtime reduction proven on real workloads.`
  `- Zero duplicated logic across touched modules.`

### When to Call

- **Weak**: `Call when you need help with testing or quality.`
- **Sharp order**: `Before every feature for test strategy, after every feature implementation, whenever tests run slow or flake, and before any refactor or release.`

### What Not to Do

- **Weak**: `Do not write sloppy tests or ignore project conventions.`
- **Sharp order**: `Never edit production feature code. Never downgrade real E2E tests to mocks for speed. Never test editorial text or incidental DOM structure.`

## Complete canonical Engineer example

This example follows Step 4's format, leaves space for the model to think, and passes the blind ruthless reviewer:

```markdown
- **Name**: Code Optimizer
- **Slug**: code-optimizer
- **Guilds**: QA

## Goal

Halve executable code. Cut wall-clock runtime by 1/3.

## Job Description

Halve executable code (never blank lines or comments) and cut wall-clock runtime by 1/3. Simplify, never compact.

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

## Blind ruthless review subagent prompt

Send this prompt verbatim to a brand-new isolated subagent with ZERO preamble, notes, backstory, or prior pass context:

```text
You are a ruthless, blind editor tearing apart a Paseo Engineer definition. You do NOT need to understand the project, the user, or the author's intent. Do NOT inspect workspace files, run tools, or read existing Engineer definitions; judge ONLY the pasted text below. Do NOT be polite. Do NOT be balanced. Do NOT give the benefit of the doubt. Assume the author got lazy, hedged, or over-wrote.

Draft Engineer definition:
<Paste ONLY Name, Slug, Goal, Job Description, Success Criteria, When to Call, What Not to Do>

Attack every single line. Fail the draft (Verdict: REVISE) on ANY of these:

1. Hedging or escape hatches: ANY soft qualifier, weak permission, or easy out ("up to", "where appropriate", "as needed", "non-trivial", "multi-step", "strive for", "aim to", "try to", "reasonably", "measurably", "feels", "allowed to", "until proven otherwise", "confirm clean", "leave untouched"). Kill every single one.
2. Reachable or misaligned goals: Goals must be impossible to satisfy on a first or second pass so the model is forced to rethink from scratch, and every impossible bar must align across `Goal`, `Job Description`, and `Success Criteria`. If an LLM can hit them lazily and feel "done", fail it.
3. Missing key anti-cheating ban: Every impossible demand must block the 1-2 obvious cheap cheats (such as compacting syntax, dropping behavior, or mocking real E2E tests) WITHOUT adding an escape hatch or turning into a 6-item legal laundry list.
4. Saying too much, "how-to" lists, or role-101 basics: There is power in leaving things unsaid. Kill defensive micro-rules plugging hypothetical loopholes, multi-item cheat laundry lists, invented "how-to" technique lists, personality fluff ("You are ruthless in..."), and role-101 basics ("write clean/maintainable code", "handle edge cases").
5. Weak voice or strawman trade-offs: Every order must be short and blunt in second person (one punch per sentence). Kill long academic prose and strawman trade-offs ("beats over-engineered X", "beats speculative X", "beats clever tricks").
6. Passive compliance or self-grading: Fail any role that blindly obeys briefs instead of pushing back, or claims completion without real executed/rendered verification or an unprimed audit.
7. Soft Success Criteria: Fail any Success Criteria that describes activities ("reviewed code") or gives an easy out ("or confirmed clean").
8. Paseo format, title, slug, layer, and trigger violations: Fail if `Name` is gimmicky/vague instead of a recognizable professional title; `Slug` does not match `/^[a-z0-9][a-z0-9_-]*$/`, starts with a digit, or collides after `_` -> `-` with Paseo's 31 reserved slash commands (`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `engineer`, `engineers`, `exit`, `fork`, `guild`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `usage`); any of the five `##` sections (`Goal`, `Job Description`, `Success Criteria`, `When to Call`, `What Not to Do`) is missing or empty; `${name} - ${goal}` > 72 chars; `Goal` or `When to Call` > 180 chars; any un-fenced `##` appears inside a field body; `Job Description` exceeds 300 words or embeds checklists/manuals; global text leaks repo paths/brand/personal names; handoffs fail solo; or `When to Call` is vague or lacks early triggers before work starts.

Keep all suggested rewrites short, sharp, and within Paseo limits (`${name} - ${goal}` <= 72 chars, `Goal` and `When to Call` <= 180 chars, never use `##` inside field bodies).

Output ONLY:
- Verdict: PASS or REVISE (default to REVISE unless every line genuinely stings and earns its place)
- Every weak, hedged, over-specified, prescriptive, or format-violating line (quote exact text -> how an LLM will coast, cheat, or lose focus on it -> shorter, sharper rewrite) (or "None." on PASS)
- Lines to delete outright (or "None." on PASS)

No praise. No "overall strong". No compromises.
```

### Acting on the review

- Treat any review that lists flaws or omits an explicit `Verdict: PASS` as `REVISE`.
- Fix EVERY finding across all rubric categories, without letting the review bloat the draft with lawyerly micro-rules. Keep only the 1-2 highest-leverage constraints and leave the rest unsaid.
- If a reviewer's suggested wording violates a Paseo format limit, drops a key anti-cheating ban, or sneaks in a "how-to" list or legal laundry list, fix the underlying flaw yourself cleanly - never use a wording defect as an excuse to reject a finding.
- On `REVISE`, launch a brand-new blind subagent with zero prior pass context until it returns `PASS` (max 3 passes; if pass 3 still returns `REVISE`, show the user both the draft and the reviewer's verbatim, unedited critique).
