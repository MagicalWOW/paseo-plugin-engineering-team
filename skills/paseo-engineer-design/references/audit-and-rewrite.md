# Auditing and rewriting existing Engineers

## Diagnostic checklist for weak definitions

Read the current Engineer definition (and any recent friction the user reports) and check for these eight failure patterns:

1. **Polite competence**: soft language ("strive for", "high-quality", "where appropriate", "best practices") with no demanding bar or paired guardrail.
2. **Role-101 filler**: sentences explaining baseline skills the title already evokes ("write clean modular code", "communicate clearly", "check edge cases").
3. **Step-by-step procedures**: numbered "how to do your job" sequences inside `Job Description` that turn the model into a literal clerk.
4. **Unresolved trade-offs**: listing competing virtues ("fast, thorough, consistent, and faithful to the spec") without stating which one wins when they collide.
5. **Passive compliance**: no explicit requirement to challenge flawed briefs, weak assumptions, or bad technical prescriptions, and no clarity on what the Engineer decides autonomously vs. escalates.
6. **Self-grading blind spots**: a role that reviews code, tests, copy, or visual output without cold inspection (real rendered screens, live behavior) or unprimed subagent verification.
7. **Layer leakage and bloat**:
   - Personal names, brand names, repo paths, or project-specific anecdotes hardcoded into a global Engineer.
   - Multi-page manuals or style guides pasted verbatim inside `Job Description` instead of living in a dedicated skill.
8. **Paseo format defects**:
   - Un-fenced `##` headings inside any field body (silently drops following lines until the next recognized `##` heading on parse).
   - `${name} - ${goal}` overflowing 72 characters or `Goal` / `When to Call` burying the trigger past 180 characters.
   - `Success Criteria` describing activities ("reviewed the code") instead of verifiable end-states.

## Preserving earned rules and slugs

Existing Engineer definitions often look messy because they grew out of real pain. Do not throw away hard-won rules just to make the text pretty:

- **Preserve the existing slug**: never rename an Engineer's slug unless the user explicitly asks to rename it (`--new-slug` does not update `.paseo/engineers.json` assignments or move existing memory and skills folders).
- **Keep short taste red lines**: concrete bans that directly break a recurring model habit (for example "no eyebrow labels above headings", "never test editorial text", "never downgrade real E2E tests to mocks for speed") earn their lines.
- **Abstract project-specific war stories**: when a definition mentions a past bug from one repo ("Remember when the billing page broke on mobile..."), rewrite it as a general cross-project principle and drop the anecdote. Specific negative anecdotes cause narrow anchoring and leak project details globally.
- **Promote repeated pain into trade-off rules**: if the old prompt repeats the same warning three ways, collapse it into one crisp hierarchy rule ("X beats Y") plus one line in `What Not to Do`.

## Handling bloated inline manuals

When an existing Engineer definition exceeds roughly 1,500-2,000 words or embeds a full domain manual, apply Step 3 of `SKILL.md`: propose extracting reference checklists and formatting specs into a dedicated skill referenced by name, and keep a non-negotiable rulebook inline only if the user explicitly confirms (still removing step-by-step "how-to" procedures and project-specific leaks).

## Roster-wide audit workflow

When auditing a whole team instead of one Engineer:

1. Collect `Name`, `Slug`, `Guilds`, `Goal`, `When to Call`, and `What Not to Do` for every Engineer in a single comparison table.
2. Flag:
   - **Overlapping triggers**: two Engineers whose `When to Call` lines match the same request.
   - **Orphaned or one-sided handoffs**: Role A hands off to Role B, but Role B's description does not know what it expects from Role A (or assumes Role A is always assigned).
   - **Missing pushback**: upstream roles that prescribe solutions or downstream roles that never challenge upstream briefs.
   - **Unprotected self-graders**: creative, testing, or review roles with no independent verification loop.
   - **Global/project confusion**: project details sitting in global files instead of `.paseo/engineers.json`.
3. Propose a prioritized cleanup plan: fix purely mechanical format defects (broken `##` headings, truncation overflows) first, then rewrite the highest-friction roles through Steps 2-7 of `SKILL.md`, running an independent subagent challenge review on every rewritten Engineer.
