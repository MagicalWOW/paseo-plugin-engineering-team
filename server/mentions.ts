import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
type JsonValue = PluginHookAgent["metadata"][string];
import {
  ROUTING_TIMELINE_KIND,
  ROUTING_TIMELINE_VERSION,
  extractMentions,
  type RoutingDelivery,
  type RoutingTimelineData,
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

const MAX_PROCESSED_TURNS = 500;
const processedTurnIds = new Set<string>();
const inFlightTurnIds = new Set<string>();

function markTurnProcessed(turnKey: string): void {
  if (processedTurnIds.has(turnKey)) return;
  if (processedTurnIds.size >= MAX_PROCESSED_TURNS) {
    const oldest = processedTurnIds.values().next().value;
    if (oldest !== undefined) {
      processedTurnIds.delete(oldest);
    }
  }
  processedTurnIds.add(turnKey);
}

function toRoutingTimelineJson(data: RoutingTimelineData): JsonValue {
  return {
    source: data.source,
    summary: data.summary,
    deliveries: data.deliveries.map((delivery) => ({
      targetType: delivery.targetType,
      targetHandle: delivery.targetHandle,
      engineerSlug: delivery.engineerSlug,
      engineerName: delivery.engineerName,
      agentId: delivery.agentId,
      action: delivery.action,
    })),
    warnings: [...data.warnings],
  };
}

function buildMentionSummary(deliveries: RoutingDelivery[], warnings: string[]): string {
  if (deliveries.length === 0) {
    return warnings[0] ?? "No Engineers notified.";
  }

  const started = deliveries.filter((d) => d.action === "started");
  const messaged = deliveries.filter((d) => d.action === "messaged");
  const parts: string[] = [];

  if (started.length > 0) {
    parts.push(`Started ${started.map((d) => `${d.engineerName} (@${d.engineerSlug})`).join(", ")}`);
  }
  if (messaged.length > 0) {
    parts.push(
      `Notified ${messaged.map((d) => `${d.engineerName} (@${d.engineerSlug})`).join(", ")}`,
    );
  }

  return parts.join(" · ");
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

    const rawUserText = userEntry.item.text.trim();
    if (!rawUserText || rawUserText.startsWith(ATTRIBUTED_MESSAGE_PREFIX)) {
      markTurnProcessed(turnKey);
      return;
    }

    const userText = stripInlineContextBlocks(rawUserText);
    if (!userText || userText.startsWith(ATTRIBUTED_MESSAGE_PREFIX)) {
      markTurnProcessed(turnKey);
      return;
    }

    const handles = extractMentions(userText);
    if (handles.length === 0) {
      markTurnProcessed(turnKey);
      return;
    }

    const team = await listWorkspaceTeam(paseo, agent.workspaceId, agent.cwd);
    if (team.assigned.length === 0) {
      markTurnProcessed(turnKey);
      return;
    }

    const matchedTargets: Array<
      | { kind: "engineer"; handle: string; slug: string }
      | { kind: "guild"; handle: string; guildSlug: string }
    > = [];
    const seenEngineerSlugs = new Set<string>();
    const seenGuildSlugs = new Set<string>();

    for (const handle of handles) {
      const engineerMatch = findEngineerByHandle(team.assigned, handle);
      if (engineerMatch) {
        if (!seenEngineerSlugs.has(engineerMatch.engineer.slug)) {
          seenEngineerSlugs.add(engineerMatch.engineer.slug);
          matchedTargets.push({
            kind: "engineer",
            handle,
            slug: engineerMatch.engineer.slug,
          });
        }
        continue;
      }

      const guildMatch = findGuildByHandle(team.assigned, handle);
      if (guildMatch && !seenGuildSlugs.has(guildMatch.guildSlug)) {
        seenGuildSlugs.add(guildMatch.guildSlug);
        matchedTargets.push({
          kind: "guild",
          handle,
          guildSlug: guildMatch.guildSlug,
        });
      }
    }

    // Mark processed before dispatching so concurrent turn.before / turn.after cannot double-dispatch.
    markTurnProcessed(turnKey);

    if (matchedTargets.length === 0) {
      return;
    }

    const senderLabel = `User (from ${agent.title?.trim() || "current tab"})`;
    const notifiedAgentIds = new Set<string>([agent.id]);
    const deliveries: RoutingDelivery[] = [];
    const warnings: string[] = [];

    for (const target of matchedTargets) {
      if (target.kind === "engineer") {
        const entry = findEngineerByHandle(team.assigned, target.slug);
        if (!entry) continue;

        // If this engineer is already active in another tab that we notified in this same message,
        // or if the only active tab is the current tab itself, avoid duplicate/self notifications.
        const activeNonSelf = entry.activeInstances.filter((inst) => inst.agentId !== agent.id);
        const isCurrentTabThisEngineer = entry.activeInstances.some(
          (inst) => inst.agentId === agent.id,
        );
        if (isCurrentTabThisEngineer && activeNonSelf.length === 0) {
          continue;
        }
        if (activeNonSelf.some((inst) => notifiedAgentIds.has(inst.agentId))) {
          continue;
        }

        try {
          const result = await startOrMessageEngineer(paseo, {
            workspaceId: agent.workspaceId,
            engineerSlug: target.slug,
            message: userText,
            fromAgentId: agent.id,
            fromLabel: senderLabel,
            fromWorkspaceName: team.workspaceName,
            source: "mention",
            skipAgentId: agent.id,
            team,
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
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`Failed to reach @${target.slug}: ${message}`);
        }
      } else {
        try {
          const result = await messageGuild(paseo, {
            workspaceId: agent.workspaceId,
            guild: target.guildSlug,
            message: userText,
            fromAgentId: agent.id,
            fromLabel: senderLabel,
            fromWorkspaceName: team.workspaceName,
            source: "mention",
            alreadyNotifiedAgentIds: notifiedAgentIds,
            team,
          });
          for (const delivery of result.deliveries) {
            notifiedAgentIds.add(delivery.agentId);
            deliveries.push(delivery);
          }
          warnings.push(...result.warnings);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          warnings.push(`Failed to notify guild @${target.guildSlug}: ${message}`);
        }
      }
    }

    if (deliveries.length === 0 && warnings.length === 0) {
      return;
    }

    const timelineData: RoutingTimelineData = {
      source: "mention",
      summary: buildMentionSummary(deliveries, warnings),
      deliveries,
      warnings,
    };

    await paseo.agents.ref(agent.id).timeline.append({
      type: "plugin",
      id: `${ROUTING_TIMELINE_KIND}:${turnId}`,
      kind: ROUTING_TIMELINE_KIND,
      version: ROUTING_TIMELINE_VERSION,
      data: toRoutingTimelineJson(timelineData),
    });
  } finally {
    inFlightTurnIds.delete(turnKey);
  }
}
