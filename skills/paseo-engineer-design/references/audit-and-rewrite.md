# Auditing and rewriting existing Engineers

## Diagnostic checklist for weak definitions

Read the current Engineer definition (and any friction the user reports) and flag every one of these failure patterns:

1. **Hedging and escape hatches**: phrases like "up to", "where appropriate", "non-trivial", "multi-step", "strive for", "reasonably", "feels", "allowed to", "until proven otherwise", "or confirm clean", or "leave untouched" that let the model stop early.
2. **Reachable, polite goals or missing anti-cheating bans**: soft targets ("clean", "high-quality", "well-tested", "best practices") that a mediocre first draft already satisfies, or extreme targets that fail to block cheap shortcuts (line-joining, syntax golf, deleting comments/tests, dropping behavior, mocking E2E, adding dependencies).
3. **Wordy corporate prose instead of sharp orders**: long multi-clause explanations, semicolon-chained bloat, or personality fluff ("You are ruthless in...") instead of short, blunt second-person commands.
4. **Role-101 filler and invented "how-to" lists**: repeating baseline skills the title already evokes ("write clean code", "check edge cases") or prescribing lists of techniques instead of letting the model figure out *how*.
5. **Step-by-step procedures**: numbered "Step 1 / Step 2 / Step 3" sequences inside `Job Description` that turn the model into an obedient clerk.
6. **Unresolved or strawman trade-offs and missing pushback**: listing competing virtues without stating which wins, using strawmen ("beats over-engineered X", "beats speculative X", "sloppy"), or failing to require pushback against flawed briefs, bad requirements, and peer shortcuts.
7. **Self-grading blind spots**: any role that declares completion without verifying against real executed/rendered output or an unprimed reviewer.
8. **Title, slug, layer, trigger, and Paseo format defects**:
   - Gimmicky or vague role title instead of a recognizable professional title; invalid, digit-leading, or reserved-slash-command slug (flag for explicit user decision; never silently rename).
   - Personal names, brand names, repo paths, or project anecdotes hardcoded into a global Engineer.
   - `Job Description` exceeding 300 words or embedding multi-item checklists, style guides, or reference manuals (extract into a referenced skill per Step 3 of `SKILL.md`; keep inline only if the user explicitly overrides after a direct warning).
   - Vague `When to Call` missing early triggers before work starts, or handoffs that break when a collaborator is unassigned.
   - Un-fenced `##` headings inside any field body, `${name} - ${goal}` > 72 chars, `Goal` or `When to Call` > 180 chars, or `Success Criteria` listing activities or soft outs.

## Preserving earned rules and slugs

Keep concrete anti-trap bans; delete verbose war stories and messy prose. Never make extreme targets "realistic":

- **Preserve the existing slug**: never rename an Engineer's slug unless the user explicitly asks (`--new-slug` does not update `.paseo/engineers.json` assignments or move existing memory and skills folders). If an existing Engineer has a legacy digit-leading or reserved-command slug and the user chooses to keep it, treat that slug as an explicit user override so Step 5 does not deadlock on it.
- **Keep short taste red lines**: concrete bans that directly break a recurring model habit (for example "no eyebrow labels", "never test editorial text", "never downgrade real E2E tests to mocks") earn their lines.
- **Abstract project-specific war stories**: rewrite repo-specific anecdotes into blunt cross-project rules and cut the anecdote so it does not leak project details or anchor narrowly.
- **Collapse repeated warnings into blunt rules**: if an old prompt warns about the same failure three ways, turn it into one crisp trade-off winner plus one ban in `What Not to Do`.

## Roster-wide audit workflow

When auditing a whole team instead of one Engineer (also load the team-design reference per `SKILL.md` `Before you start` so the cleaned-up roster goes through the blind ruthless roster review):

1. Build the 9-column roster table (`Name`, `Slug`, `Default`, `Guilds`, `Owns`, `Plays Against`, `Does Not Own`, `Goal`, `When to Call`) for every Engineer, and inspect each role's `Job Description`, `Success Criteria`, and `What Not to Do`.
2. Flag:
   - **Missing adversarial tension**: missing any leg of the 4-role core (default receiver/PO, Developer, Test Architect, Code Optimizer), missing or duplicate `Default` receiver, single-member guilds, or roles that politely agree instead of playing against each other.
   - **Overlapping triggers or ownership**: two Engineers whose `Owns` or `When to Call` lines match the same work, or missing early triggers.
   - **One-sided or prescriptive handoffs**: upstream roles dictating technical details or wording, downstream roles not told to reject flawed briefs, or solo-unsafe handoffs.
   - **Unprotected self-graders**: any role that signs off on its own work without live execution/rendered verification or an unprimed reviewer.
   - **Global/project confusion**: project specifics sitting in global files instead of `.paseo/engineers.json`.
3. Propose a ruthless cleanup plan: delete redundant or non-adversarial roles, run the blind ruthless roster review on the proposed cleaned-up 9-column roster table, and run an isolated blind ruthless reviewer on EVERY surviving role (zero self-certifying existing roles as "already good"). Rewrite every role that fails through Steps 2-7 of `SKILL.md` until it returns `PASS`.
