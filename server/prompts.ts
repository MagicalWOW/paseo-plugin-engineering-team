import {
  slugify,
  type EngineerConfig,
  type GuildSummary,
  type WorkspaceEngineerEntry,
} from "../shared/types";

export const ATTRIBUTED_MESSAGE_PREFIX = "[Message from ";
export const INLINE_CONTEXT_PREFIX = "[Engineering Team Context]";
export const INLINE_CONTEXT_SUFFIX = "[/Engineering Team Context]";
const SYSTEM_INSTRUCTIONS_OPEN_PREFIX = "<system_instructions";
const SYSTEM_INSTRUCTIONS_CLOSE_PREFIX = "</system_instructions";
const CONTEXT_OPEN_REGEX = /\[Engineering Team Context\]|<system_instructions(?:\s[^>]*)?>/g;

function findCloseEnd(text: string, fromIndex: number, isInline: boolean): number {
  if (isInline) {
    const close = text.indexOf(INLINE_CONTEXT_SUFFIX, fromIndex);
    return close === -1 ? -1 : close + INLINE_CONTEXT_SUFFIX.length;
  }
  let close = text.indexOf(SYSTEM_INSTRUCTIONS_CLOSE_PREFIX, fromIndex);
  while (close !== -1) {
    let end = close + SYSTEM_INSTRUCTIONS_CLOSE_PREFIX.length;
    while (end < text.length && /\s/.test(text[end]!)) end += 1;
    if (text[end] === ">") return end + 1;
    close = text.indexOf(SYSTEM_INSTRUCTIONS_CLOSE_PREFIX, end);
  }
  return -1;
}

/**
 * Remove all embedded `[Engineering Team Context]...[/Engineering Team Context]`
 * and `<system_instructions>...</system_instructions>` blocks.
 */
export function stripInlineContextBlocks(text: string): string {
  if (!text.includes(INLINE_CONTEXT_PREFIX) && !text.includes(SYSTEM_INSTRUCTIONS_OPEN_PREFIX)) {
    return text.trim();
  }

  let out = "";
  let pos = 0;
  CONTEXT_OPEN_REGEX.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = CONTEXT_OPEN_REGEX.exec(text)) !== null; ) {
    out += text.slice(pos, match.index);
    const closeEnd = findCloseEnd(
      text,
      match.index + match[0].length,
      match[0] === INLINE_CONTEXT_PREFIX,
    );
    if (closeEnd === -1) return out.trim();
    pos = closeEnd;
    CONTEXT_OPEN_REGEX.lastIndex = pos;
  }
  return (pos === 0 ? text : out + text.slice(pos)).trim();
}

function formatGuildLabels(guilds: readonly string[]): string {
  return guilds.map((guild) => `${guild} (\`@${slugify(guild)}\`)`).join(", ");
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
    for (const guildName of entry.engineer.guilds) {
      const guildSlug = slugify(guildName);
      if (!guildSlug) continue;
      let bucket = guildBuckets.get(guildSlug);
      if (!bucket) {
        bucket = {
          name: guildName,
          slug: guildSlug,
          engineerSlugs: [],
          activeAgentIds: new Set<string>(),
        };
        guildBuckets.set(guildSlug, bucket);
      } else if (bucket.engineerSlugs[bucket.engineerSlugs.length - 1] === entry.engineer.slug) {
        continue;
      }
      bucket.engineerSlugs.push(entry.engineer.slug);
      for (const instance of entry.activeInstances) {
        bucket.activeAgentIds.add(instance.agentId);
      }
    }
  }

  return Array.from(guildBuckets.values(), (bucket) => ({
    name: bucket.name,
    slug: bucket.slug,
    engineerSlugs: bucket.engineerSlugs,
    activeCount: bucket.activeAgentIds.size,
  })).sort((a, b) => a.name.localeCompare(b.name));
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
    lines.push(`- **Guilds**: ${formatGuildLabels(engineer.guilds)}`);
  }

  const sections: ReadonlyArray<readonly [string, string | undefined]> = [
    ["Goal", engineer.goal],
    ["Job Description", engineer.jobDescription],
    ["Success Criteria", engineer.successCriteria],
    ["When to Call", engineer.whenToCall],
    ["What Not to Do", engineer.whatNotToDo],
    ["Project-Specific Instructions", projectInstructions],
  ];
  for (const [heading, content] of sections) {
    const trimmed = content?.trim();
    if (trimmed) {
      lines.push("", `### ${heading}`, "", trimmed);
    }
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
    if (!selfSlug) return "";
    return [
      "## Project Engineering Team Roster",
      "",
      `No Engineers are assigned to project${projectLabel}. Do not call or delegate to other Engineers; handle tasks directly or ask the user.`,
    ].join("\n");
  }

  const lines: string[] = [
    "## Project Engineering Team Roster",
    "",
    `**Strict project scope:** Only the Engineers listed below are assigned to project${projectLabel}. You may ONLY work with, call, or message Engineers from this list. Do not call unassigned global Engineers or invent roles that are not assigned to this project.`,
    "",
    "### Assigned Engineers",
  ];

  for (const { engineer } of assigned) {
    const selfMarker = selfSlug && engineer.slug === selfSlug ? " **(you)**" : "";
    const guildsText = engineer.guilds.length > 0 ? formatGuildLabels(engineer.guilds) : "none";
    lines.push(
      `- **${engineer.name}** (\`@${engineer.slug}\`)${selfMarker} - Guilds: ${guildsText}`,
    );
    if (engineer.goal.trim()) {
      lines.push(`  - Goal: ${summarizeInline(engineer.goal)}`);
    }
    if (engineer.whenToCall.trim()) {
      lines.push(`  - When to call: ${summarizeInline(engineer.whenToCall)}`);
    }
  }

  const guilds = aggregateAssignedGuilds(assigned);
  if (guilds.length > 0) {
    lines.push("", "### Guilds");
    for (const guild of guilds) {
      lines.push(
        `- **${guild.name}** (\`@${guild.slug}\`): ${guild.engineerSlugs.map((slug) => `@${slug}`).join(", ")}`,
      );
    }
  }

  const isSoloAssigned =
    Boolean(selfSlug) && assigned.every((entry) => entry.engineer.slug === selfSlug);
  if (isSoloAssigned) {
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
  if (input.fromWorkspaceName) metaParts.push(`workspace: ${input.fromWorkspaceName}`);
  if (input.fromAgentId) metaParts.push(`agentId: ${input.fromAgentId}`);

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
  if (contextSections.length === 0) return message;

  const headerBlock = [
    INLINE_CONTEXT_PREFIX,
    "The following Engineering Team context is additive guidance for this session.",
    "",
    contextSections.join("\n\n"),
    INLINE_CONTEXT_SUFFIX,
  ].join("\n");

  return message ? `${headerBlock}\n\n${message}` : headerBlock;
}
