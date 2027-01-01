---
name: paseo-engineer-design
description: Use when designing a global Paseo engineering team, authoring a new global Paseo Engineer definition (Goal, Job Description, Success Criteria, When to Call, What Not to Do), or auditing and sharpening existing global Engineer roles that produce generic, passive, or bloated output, even if the user only asks what roles to create or how to write an Engineer prompt. Not for per-project assignments (.paseo/engineers.json), project instructions, or routine Paseo CLI commands when role text is already decided (use paseo-engineers).
compatibility: Requires a runtime that can spawn independent subagents or detached helper agents. Optional: web search for model- or domain-specific failure modes, and the paseo-engineers skill or CLI to save global Engineer definitions directly.
---

# Paseo Engineer Design (Beta)

Design global Paseo engineering teams and author or sharpen global Engineer definitions.

> **Beta:** This skill is in Beta. Its output cannot be trusted completely and always requires human review and editing before saving.

## Before you start

1. **Require subagent support**: this skill relies on independent subagents for per-role isolation and blind ruthless reviews. If the current runtime cannot spawn independent subagents or detached helper agents, stop and tell the user this skill requires subagent support. Do not fall back to self-review.
2. **Stay strictly at the global level**: inspect only global Engineers and guilds (`paseo-engineers list --json` and `paseo-engineers guilds --json`, resolving the CLI via `PATH` or the `paseo-engineers` skill; if unavailable, ask the user for their global Engineer definitions). Never inspect or edit `.paseo/engineers.json`, project assignments, or project instructions (hand those off to `paseo-engineers`).
3. **Select the workflow branch** (combine branches when mixing a role audit with a new or split role):
   1. **Global team design or full global roster audit**: read `references/team-design.md` (plus `references/audit-and-rewrite.md` when auditing) and `references/blind-review.md`.
   2. **Single global Engineer audit or rewrite**: read `references/audit-and-rewrite.md`, `references/role-authoring.md`, and `references/blind-review.md`.
   3. **Single new global Engineer**: read `references/role-authoring.md` and `references/blind-review.md`.

## Steps

### 1. Gather context and settle scope

- **Team or full roster**: follow `references/team-design.md` (and `references/audit-and-rewrite.md` if auditing) to agree on the global roster and pass the blind roster review in `references/blind-review.md` before authoring individual roles.
- **Single role**: ask one compact, numbered batch of non-obvious questions (skip anything answered; state a blunt recommendation for each):
  1. What annoys you most when an AI does this job today?
  2. Is this role primarily **divergent** (creating, exploring, expanding) or **convergent** (optimizing, reducing, verifying), and which peer role or human forms the opposite side of the loop?
  3. When two good values collide in this role, which one wins?
  4. Where does this Engineer's ownership stop, and what must it push back on vs. decide autonomously?
  5. Will a specific model family or fast-moving domain run this role?
- If the user names a specific model family or fast-moving domain and web search is available, run one focused search for concrete failure modes. Otherwise skip search.

### 2. Author or rewrite each global Engineer

- **Single role**: draft the five Paseo Engineer fields following `references/role-authoring.md`.
- **Coming from the team perspective**: delegate every role to its own dedicated authoring subagent following the team-to-role subagent pipeline in `references/team-design.md` (passing each authoring subagent `references/role-authoring.md` rules). Never author or edit multiple roles inside the coordinator context.

### 3. Run a blind, ruthless review subagent

For every drafted, rewritten, or surviving audited role (and for every global roster), spawn a brand-new isolated blind reviewer subagent following `references/blind-review.md` verbatim (including its retry, failure-stop, and max-3-pass `REVISE` loop).

### 4. Calibrate and approve with the user

Present the reviewed draft(s) (or final audit report), any recommended companion skills, and a reminder that this skill is in Beta so the user must review and edit the output before saving. When creating a new global Engineer, propose its model or profile tier in the same round. Wait for explicit approval. If the user requests edits to any role field or roster entry, apply multi-role edits through Step 2's per-role authoring subagents and re-run Step 3 on the edited text before saving unless the user explicitly overrides after a warning.

### 5. Save or deliver globally

- **If `paseo-engineers` is available and the user wants to save now**: save through `paseo-engineers` (never hand-edit `<slug>.md`), verify profile/provider/model IDs through Paseo or ask the user, and confirm with `paseo-engineers show <slug> --json`.
- **If `paseo-engineers` is unavailable or the user wants text only**: output copy-paste-ready blocks for `Name`, `Slug`, `Guilds`, `Goal`, `Job Description`, `Success Criteria`, `When to Call`, and `What Not to Do`.

## Gotchas

- **Truncation limits**: `Goal` and `When to Call` may be up to 180 characters each (Paseo's teammate roster limit). Slash menus truncate `${name} - ${goal}` at 72 characters, so front-load the distinguishing words in `Goal`.
- **Global files leak across every project**: never put general project rules (those belong in the project's `AGENTS.md`) or role-specific project overrides (those belong in `.paseo/engineers.json` via `paseo-engineers`) in a global Engineer.
- **Fresh tab required after edits**: Paseo reloads saved `.md` files automatically, but open Engineer tabs keep their startup role snapshot until a new tab opens (remind the user after updates).

## Done when

- Every drafted or rewritten global Engineer follows `references/role-authoring.md`.
- Every drafted, rewritten, or surviving audited role - and the global roster for team tasks - completed the blind ruthless review loop in `references/blind-review.md` (either `PASS` or pass-3 findings applied).
- The user approved the final text, and it was either saved globally through `paseo-engineers` (verified with `show <slug> --json`) or delivered as copy-paste blocks.

## Files

- `references/role-authoring.md`: Read before Step 2 for divergent vs. convergent design, writing mechanics, length/layer guidance, archetype bars, contrast examples, slug/format rules, and the canonical Engineer example.
- `references/team-design.md`: Read before Step 1 when designing a global team, auditing a full global roster, or splitting roles (covers global-only scope, divergent/convergent pairing, open pushback loops, 4-role core, and per-role subagent delegation).
- `references/audit-and-rewrite.md`: Read before Step 1 when auditing or rewriting existing global Engineers or a global roster.
- `references/blind-review.md`: Read before Step 3 for the verbatim blind ruthless reviewer prompts (single Engineer and global roster) and review-loop rules.
