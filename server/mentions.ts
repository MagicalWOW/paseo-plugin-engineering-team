import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import {
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  extractMentions,
  stripCodeBlocks,
  type RoutingDelivery,
} from "../shared/types";
import { isDreamAgent } from "./knowledge";
import {
  findEngineerByHandle,
  findGuildByHandle,
  listWorkspaceTeam,
  messageGuild,
  startOrMessageEngineer,
} from "./orchestrator";
import { ATTRIBUTED_MESSAGE_PREFIX, stripInlineContextBlocks } from "./prompts";

type PaseoApi = PluginHandlerContext["paseo"];

const MAX_PROCESSED_TURNS = 500;
const processedTurnIds = new Set<string>();
const inFlightTurnIds = new Set<string>();

const PASEO_MESSAGE_TAG = "<paseo-message";
const AGENT_MESSAGE_KIND_REGEX = /(?:^|\s)kind\s*=\s*["']agent-message["']/;

/**
 * Detect Paseo agent-to-agent message turns (`<paseo-message kind="agent-message" .../>`).
 * Scans from the end of code-stripped text so user turns that quote an agent-message tag
 * still route when trailed by `kind="user-message"`.
 */
function isAgentMessageTurn(withoutCode: string): boolean {
  let pos = withoutCode.length;
  while (pos > 0 && (pos = withoutCode.lastIndexOf(PASEO_MESSAGE_TAG, pos - 1)) !== -1) {
    const afterTag = pos + PASEO_MESSAGE_TAG.length;
    const ch = withoutCode[afterTag];
    if (ch !== ">" && (!ch || !/\s/.test(ch))) continue;
    const end = withoutCode.indexOf(">", afterTag);
    if (end !== -1) {
      return AGENT_MESSAGE_KIND_REGEX.test(withoutCode.slice(afterTag, end));
    }
  }
  return false;
}

function markTurnProcessed(turnKey: string): void {
  if (processedTurnIds.has(turnKey)) return;
  if (processedTurnIds.size >= MAX_PROCESSED_TURNS) {
    processedTurnIds.delete(processedTurnIds.values().next().value!);
  }
  processedTurnIds.add(turnKey);
}

function buildMentionSummary(deliveries: RoutingDelivery[], warnings: string[]): string {
  if (deliveries.length === 0) {
    return warnings[0] ?? "No Engineers notified.";
  }

  const formatGroup = (action: RoutingDelivery["action"], verb: string): string => {
    const list = deliveries
      .filter((d) => d.action === action)
      .map((d) => `${d.engineerName} (@${d.engineerSlug})`);
    return list.length > 0 ? `${verb} ${list.join(", ")}` : "";
  };

  return [formatGroup("started", "Started"), formatGroup("messaged", "Notified")]
    .filter(Boolean)
    .join(" · ");
}

export async function handleTurnMentions(
  paseo: PaseoApi,
  agent: PluginHookAgent,
  turnId: string | null,
): Promise<void> {
  if (agent.background || isDreamAgent(agent) || !agent.workspaceId || !turnId) {
    return;
  }
  const turnKey = `${agent.id}:${turnId}`;
  if (processedTurnIds.has(turnKey) || inFlightTurnIds.has(turnKey)) {
    return;
  }

  inFlightTurnIds.add(turnKey);
  try {
    const timeline = await paseo.agents.ref(agent.id).timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });

    const userEntry = timeline.entries.find(
      (entry) => entry.turnId === turnId && entry.item.type === "user_message",
    );
    if (!userEntry || userEntry.item.type !== "user_message") {
      // Do not mark turnKey processed yet so agent.turn.after can still catch it.
      return;
    }

    const userText = stripInlineContextBlocks(userEntry.item.text);
    const sanitized =
      userText && !userText.startsWith(ATTRIBUTED_MESSAGE_PREFIX) && userText.includes("@")
        ? stripCodeBlocks(userText)
        : "";
    const handles =
      sanitized.includes("@") && !isAgentMessageTurn(sanitized)
        ? extractMentions(sanitized, { codeStripped: true })
        : [];
    if (handles.length === 0) {
      markTurnProcessed(turnKey);
      return;
    }

    const team = await listWorkspaceTeam(paseo, agent.workspaceId, agent.cwd);
    // Mark processed before dispatching so concurrent turn.before / turn.after cannot double-dispatch.
    markTurnProcessed(turnKey);
    if (team.assigned.length === 0) {
      return;
    }

    const commonDispatch = {
      workspaceId: agent.workspaceId,
      message: userText,
      fromAgentId: agent.id,
      fromLabel: `User (from ${agent.title?.trim() || "current tab"})`,
      fromWorkspaceName: team.workspaceName,
      source: "mention" as const,
      team,
    };
    const seenEngineerSlugs = new Set<string>();
    const seenGuildSlugs = new Set<string>();
    const notifiedAgentIds = new Set<string>([agent.id]);
    const deliveries: RoutingDelivery[] = [];
    const warnings: string[] = [];

    for (const handle of handles) {
      const entry = findEngineerByHandle(team.assigned, handle);
      if (entry) {
        const slug = entry.engineer.slug;
        if (seenEngineerSlugs.has(slug)) continue;
        seenEngineerSlugs.add(slug);

        // Skip sole self-mentions and engineers already notified via another target in this message.
        if (
          entry.activeInstances.length > 0 &&
          (entry.activeInstances.every((inst) => inst.agentId === agent.id) ||
            entry.activeInstances.some(
              (inst) => inst.agentId !== agent.id && notifiedAgentIds.has(inst.agentId),
            ))
        ) {
          continue;
        }

        try {
          const result = await startOrMessageEngineer(paseo, {
            ...commonDispatch,
            engineerSlug: slug,
            skipAgentId: agent.id,
          });
          notifiedAgentIds.add(result.agentId);
          deliveries.push({
            targetType: "engineer",
            targetHandle: `@${result.engineerSlug}`,
            engineerSlug: result.engineerSlug,
            engineerName: result.engineerName,
            agentId: result.agentId,
            action: result.action,
          });
        } catch (error) {
          warnings.push(
            `Failed to reach @${slug}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        continue;
      }

      const guildMatch = findGuildByHandle(team.assigned, handle);
      if (!guildMatch || seenGuildSlugs.has(guildMatch.guildSlug)) continue;
      seenGuildSlugs.add(guildMatch.guildSlug);

      try {
        const result = await messageGuild(paseo, {
          ...commonDispatch,
          guild: guildMatch.guildSlug,
          alreadyNotifiedAgentIds: notifiedAgentIds,
        });
        for (const delivery of result.deliveries) {
          notifiedAgentIds.add(delivery.agentId);
          deliveries.push(delivery);
        }
        warnings.push(...result.warnings);
      } catch (error) {
        warnings.push(
          `Failed to notify guild @${guildMatch.guildSlug}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (deliveries.length === 0 && warnings.length === 0) {
      return;
    }

    await paseo.agents.ref(agent.id).timeline.append({
      type: "plugin",
      id: `${ROUTING_TIMELINE_KIND}:${turnId}`,
      kind: ROUTING_TIMELINE_KIND,
      version: ROUTING_TIMELINE_VERSION,
      data: {
        source: "mention",
        summary: buildMentionSummary(deliveries, warnings),
        deliveries: deliveries.map((d) => ({ ...d })),
        warnings,
      },
    });
  } finally {
    inFlightTurnIds.delete(turnKey);
  }
}
