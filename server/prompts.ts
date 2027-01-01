import {
  slugify,
  type TeamSummary,
  type WorkerConfig,
  type WorkspaceWorkerEntry,
} from "../shared/types";

export const ATTRIBUTED_MESSAGE_PREFIX = "[Message from ";
export const INLINE_CONTEXT_PREFIX = "[Factory Workforce Context]";
export const INLINE_CONTEXT_SUFFIX = "[/Factory Workforce Context]";
const SYSTEM_INSTRUCTIONS_OPEN_PREFIX = "<system_instructions";
const SYSTEM_INSTRUCTIONS_CLOSE_PREFIX = "</system_instructions";
const CONTEXT_OPEN_REGEX = /\[Factory Workforce Context\]|<system_instructions(?:\s[^>]*)?>/g;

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
 * Remove all embedded `[Factory Workforce Context]...[/Factory Workforce Context]`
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

function formatTeamLabels(teams: readonly string[]): string {
  return teams.map((team) => `${team} (\`@${slugify(team)}\`)`).join(", ");
}

/** Aggregate teams and active-agent counts across assigned workspace Workers. */
export function aggregateAssignedTeams(
  assigned: readonly WorkspaceWorkerEntry[],
): TeamSummary[] {
  const teamBuckets = new Map<
    string,
    { name: string; slug: string; workerSlugs: string[]; activeAgentIds: Set<string> }
  >();

  for (const entry of assigned) {
    for (const teamName of entry.worker.teams) {
      const teamSlug = slugify(teamName);
      if (!teamSlug) continue;
      let bucket = teamBuckets.get(teamSlug);
      if (!bucket) {
        bucket = {
          name: teamName,
          slug: teamSlug,
          workerSlugs: [],
          activeAgentIds: new Set<string>(),
        };
        teamBuckets.set(teamSlug, bucket);
      } else if (bucket.workerSlugs[bucket.workerSlugs.length - 1] === entry.worker.slug) {
        continue;
      }
      bucket.workerSlugs.push(entry.worker.slug);
      for (const instance of entry.activeInstances) {
        bucket.activeAgentIds.add(instance.agentId);
      }
    }
  }

  return Array.from(teamBuckets.values(), (bucket) => ({
    name: bucket.name,
    slug: bucket.slug,
    workerSlugs: bucket.workerSlugs,
    activeCount: bucket.activeAgentIds.size,
  })).sort((a, b) => a.name.localeCompare(b.name));
}

export function buildWorkerRolePrompt(worker: WorkerConfig): string {
  const lines: string[] = [
    `## Worker Role: ${worker.name} (@${worker.slug})`,
    "",
    "The following Worker role definition is additive guidance for how you operate in this session. Keep following repository and project instructions alongside it.",
    "",
    "**Project workforce boundary:** Only collaborate with Workers who are assigned to the current project (listed in the Project Workforce Roster below). If your global role description mentions another role or team that is not assigned to this project, do not call or wait for them; handle the work yourself or ask the user.",
    "",
    `- **Name**: ${worker.name}`,
    `- **Handle**: \`@${worker.slug}\``,
  ];

  if (worker.teams.length > 0) {
    lines.push(`- **Teams**: ${formatTeamLabels(worker.teams)}`);
  }

  const sections: ReadonlyArray<readonly [string, string | undefined]> = [
    ["Goal", worker.goal],
    ["Job Description", worker.jobDescription],
    ["Success Criteria", worker.successCriteria],
    ["When to Call", worker.whenToCall],
    ["What Not to Do", worker.whatNotToDo],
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

export function buildWorkforceRosterPrompt(
  assigned: WorkspaceWorkerEntry[],
  selfSlug?: string | null,
  projectName?: string | null,
): string {
  const projectLabel = projectName?.trim() ? ` "${projectName.trim()}"` : "";

  if (assigned.length === 0) {
    if (!selfSlug) return "";
    return [
      "## Project Workforce Roster",
      "",
      `No Workers are assigned to project${projectLabel}. Do not call or delegate to other Workers; handle tasks directly or ask the user.`,
    ].join("\n");
  }

  const lines: string[] = [
    "## Project Workforce Roster",
    "",
    `**Strict project scope:** Only the Workers listed below are assigned to project${projectLabel}. You may ONLY work with, call, or message Workers from this list. Do not call unassigned global Workers or invent roles that are not assigned to this project.`,
    "",
    "### Assigned Workers",
  ];

  for (const { worker } of assigned) {
    const selfMarker = selfSlug && worker.slug === selfSlug ? " **(you)**" : "";
    const teamsText = worker.teams.length > 0 ? formatTeamLabels(worker.teams) : "none";
    lines.push(
      `- **${worker.name}** (\`@${worker.slug}\`)${selfMarker} - Teams: ${teamsText}`,
    );
    if (worker.goal.trim()) {
      lines.push(`  - Goal: ${summarizeInline(worker.goal)}`);
    }
    if (worker.whenToCall.trim()) {
      lines.push(`  - When to call: ${summarizeInline(worker.whenToCall)}`);
    }
  }

  const teams = aggregateAssignedTeams(assigned);
  if (teams.length > 0) {
    lines.push("", "### Teams");
    for (const team of teams) {
      lines.push(
        `- **${team.name}** (\`@${team.slug}\`): ${team.workerSlugs.map((slug) => `@${slug}`).join(", ")}`,
      );
    }
  }

  const isSoloAssigned =
    Boolean(selfSlug) && assigned.every((entry) => entry.worker.slug === selfSlug);
  if (isSoloAssigned) {
    lines.push(
      "",
      `You are the only Worker assigned to project${projectLabel}. Do not try to call other Workers; handle tasks directly or ask the user.`,
    );
  } else {
    lines.push(
      "",
      "### Collaborating with Project Workers",
      "- Only call or message Workers assigned to this project (listed above). Calling a Worker who is not assigned to this project will be rejected.",
      "- Use `factory_list` to check live workspace status, active tabs, and agent IDs for assigned Workers.",
      '- Use `factory_call`, `factory_message`, and `factory_message_team` for workforce messages. Always send steering messages, never queued messages (including if you use Paseo\'s built-in `send_agent_prompt`): omit `activeTurnBehavior` or set it to `"steer"` (Paseo automatically handles providers that cannot steer). Use `"interrupt"` only when explicitly asked to stop a running turn.',
      "- Use `factory_call` to reach an assigned Worker by `@slug` or name. By default it messages an already-active tab instead of spawning a duplicate; only set `forceNew: true` if you genuinely need a separate parallel tab.",
      "- Use `factory_message` to message an active assigned Worker directly by `@slug`, name, or exact `agentId` (pass `workspaceId` only when explicitly messaging across workspaces).",
      "- Use `factory_message_team` to notify every currently active assigned Worker in a team listed above.",
      "- Use `factory_get_context` to inspect your full Worker role definition and this project's assigned workforce roster.",
    );
  }

  return lines.join("\n");
}

export function formatAttributedMessage(input: {
  message: string;
  fromLabel: string;
  fromAgentId?: string | null;
  fromWorkspaceName?: string | null;
  teamTarget?: string | null;
}): string {
  const metaParts: string[] = [];
  if (input.fromWorkspaceName) metaParts.push(`workspace: ${input.fromWorkspaceName}`);
  if (input.fromAgentId) metaParts.push(`agentId: ${input.fromAgentId}`);

  const headerSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
  const lines: string[] = [`${ATTRIBUTED_MESSAGE_PREFIX}${input.fromLabel}${headerSuffix}]`];

  if (input.teamTarget) {
    lines.push(`Team broadcast: @${slugify(input.teamTarget) || input.teamTarget}`);
  }

  lines.push("", input.message.trim());

  if (input.fromAgentId) {
    lines.push(
      "",
      `If you need to reply or ask follow-up questions, message back with \`factory_message\` using \`agentId: "${input.fromAgentId}"\` (use the default steering mode; do not queue).`,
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
    "The following Factory Workforce context is additive guidance for this session.",
    "",
    contextSections.join("\n\n"),
    INLINE_CONTEXT_SUFFIX,
  ].join("\n");

  return message ? `${headerBlock}\n\n${message}` : headerBlock;
}
