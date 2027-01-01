# Auditing and rewriting global Engineers

Diagnose each existing global Engineer against the role-authoring rules and the blind-review criteria loaded via `SKILL.md` (divergent vs. convergent clarity, hedging/escape hatches, restraint, ~1,500-word guidance, research-backed modern best practices, Paseo format, and global-only hygiene). Apply the audit-specific rules below when rewriting.

## Preserving earned rules and slugs

Keep concrete anti-trap bans; cut verbose war stories and messy prose. Never make extreme targets "realistic":

- **Preserve the existing slug**: never rename an Engineer's slug unless the user explicitly asks (`--new-slug` does not update `.paseo/engineers.json` assignments or move existing memory and skills folders). If the user keeps a legacy digit-leading or reserved-command slug, treat it as an explicit override so blind review does not deadlock on it.
- **Keep short taste red lines**: concrete bans that break a recurring model habit (for example "no eyebrow labels", "never test editorial text", "never downgrade real E2E tests to mocks") earn their lines.
- **Abstract project-specific war stories**: rewrite repo-specific anecdotes into blunt cross-project rules and cut the anecdote so it does not leak project details globally.
- **Collapse repeated warnings**: turn a warning repeated three ways into one crisp trade-off winner plus one ban in `What Not to Do`.

## Global roster audit workflow

When auditing the whole global team, use the 9-column global roster schema and team-to-role subagent pipeline from the team-design guide loaded via `SKILL.md`:

1. Populate the 9-column global roster table from the existing global Engineers and read each role's fields.
2. Flag:
   - Missing divergent or convergent side in any major workflow (remembering that the human can be the convergent side, open pushback loops are valid, and a global role's counterpart may live on other projects).
   - Overlapping `Owns` or `When to Call` triggers across sibling roles.
   - Upstream roles dictating technical details or finished wording, or solo-unsafe handoffs.
   - Project-specific details leaked into global Engineer definitions (general project rules belong in `AGENTS.md`; role-specific project conventions belong in that Engineer's project memory or project skills).
3. Run the blind ruthless roster review on the proposed cleaned-up roster, get user sign-off on structural changes, run a brand-new blind ruthless review subagent on **every surviving role** (zero self-certifying existing roles), and use the per-role authoring subagent pipeline to rewrite every role that needs work until it returns `PASS`.
