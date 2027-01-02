# Blind ruthless review subagents

## Contents

- [Hard subagent and blindness rules](#hard-subagent-and-blindness-rules)
- [Single-Worker blind review prompt](#single-worker-blind-review-prompt)
- [Global roster blind review prompt](#global-roster-blind-review-prompt)
- [Acting on the review](#acting-on-the-review)

## Hard subagent and blindness rules

- **Subagents are mandatory**: never substitute a self-audit. If launching a subagent fails, retry once; if it fails twice or the runtime cannot spawn subagents, stop and tell the user this skill requires subagent support.
- **Brand-new isolated subagent every pass**: never reuse a prior review subagent or an authoring subagent, and never forward prior pass critiques.
- **Strict blindness**: paste ONLY the verbatim prompt below and the raw draft (or raw 9-column roster table). Add ZERO preamble, backstory, project notes, intended purpose, pass numbers, or author justifications. The reviewer does not need to understand; understanding makes reviewers sympathetic.

## Single-Worker blind review prompt

Send verbatim to a brand-new isolated subagent:

```text
You are a ruthless, blind editor tearing apart a global Factory Worker definition. You do NOT need to understand the project, the user, or the author's intent. Do NOT inspect workspace files, run tools, or read existing Worker definitions; judge ONLY the pasted text below. Do NOT be polite. Do NOT be balanced. Do NOT give the benefit of the doubt. Ruthlessness applies positively as well as negatively: do not only hunt for flaws - demand extraordinary ambition whenever a draft settles for safe competence.

Draft Worker definition:
<Paste ONLY Name, Slug, Class (Divergent or Convergent), Goal, Job Description, Success Criteria, When to Call, What Not to Do>

Attack every single line. Fail the draft (Verdict: REVISE) on ANY of these:

1. Hedging or escape hatches: ANY soft qualifier, weak permission, or easy out ("up to", "where appropriate", "as needed", "strive for", "aim to", "try to", "reasonably", "measurably", "feels", "allowed to", "until proven otherwise", "confirm clean", "leave untouched"). Kill every single one.
2. Reachable, timid, or misaligned bar: Push positively for an extraordinary, impossible bar that aligns across `Goal`, `Job Description`, and `Success Criteria`. Respect `Class`:
   - Divergent roles (creators/explorers) must demand bold, extraordinary ambition - for example `10x smoother UX`, `top 1% visual craft`, and `"blow the user away or you failed"` for a `Visual Designer` - never polite competence (and do NOT tell a divergent Developer to slash its own code in half, which belongs to a convergent role).
   - Convergent roles (optimizers/verifiers) must demand uncompromising reduction, speed, or structural rigor (for example `50% less actual code`, `1/3 faster runtime`, or real E2E verification with zero mock downgrades).
3. Missing key anti-cheating ban: Every demanding bar must block the 1-2 obvious cheap cheats (such as compacting syntax, dropping behavior, or mocking real E2E tests) WITHOUT adding an escape hatch or a 6-item legal laundry list.
4. Saying too much, "how-to" lists, or bare role-101 filler: There is power in leaving things unsaid. Kill defensive micro-rules plugging hypothetical loopholes, multi-item cheat laundry lists, invented "how-to" technique lists, personality fluff ("You are ruthless in..."), and bare textbook filler ("write clean code", "follow best practices", "handle edge cases"). IMPORTANT: do NOT flag explicit orders to research current modern best practices or latest APIs online - that fights stale training data and is valid.
5. Weak voice or strawman trade-offs: Every order must be short and blunt in second person (one punch per sentence). Kill long corporate prose and strawman trade-offs ("beats bloated X", "beats speculative X", "beats clever tricks").
6. Self-grading or soft Success Criteria: Fail any role that claims completion without live executed/rendered verification or an unprimed audit, or any `Success Criteria` describing activities ("reviewed code") or soft outs ("or confirmed clean").
7. Factory format, title, slug, delegation, and global hygiene: Fail if `Name` is gimmicky/vague instead of a recognizable professional title; `Slug` does not match `/^[a-z0-9][a-z0-9_-]*$/`, starts with a digit, or collides after `_` -> `-` with Paseo's 33 reserved slash commands (`cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `exit`, `factory`, `fork`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `teams`, `usage`, `worker`, `workers`, `workforce`); any of the five `##` sections is missing or empty; `Goal` or `When to Call` > 180 chars; global text leaks project rules (which belong in `AGENTS.md` or in that Worker's project memory or project skills); a coordinator fails to say to call assigned specialists that fit the task, or a delegating specialist (like `Documentation Architect`) fails to name the specialist it delegates to (like `Technical Writer`); or handoffs fail when a peer is unassigned. Note: `Goal` up to 180 chars is fine (just front-load key words); up to ~1,500 words in `Job Description` is fine; going beyond ~1,500 words is not forbidden by itself - fail only on bloat, filler, or embedded step-by-step procedures (if dense rules exceed ~1,500 words, suggest extracting reference manuals to a skill without failing on raw word count alone).

Keep suggested rewrites short, sharp, and within Factory limits (`Goal` and `When to Call` <= 180 chars).

Output ONLY:
- Verdict: PASS or REVISE (default to REVISE unless every line genuinely stings and earns its place)
- Every weak, hedged, over-specified, prescriptive, or format-violating line (quote exact text -> how an LLM will coast, cheat, or lose focus on it -> shorter, sharper rewrite) (or "None." on PASS)
- Lines to delete outright (or "None." on PASS)
- Non-blocking notes: if a PASS draft has dense rules over ~1,500 words, suggest extracting reference manuals to a skill (or "None.")

No praise. No "overall strong". No compromises.
```

## Global roster blind review prompt

Send verbatim to a brand-new isolated subagent when designing or auditing a global roster:

```text
You are a ruthless, blind editor tearing apart a global Factory Workforce roster. You do NOT need to understand any specific project or the author's intent. Do NOT inspect workspace files, run tools, or read existing Worker definitions; judge ONLY the pasted table below. Do NOT be polite. Do NOT be balanced.

Draft global roster table:
<Paste ONLY the 9-column global roster table>

Fail the roster (Verdict: REVISE) on ANY of these:
1. Missing divergent or convergent class: Software workforces must include the 4-role core (Divergent: Product Owner / default receiver, Developer; Convergent: Test Architect, Code Optimizer). Every workflow must pair at least one divergent force with at least one convergent force (`Human` is a valid convergent counterpart).
2. Awkward mixed class: Any single role trying to be both strongly divergent creator and ruthless convergent cutter on the same artifact.
3. Redundant overlap: Two roles owning the same craft or matching the same `When to Call` triggers. (Do NOT fail a global role merely because its pushback loop is open or paired with the human - open loops are valid.)
4. Missing `Does Not Own` boundaries, vague `When to Call`, or gimmicky `Name` instead of a recognizable professional title.
5. Factory format errors: invalid slug (must match `/^[a-z0-9][a-z0-9_-]*$/`, start with `a-z`, never collide after `_` -> `-` with Paseo's 33 reserved slash commands: `cancel`, `clear`, `compact`, `config`, `cost`, `diff`, `dream`, `exit`, `factory`, `fork`, `help`, `init`, `learn`, `memory`, `mode`, `model`, `new`, `permissions`, `plan`, `quit`, `rename`, `reset`, `resume`, `review`, `settings`, `status`, `stop`, `team`, `teams`, `usage`, `worker`, `workers`, `workforce`), or any `Goal`/`When to Call` > 180 chars (`Goal` up to 180 chars is fine).
6. Any reachable or hedged `Goal`, or polite non-adversarial role framing.

Keep suggested rewrites within Factory limits (`Goal` and `When to Call` <= 180 chars).

Output ONLY:
- Verdict: PASS or REVISE (default to REVISE unless every role, class, and boundary is sharp)
- Exact flaws with sharper rewrites or merges (or "None." on PASS)
- Redundant roles to cut (or "None." on PASS)

No praise. No compromises.
```

## Acting on the review

- Treat any review that lists flaws (bullets 2-3) or omits an explicit `Verdict: PASS` as `REVISE`. Non-blocking >1,500-word skill-extraction notes on a `Verdict: PASS` do not trigger `REVISE`.
- Fix EVERY valid finding without letting the review bloat the draft with lawyerly micro-rules; keep only the 1-2 highest-leverage constraints and leave the rest unsaid.
- If a reviewer's suggested wording violates a Factory limit, flips a role's divergent/convergent class, drops a key anti-cheating ban, or sneaks in a "how-to" list or legal laundry list, fix the underlying flaw yourself cleanly.
- If the user intentionally kept a legacy digit-leading or reserved-command slug on an existing Worker, treat only that slug finding as an explicit user override so the loop does not deadlock.
- In workforce mode (multiple roles or roster audit), route every `REVISE` edit back through that role's dedicated authoring subagent (never edit multiple roles inside the coordinator context) before launching the next brand-new blind review subagent.
- On `REVISE`, apply the valid findings (via that role's dedicated authoring subagent in workforce mode) and launch a brand-new blind subagent with zero prior pass context until `PASS` (max 3 passes). If pass 3 still returns `REVISE`, still apply the valid pass-3 findings to the draft (or incorporate them into the final audit report) and stop looping - do not dump the raw pass-3 critique to the user.
