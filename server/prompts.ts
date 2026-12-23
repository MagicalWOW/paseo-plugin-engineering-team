import {
  slugify,
  type EngineerConfig,
  type GuildSummary,
  type WorkspaceEngineerEntry,
} from "../shared/types";

export const ATTRIBUTED_MESSAGE_PREFIX = "[Message from ";
export const INLINE_CONTEXT_PREFIX = "[Engineering Team Context]";
export const INLINE_CONTEXT_SUFFIX = "[/Engineering Team Context]";

const INLINE_CONTEXT_BLOCK_REGEX =
  /\[Engineering Team Context\][\s\S]*?(?:\[\/Engineering Team Context\]|$)/g;

/** Remove all embedded `[Engineering Team Context]...[/Engineering Team Context]` blocks. */
export function stripInlineContextBlocks(text: string): string {
  if (!text.includes(INLINE_CONTEXT_PREFIX)) {
    return text.trim();
  }
  return text.replace(INLINE_CONTEXT_BLOCK_REGEX, "").trim();
}

/** Aggregate guilds and active-agent counts across assigned workspace Engineers. */
export function aggregateAssignedGuilds(
  assigned: readonly WorkspaceEngineerEntry[],
): GuildSummary[] {
  const guildBuckets = new Map<
    string,
    { name: string; slug: string; engineerSlugs: string[]; activeAgentIds: Set<string> }
  >();

  for (const entry of assigned) {
    const seenGuilds = new Set<string>();
    for (const guildName of entry.engineer.guilds) {
      const guildSlug = slugify(guildName);
      if (!guildSlug || seenGuilds.has(guildSlug)) continue;
      seenGuilds.add(guildSlug);
      let bucket = guildBuckets.get(guildSlug);
      if (!bucket) {
        bucket = {
          name: guildName,
          slug: guildSlug,
          engineerSlugs: [],
          activeAgentIds: new Set<string>(),
        };
        guildBuckets.set(guildSlug, bucket);
      }
      bucket.engineerSlugs.push(entry.engineer.slug);
      for (const instance of entry.activeInstances) {
        bucket.activeAgentIds.add(instance.agentId);
      }
    }
  }

  return Array.from(guildBuckets.values())
    .map((bucket) => ({
      name: bucket.name,
      slug: bucket.slug,
      engineerSlugs: bucket.engineerSlugs,
      activeCount: bucket.activeAgentIds.size,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function buildEngineerRolePrompt(
  engineer: EngineerConfig,
  projectInstructions: string,
): string {
  const lines: string[] = [
    `## Engineer Role: ${engineer.name} (@${engineer.slug})`,
    "",
    "The following Engineer role definition is additive guidance for how you operate in this session. Keep following repository and project instructions alongside it.",
    "",
    "**Project team boundary:** Only collaborate with Engineers who are assigned to the current project (listed in the Project Engineering Team Roster below). If your global role description mentions another role or guild that is not assigned to this project, do not call or wait for them; handle the work yourself or ask the user.",
    "",
    `- **Name**: ${engineer.name}`,
    `- **Handle**: \`@${engineer.slug}\``,
  ];

  if (engineer.guilds.length > 0) {
    const guildLabels = engineer.guilds.map((guild) => `${guild} (\`@${slugify(guild)}\`)`);
    lines.push(`- **Guilds**: ${guildLabels.join(", ")}`);
  }

  if (engineer.goal.trim()) {
    lines.push("", "### Goal", "", engineer.goal.trim());
  }

  if (engineer.jobDescription.trim()) {
    lines.push("", "### Job Description", "", engineer.jobDescription.trim());
  }

  if (engineer.successCriteria?.trim()) {
    lines.push("", "### Success Criteria", "", engineer.successCriteria.trim());
  }

  if (engineer.whenToCall.trim()) {
    lines.push("", "### When to Call", "", engineer.whenToCall.trim());
  }

  if (engineer.whatNotToDo.trim()) {
    lines.push("", "### What Not to Do", "", engineer.whatNotToDo.trim());
  }

  if (projectInstructions.trim()) {
    lines.push("", "### Project-Specific Instructions", "", projectInstructions.trim());
  }

  return lines.join("\n");
}

function summarizeInline(text: string, maxLength = 180): string {
  const singleLine = text.trim().replace(/\s+/g, " ");
  if (singleLine.length <= maxLength) return singleLine;
  return `${singleLine.slice(0, maxLength - 3).trimEnd()}...`;
}

export function buildTeamRosterPrompt(
  assigned: WorkspaceEngineerEntry[],
  selfSlug?: string | null,
  projectName?: string | null,
): string {
  const projectLabel = projectName?.trim() ? ` "${projectName.trim()}"` : "";

  if (assigned.length === 0) {
    if (!selfSlug) {
      return "";
    }
    return [
      "## Project Engineering Team Roster",
      "",
      `No Engineers are assigned to project${projectLabel}. Do not call or delegate to other Engineers; handle tasks directly or ask the user.`,
    ].join("\n");
  }

  const teammates = selfSlug
    ? assigned.filter((entry) => entry.engineer.slug !== selfSlug)
    : assigned;

  const lines: string[] = [
    "## Project Engineering Team Roster",
    "",
    `**Strict project scope:** Only the Engineers listed below are assigned to project${projectLabel}. You may ONLY work with, call, or message Engineers from this list. Do not call unassigned global Engineers or invent roles that are not assigned to this project.`,
    "",
    "### Assigned Engineers",
  ];

  for (const entry of assigned) {
    const { engineer } = entry;
    const isSelf = Boolean(selfSlug && engineer.slug === selfSlug);
    const selfMarker = isSelf ? " **(you)**" : "";
    const guildsText =
      engineer.guilds.length > 0
        ? engineer.guilds.map((g) => `${g} (\`@${slugify(g)}\`)`).join(", ")
        : "none";

    const details: string[] = [
      `- **${engineer.name}** (\`@${engineer.slug}\`)${selfMarker} - Guilds: ${guildsText}`,
    ];
    if (engineer.goal.trim()) {
      details.push(`  - Goal: ${summarizeInline(engineer.goal)}`);
    }
    if (engineer.whenToCall.trim()) {
      details.push(`  - When to call: ${summarizeInline(engineer.whenToCall)}`);
    }
    lines.push(details.join("\n"));
  }

  const guilds = aggregateAssignedGuilds(assigned);
  if (guilds.length > 0) {
    lines.push("", "### Guilds");
    for (const guild of guilds) {
      const handles = guild.engineerSlugs.map((slug) => `@${slug}`).join(", ");
      lines.push(`- **${guild.name}** (\`@${guild.slug}\`): ${handles}`);
    }
  }

  if (selfSlug && teammates.length === 0) {
    lines.push(
      "",
      `You are the only Engineer assigned to project${projectLabel}. Do not try to call other Engineers; handle tasks directly or ask the user.`,
    );
  } else {
    lines.push(
      "",
      "### Collaborating with Project Engineers",
      "- Only call or message Engineers assigned to this project (listed above). Calling an Engineer who is not assigned to this project will be rejected.",
      "- Use `engineers_list` to check live workspace status, active tabs, and agent IDs for assigned Engineers.",
      '- Use `engineers_call`, `engineers_message`, and `engineers_message_guild` for team messages. Always send steering messages, never queued messages (including if you use Paseo\'s built-in `send_agent_prompt`): omit `activeTurnBehavior` or set it to `"steer"` (Paseo automatically handles providers that cannot steer). Use `"interrupt"` only when explicitly asked to stop a running turn.',
      "- Use `engineers_call` to reach an assigned Engineer by `@slug` or name. By default it messages an already-active tab instead of spawning a duplicate; only set `forceNew: true` if you genuinely need a separate parallel tab.",
      "- Use `engineers_message` to message an active assigned Engineer directly by `@slug`, name, or exact `agentId` (pass `workspaceId` only when explicitly messaging across workspaces).",
      "- Use `engineers_message_guild` to notify every currently active assigned Engineer in a guild listed above.",
      "- Use `engineers_get_context` to inspect your full Engineer role definition, project instructions, and this project's assigned team roster.",
    );
  }

  return lines.join("\n");
}

export function formatAttributedMessage(input: {
  message: string;
  fromLabel: string;
  fromAgentId?: string | null;
  fromWorkspaceName?: string | null;
  guildTarget?: string | null;
}): string {
  const metaParts: string[] = [];
  if (input.fromWorkspaceName) {
    metaParts.push(`workspace: ${input.fromWorkspaceName}`);
  }
  if (input.fromAgentId) {
    metaParts.push(`agentId: ${input.fromAgentId}`);
  }

  const headerSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
  const lines: string[] = [`${ATTRIBUTED_MESSAGE_PREFIX}${input.fromLabel}${headerSuffix}]`];

  if (input.guildTarget) {
    lines.push(`Guild broadcast: @${slugify(input.guildTarget) || input.guildTarget}`);
  }

  lines.push("", input.message.trim());

  if (input.fromAgentId) {
    lines.push(
      "",
      `If you need to reply or ask follow-up questions, message back with \`engineers_message\` using \`agentId: "${input.fromAgentId}"\` (use the default steering mode; do not queue).`,
    );
  }

  return lines.join("\n");
}

export function buildAdditiveInitialPrompt(input: {
  rolePrompt?: string;
  rosterPrompt?: string;
  message?: string;
}): string {
  const contextSections = [input.rolePrompt?.trim(), input.rosterPrompt?.trim()].filter(
    (section): section is string => Boolean(section),
  );
  const message = input.message?.trim() ?? "";

  if (contextSections.length === 0) {
    return message;
  }

  const headerBlock = [
    INLINE_CONTEXT_PREFIX,
    "The following Engineering Team context is additive guidance for this session.",
    "",
    contextSections.join("\n\n"),
    INLINE_CONTEXT_SUFFIX,
  ].join("\n");

  if (!message) {
    return headerBlock;
  }

  return `${headerBlock}\n\n${message}`;
}

/**
 * Build the inline Engineering Team context block (with optional message appended)
 * using the canonical role and roster prompt builders. Shared by orchestrator
 * session creation and `previewRoleContextRpc`.
 */
export function buildInlineEngineerContextBlock(input: {
  engineer: EngineerConfig;
  projectInstructions: string;
  assigned: WorkspaceEngineerEntry[];
  projectName?: string | null;
  message?: string;
}): string {
  const rolePrompt = buildEngineerRolePrompt(input.engineer, input.projectInstructions);
  const rosterPrompt = buildTeamRosterPrompt(
    input.assigned,
    input.engineer.slug,
    input.projectName,
  );
  return buildAdditiveInitialPrompt({
    rolePrompt,
    rosterPrompt,
    message: input.message,
  });
}
