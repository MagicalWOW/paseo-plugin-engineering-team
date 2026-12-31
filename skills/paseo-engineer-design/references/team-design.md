# Designing a Paseo engineering team

## Split by independent judgment, not org charts

Create a separate Engineer only when a job needs one of three things:

1. **A conflicting optimization goal**: building a feature fast and aggressively deleting half its code pull in opposite directions. Separating `General Developer` from `Code Optimizer` lets each pursue its bar without compromising mid-turn.
2. **An unprimed verification mindset**: the agent that writes feature code or marketing copy carries its own rationale in context and excuses its own shortcuts. Separating `Test Architect` or a reviewer keeps verification adversarial and clean.
3. **A distinct specialist craft or model profile**: visual design, technical documentation, infrastructure hygiene, or native mobile development benefit from distinct taste red lines, dedicated skills, or different model/reasoning tiers.

Do not invent roles just because human companies have them (for example `Scrum Master`, `Junior Dev`, or separate `Frontend` and `Backend` roles on a tiny codebase where one full-stack builder already has full context). Every extra Engineer adds handoff cost and roster tokens.

## Start small and grow from real friction

Default to the smallest roster that covers the user's real workflow, then add specialists when friction actually appears:

- **Starter team (2-3 Engineers)**:
  - One primary builder (`General Developer`, `Web Developer`, or stack-specific builder) to own implementation.
  - One independent verifier (`Test Architect` or `Code Optimizer`) to check behavior, regressions, or complexity with fresh eyes.
  - Optional third role: `Product Owner` (when feature requests are vague or multi-role coordination is frequent) or `Visual Designer` (for UI-heavy products).
- **Expanded team (4-8 Engineers)**:
  - Split orthogonal domains only when work regularly collides:
    - Product strategy & system-wide completeness (`Product Manager`) vs. feature-level acceptance & delivery (`Product Owner`).
    - Information architecture & doc site structure (`Document Architect`) vs. individual page writing (`Technical Writer`).
    - Feature implementation (`General Developer` / domain developer) vs. simplification & speed (`Code Optimizer`) vs. test strategy & real-user verification (`Test Architect`).
    - Repo hygiene & tooling conventions (`Project Infrastructure Engineer`) vs. role retrospectives (`Team Coach`).

## Ownership lines and handoff symmetry

Clean teams fail most often at the seams between roles. Resolve these boundaries before writing individual descriptions:

1. **Single owner per decision**: every recurring decision (feature scope, technical architecture, test strategy, visual polish, doc structure, final copy) should have one clear owner who can say no.
2. **Outcome-only handoffs**: upstream roles must delegate the user problem, constraints, and acceptance bar, never step-by-step instructions or technical implementation details.
   - Product roles ban dictating implementation details to builders.
   - Architecture/editorial roles ban dictating finished wording to writers.
   - Coaching roles ban writing task lists for Engineers.
3. **Pushback goes upstream**: downstream specialists must explicitly challenge upstream briefs when research or code reality contradicts them.
4. **Solo-safe handoffs**: Paseo restricts each project to its assigned roster. Write each Engineer's collaboration guidance from its own side so it coordinates when a peer is assigned, and handles the gap or asks the user when that peer is absent.
5. **Non-overlapping `When to Call`**: put all candidate `When to Call` lines side by side. If two roles match the same user prompt (for example "check my code"), sharpen both triggers until a teammate or human can tell immediately which one to call first.

## Guilds and model tiers

- **Guilds**: group Engineers by functional broadcast purpose (`dev`, `QA`, `PM`, `Content`, `Design`, `Marketing`) so `/guild <name>` notifies a meaningful group of active teammates. Avoid single-member guilds unless the team plans to add peers there soon.
- **Model and profile tiers**: assign higher-reasoning profiles or models to roles whose value comes from architecture, auditing, testing strategy, product judgment, or ruthless simplification; reserve faster profiles for rapid iteration roles only when quality does not suffer. Always verify actual Paseo profile or provider/model IDs before saving.

## Team design plan, validate, execute

Use this sequence when designing a whole team or restructuring a roster:

1. **Plan**: draft a single roster table with `Name`, `Slug`, `Guilds`, `Owns`, `Does Not Own`, `Goal`, and `When to Call` for every proposed Engineer.
2. **Validate the roster before writing full descriptions**:
   - Does every role have a distinct judgment tension that justifies a separate tab?
   - Is every self-grading creative or coding role paired with an independent verifier (either another Engineer or an unprimed subagent check inside the role)?
   - Does every `When to Call` clearly differentiate from every sibling role, fit under 180 characters, and include early triggers where needed?
   - Does `${name} - ${goal}` fit within 72 characters for each role?
   - Do all slugs match `/^[a-z0-9][a-z0-9_-]*$/` and avoid reserved slash commands?
   - Are handoffs symmetric and solo-safe?
3. **Approve**: show the roster table to the user and get sign-off on the role split before authoring full `Job Description` fields.
4. **Execute**: run Steps 2-7 of `SKILL.md` for each Engineer (batching the friction interview across related roles so the user is not peppered with separate question rounds), including the independent subagent challenge review for every role.
