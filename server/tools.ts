import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { engineerGuildSlugs, slugify } from "../shared/types";
import { resolveEngineerContext } from "./context-resolver";
import { isDreamAgent } from "./knowledge";
import {
  extractAgentEngineerMetadata,
  findEngineerByHandle,
  listAllWorkspacesActiveEngineers,
  listWorkspaceTeam,
  messageGuild,
  resolveBoundTeam,
  resolveWorkspaceContext,
  startOrMessageEngineer,
  type WorkspaceTeamSnapshot,
} from "./orchestrator";
import { resolveBoundWorkspace } from "./project-binding";
import { formatAttributedMessage } from "./prompts";
import { executeSkillManage } from "./skills";
import { getEngineer } from "./storage";

const ActiveTurnBehaviorToolSchema = z
  .enum(["steer", "interrupt"])
  .optional()
  .describe(
    'Delivery mode when the recipient has a running turn. Omit or use "steer" (default) to steer the running turn; Paseo waits automatically if the provider cannot steer. Use "interrupt" only when explicitly asked to stop the running turn. Do not queue team messages.',
  );

export function normalizeToolActiveTurnBehavior(behavior?: unknown): "steer" | "interrupt" {
  return behavior === "interrupt" ? "interrupt" : "steer";
}

async function resolveCallerAttribution(
  context: AgentToolContext,
  prefetchedTeam?: WorkspaceTeamSnapshot | null,
): Promise<{
  fromLabel: string;
  fromAgentId: string;
  fromWorkspaceId: string | null;
  fromWorkspaceName: string | null;
  engineerSlug: string | null;
}> {
  const meta = extractAgentEngineerMetadata({ metadata: context.agent.metadata });
  const engineerSlug = meta?.engineerSlug ?? null;
  const fromLabel = engineerSlug
    ? `${meta?.engineerName || context.agent.title || engineerSlug} (@${engineerSlug})`
    : context.agent.title?.trim() || `Tab ${context.agent.id}`;

  let fromWorkspaceName: string | null = null;
  if (context.agent.workspaceId) {
    if (prefetchedTeam && prefetchedTeam.workspaceId === context.agent.workspaceId) {
      fromWorkspaceName = prefetchedTeam.workspaceName;
    } else {
      const ws = await resolveWorkspaceContext(
        context.paseo,
        context.agent.workspaceId,
        context.agent.cwd,
      ).catch(() => null);
      fromWorkspaceName = ws?.workspaceName ?? null;
    }
  }

  return {
    fromLabel,
    fromAgentId: context.agent.id,
    fromWorkspaceId: context.agent.workspaceId,
    fromWorkspaceName,
    engineerSlug,
  };
}

async function resolveTeamAndCaller(
  context: AgentToolContext,
  targetWorkspaceId: string,
): Promise<{
  team: WorkspaceTeamSnapshot;
  caller: Awaited<ReturnType<typeof resolveCallerAttribution>>;
}> {
  const isSameWorkspace = targetWorkspaceId === context.agent.workspaceId;
  if (isSameWorkspace) {
    const team = await listWorkspaceTeam(context.paseo, targetWorkspaceId, context.agent.cwd);
    const caller = await resolveCallerAttribution(context, team);
    return { team, caller };
  }

  const [team, caller] = await Promise.all([
    listWorkspaceTeam(context.paseo, targetWorkspaceId),
    resolveCallerAttribution(context),
  ]);
  return { team, caller };
}

export function createEngineerTools(): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: "engineers_list",
    title: "List Project Engineers",
    description:
      "List ONLY the Engineers assigned to this project (name, @slug, guilds, goal, when to call, and active tabs in this workspace). Only Engineers assigned to this project may be called. Pass scope='all_workspaces' only when explicitly locating an active Engineer in another workspace.",
    input: z.object({
      scope: z.enum(["workspace", "all_workspaces"]).optional(),
      guild: z.string().optional(),
    }),
    async execute(input, context) {
      const scope = input.scope ?? "workspace";
      const guildFilter = input.guild ? slugify(input.guild.replace(/^@+/, "")) : null;

      if (scope === "all_workspaces") {
        const allActive = await listAllWorkspacesActiveEngineers(context.paseo);
        const filtered = guildFilter
          ? allActive.filter((item) =>
              item.guilds.some((guild) => slugify(guild) === guildFilter),
            )
          : allActive;

        const lines =
          filtered.length === 0
            ? [
                guildFilter
                  ? `No active Engineers in guild @${guildFilter} across workspaces.`
                  : "No active Engineers found across workspaces.",
              ]
            : filtered.map((item) => {
                const wsLabel = item.instance.workspaceName
                  ? `${item.instance.workspaceName} (${item.instance.workspaceId})`
                  : item.instance.workspaceId || "unknown workspace";
                const guildText = item.guilds.length > 0 ? ` [${item.guilds.join(", ")}]` : "";
                return `- ${item.engineerName} (@${item.engineerSlug})${guildText} - workspace: ${wsLabel} - agentId: ${item.instance.agentId} (${item.instance.status})`;
              });

        return {
          text: lines.join("\n"),
          structuredContent: {
            scope,
            guild: guildFilter,
            activeEngineers: filtered,
          },
        };
      }

      const workspaceId = context.agent.workspaceId;
      if (!workspaceId) {
        return {
          isError: true,
          text: "Current session is not attached to a workspace. Pass scope='all_workspaces' to list Engineers across workspaces.",
        };
      }

      const team = await listWorkspaceTeam(context.paseo, workspaceId, context.agent.cwd);
      const entries = guildFilter
        ? team.assigned.filter((entry) => engineerGuildSlugs(entry.engineer).includes(guildFilter))
        : team.assigned;

      if (entries.length === 0) {
        return {
          text: guildFilter
            ? `No Engineers in guild @${guildFilter} are assigned to this project.`
            : "No Engineers are assigned to this project.",
          structuredContent: {
            scope,
            workspaceId,
            projectName: team.projectName,
            assigned: [],
            guilds: team.guilds,
          },
        };
      }

      const lines = entries.map((entry) => {
        const { engineer, activeInstances } = entry;
        const guildText = engineer.guilds.length > 0 ? engineer.guilds.join(", ") : "none";
        const activeText =
          activeInstances.length > 0
            ? activeInstances
                .map((inst) => `${inst.agentId} (${inst.status})`)
                .join(", ")
            : "inactive";
        const parts = [
          `- ${engineer.name} (@${engineer.slug}) | Guilds: ${guildText} | Active: ${activeText}`,
        ];
        if (engineer.goal.trim()) {
          parts.push(`  Goal: ${engineer.goal.trim().replace(/\s+/g, " ")}`);
        }
        if (engineer.whenToCall.trim()) {
          parts.push(`  When to call: ${engineer.whenToCall.trim().replace(/\s+/g, " ")}`);
        }
        return parts.join("\n");
      });

      return {
        text: lines.join("\n"),
        structuredContent: {
          scope,
          workspaceId,
          workspaceName: team.workspaceName,
          projectName: team.projectName,
          assigned: entries,
          guilds: team.guilds,
        },
      };
    },
  });

  const callTool = defineAgentTool({
    name: "engineers_call",
    title: "Call Project Engineer",
    description:
      'Call an Engineer assigned to this project by @slug or name in the current workspace (or another workspaceId). Cross-workspace calls require assignment to both projects. Messages an existing active tab by default instead of spawning a duplicate; starts a new tab only if inactive or forceNew is true. Messages steer a running turn by default (omit activeTurnBehavior to steer; use "interrupt" only when explicitly asked to stop a running turn).',
    input: z.object({
      engineer: z.string().min(1),
      message: z.string().min(1),
      workspaceId: z.string().optional(),
      forceNew: z.boolean().optional(),
      activeTurnBehavior: ActiveTurnBehaviorToolSchema,
    }),
    async execute(input, context) {
      const callerWorkspaceId = context.agent.workspaceId;
      if (!callerWorkspaceId) {
        return { isError: true, text: "A current workspace is required to call an Engineer." };
      }

      try {
        const targetWorkspaceId = input.workspaceId?.trim() || callerWorkspaceId;
        // A tool caller's cwd is not evidence of project membership.
        const callerTeam = await listWorkspaceTeam(context.paseo, callerWorkspaceId);

        let team = callerTeam;
        if (targetWorkspaceId !== callerWorkspaceId) {
          await resolveBoundTeam(context.paseo, callerTeam);
          team = await listWorkspaceTeam(context.paseo, targetWorkspaceId);
          // Resolve the destination name once, then check the exact identity in the caller's roster.
          const target = findEngineerByHandle(team.assigned, input.engineer);
          if (!target || !callerTeam.assigned.some(({ engineer }) => engineer.slug === target.engineer.slug)) {
            return { isError: true, text: "The Engineer must be assigned to both the current and destination projects." };
          }
        }
        const caller = await resolveCallerAttribution(context, callerTeam);
        const result = await startOrMessageEngineer(context.paseo, {
          workspaceId: targetWorkspaceId,
          engineerSlug: input.engineer,
          message: input.message,
          fromAgentId: caller.fromAgentId,
          fromLabel: caller.fromLabel,
          fromWorkspaceName: caller.fromWorkspaceName,
          forceNew: input.forceNew,
          source: "tool",
          skipAgentId: context.agent.id,
          activeTurnBehavior: normalizeToolActiveTurnBehavior(input.activeTurnBehavior),
          team,
        });

        const verb = result.action === "started" ? "Started" : "Messaged";
        return {
          text: `${verb} ${result.engineerName} (@${result.engineerSlug}) in workspace ${result.workspaceId} (agentId: ${result.agentId}).`,
          structuredContent: result,
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  const messageTool = defineAgentTool({
    name: "engineers_message",
    title: "Message Active Project Engineer",
    description:
      'Send a direct message with sender attribution to an already-active Engineer assigned to this project (by @slug/name) or reply to an exact agentId. Does not spawn a new tab. Messages steer a running turn by default (omit activeTurnBehavior to steer; use "interrupt" only when explicitly asked to stop a running turn).',
    input: z.object({
      engineer: z.string().optional(),
      agentId: z.string().optional(),
      message: z.string().min(1),
      workspaceId: z.string().optional(),
      activeTurnBehavior: ActiveTurnBehaviorToolSchema,
    }),
    async execute(input, context) {
      if (!input.engineer?.trim() && !input.agentId?.trim()) {
        return {
          isError: true,
          text: "Provide either 'engineer' (slug/name) or 'agentId' to send a message.",
        };
      }

      if (input.agentId?.trim()) {
        const targetAgentId = input.agentId.trim();
        if (targetAgentId === context.agent.id) {
          return {
            isError: true,
            text: "INVALID: Cannot send a message to yourself.",
          };
        }

        const refreshedTarget = await context.paseo.agents
          .ref(targetAgentId)
          .refresh()
          .catch(() => null);
        if (refreshedTarget?.agent) {
          const targetAgent = refreshedTarget.agent;
          if (
            targetAgent.background ||
            targetAgent.internal ||
            targetAgent.archivedAt ||
            isDreamAgent(targetAgent)
          ) {
            return {
              isError: true,
              text: `DISABLED: Refusing to message background, internal, archived, or dream helper agent "${targetAgentId}".`,
            };
          }
        }

        const caller = await resolveCallerAttribution(context);
        const formatted = formatAttributedMessage({
          message: input.message,
          fromLabel: caller.fromLabel,
          fromAgentId: caller.fromAgentId,
          fromWorkspaceName: caller.fromWorkspaceName,
        });
        try {
          await context.paseo.agents.ref(targetAgentId).send(formatted, {
            activeTurnBehavior: normalizeToolActiveTurnBehavior(input.activeTurnBehavior),
            sourceAgentId: caller.fromAgentId,
          });
          return {
            text: `Messaged active Engineer tab ${targetAgentId}.`,
            structuredContent: {
              action: "messaged",
              agentId: targetAgentId,
              workspaceId: input.workspaceId?.trim() || caller.fromWorkspaceId,
            },
          };
        } catch (error) {
          return {
            isError: true,
            text: `Failed to message agentId "${targetAgentId}": ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }

      const targetWorkspaceId = input.workspaceId?.trim() || context.agent.workspaceId;
      if (!targetWorkspaceId) {
        return {
          isError: true,
          text: "No workspaceId available. Provide workspaceId or an exact agentId.",
        };
      }

      const { team, caller } = await resolveTeamAndCaller(context, targetWorkspaceId);
      const handle = input.engineer!.trim();
      const entry = findEngineerByHandle(team.assigned, handle);
      if (!entry) {
        const assignedHandles = team.assigned.map((e) => `@${e.engineer.slug}`).join(", ");
        return {
          isError: true,
          text: `Engineer "${handle}" is not assigned to this project. You may only work with Engineers assigned to this project: ${assignedHandles || "none"}.`,
        };
      }
      const targetSlug = entry.engineer.slug;
      const activeInstances = entry.activeInstances.filter(
        (inst) => inst.agentId !== context.agent.id,
      );

      if (activeInstances.length === 0) {
        return {
          isError: true,
          text: `Engineer "@${targetSlug}" is assigned to this project but is not currently active in workspace ${targetWorkspaceId}. Use engineers_call to start them.`,
        };
      }

      const target = activeInstances[0]!;
      const formatted = formatAttributedMessage({
        message: input.message,
        fromLabel: caller.fromLabel,
        fromAgentId: caller.fromAgentId,
        fromWorkspaceName: caller.fromWorkspaceName,
      });

      try {
        await context.paseo.agents.ref(target.agentId).send(formatted, {
          activeTurnBehavior: normalizeToolActiveTurnBehavior(input.activeTurnBehavior),
          sourceAgentId: caller.fromAgentId,
        });
        const displayName = entry.engineer.name || target.title || targetSlug;
        return {
          text: `Messaged ${displayName} (@${targetSlug}) in workspace ${targetWorkspaceId} (agentId: ${target.agentId}).`,
          structuredContent: {
            action: "messaged",
            agentId: target.agentId,
            engineerSlug: targetSlug,
            engineerName: displayName,
            workspaceId: targetWorkspaceId,
          },
        };
      } catch (error) {
        return {
          isError: true,
          text: `Failed to message @${targetSlug}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },
  });

  const messageGuildTool = defineAgentTool({
    name: "engineers_message_guild",
    title: "Message Project Engineer Guild",
    description:
      'Send a message with sender attribution to all currently active Engineers assigned to this project who belong to a guild in the current workspace (or another workspaceId). Messages steer a running turn by default (omit activeTurnBehavior to steer; use "interrupt" only when explicitly asked to stop a running turn).',
    input: z.object({
      guild: z.string().min(1),
      message: z.string().min(1),
      workspaceId: z.string().optional(),
      activeTurnBehavior: ActiveTurnBehaviorToolSchema,
    }),
    async execute(input, context) {
      const targetWorkspaceId = input.workspaceId?.trim() || context.agent.workspaceId;
      if (!targetWorkspaceId) {
        return {
          isError: true,
          text: "No workspaceId available. Provide workspaceId explicitly.",
        };
      }

      const { team, caller } = await resolveTeamAndCaller(context, targetWorkspaceId);
      const result = await messageGuild(context.paseo, {
        workspaceId: targetWorkspaceId,
        guild: input.guild,
        message: input.message,
        fromAgentId: caller.fromAgentId,
        fromLabel: caller.fromLabel,
        fromWorkspaceName: caller.fromWorkspaceName,
        source: "tool",
        activeTurnBehavior: normalizeToolActiveTurnBehavior(input.activeTurnBehavior),
        team,
      });

      const lines: string[] = [];
      if (result.deliveries.length > 0) {
        lines.push(
          `Notified ${result.deliveries.length} active Engineer${result.deliveries.length === 1 ? "" : "s"} in guild "${result.guild}": ${result.deliveries.map((d) => `${d.engineerName} (@${d.engineerSlug}, ${d.agentId})`).join(", ")}.`,
        );
      }
      for (const warning of result.warnings) {
        lines.push(`Warning: ${warning}`);
      }

      return {
        text: lines.join("\n") || `No active Engineers notified for guild "${result.guild}".`,
        structuredContent: result,
        isError: result.deliveries.length === 0 && result.warnings.length > 0,
      };
    },
  });

  const getContextTool = defineAgentTool({
    name: "engineers_get_context",
    title: "Get Engineer Context",
    description:
      "Return this Engineer's full global definition, project-specific instructions, and the current workspace's Engineering Team roster.",
    input: z.object({}),
    async execute(_input, context) {
      let meta = extractAgentEngineerMetadata({ metadata: context.agent.metadata });
      if (!meta) {
        const refreshed = await context.paseo.agents
          .ref(context.agent.id)
          .refresh()
          .catch(() => null);
        if (refreshed?.agent) {
          meta = extractAgentEngineerMetadata({
            labels: refreshed.agent.labels,
            metadata: refreshed.agent.metadata,
          });
        }
      }

      const team = context.agent.workspaceId
        ? await listWorkspaceTeam(context.paseo, context.agent.workspaceId, context.agent.cwd)
        : null;

      const assignedEntry =
        meta && team ? findEngineerByHandle(team.assigned, meta.engineerSlug) : null;
      const engineer =
        assignedEntry?.engineer ?? (meta ? await getEngineer(meta.engineerSlug) : null);
      const projectInstructions = assignedEntry?.projectInstructions ?? "";

      let verifiedProjectPath: string | null = null;
      if (context.agent.workspaceId) {
        const bound = await resolveBoundWorkspace(
          context.paseo,
          context.agent.workspaceId,
        ).catch(() => null);
        verifiedProjectPath = bound?.projectPath ?? null;
      }

      const resolvedContext = await resolveEngineerContext({
        paseo: context.paseo,
        engineer,
        assigned: team?.assigned ?? [],
        assignment:
          assignedEntry && team
            ? (team.assignments[assignedEntry.engineer.slug] ?? {
                instructions: projectInstructions,
              })
            : null,
        projectPath: verifiedProjectPath,
        projectName: team?.projectName ?? null,
        isAssignedEngineer: Boolean(assignedEntry && verifiedProjectPath),
      });

      const lines: string[] = [];
      if (engineer) {
        lines.push(`Engineer: ${engineer.name} (@${engineer.slug})`);
        if (engineer.guilds.length > 0) {
          lines.push(`Guilds: ${engineer.guilds.join(", ")}`);
        }
        if (engineer.goal.trim()) {
          lines.push(`\nGoal:\n${engineer.goal.trim()}`);
        }
        if (engineer.jobDescription.trim()) {
          lines.push(`\nJob Description:\n${engineer.jobDescription.trim()}`);
        }
        if (engineer.successCriteria?.trim()) {
          lines.push(`\nSuccess Criteria:\n${engineer.successCriteria.trim()}`);
        }
        if (engineer.whenToCall.trim()) {
          lines.push(`\nWhen to Call:\n${engineer.whenToCall.trim()}`);
        }
        if (engineer.whatNotToDo.trim()) {
          lines.push(`\nWhat Not to Do:\n${engineer.whatNotToDo.trim()}`);
        }
        if (projectInstructions.trim()) {
          lines.push(`\nProject-Specific Instructions:\n${projectInstructions.trim()}`);
        }
        if (resolvedContext.knowledgePrompt) {
          lines.push(`\n${resolvedContext.knowledgePrompt}`);
        }
        if (resolvedContext.skillsPrompt) {
          lines.push(`\n${resolvedContext.skillsPrompt}`);
        }
      } else {
        lines.push("This tab is not running as a configured Engineer.");
      }

      if (team && team.assigned.length > 0) {
        lines.push(
          `\nProject Team (${team.projectName || team.workspaceName || team.workspaceId}):`,
        );
        for (const entry of team.assigned) {
          const activeLabel =
            entry.activeInstances.length > 0
              ? `active (${entry.activeInstances.map((i) => i.agentId).join(", ")})`
              : "inactive";
          lines.push(`- ${entry.engineer.name} (@${entry.engineer.slug}) - ${activeLabel}`);
        }
      } else {
        lines.push("\nProject Team: no Engineers assigned to this project.");
      }

      return {
        text: lines.join("\n"),
        structuredContent: {
          engineer,
          projectInstructions,
          workspaceId: context.agent.workspaceId,
          projectName: team?.projectName ?? null,
          assigned: team?.assigned ?? [],
          guilds: team?.guilds ?? [],
          contextFingerprint: resolvedContext.contextFingerprint,
          activeSkills: resolvedContext.activeSkills,
          globalMemoryEnabled: resolvedContext.globalMemoryEnabled,
          projectMemoryEnabled: resolvedContext.projectMemoryEnabled,
          globalSkillsEnabled: resolvedContext.globalSkillsEnabled,
          projectSkillsEnabled: resolvedContext.projectSkillsEnabled,
        },
      };
    },
  });

  const skillManageTool = defineAgentTool({
    name: "engineers_skill_manage",
    title: "Manage Engineer Skills",
    description:
      "List, read, create, patch, edit, delete, or manage supporting files in Engineer skills across project (default), global, or shared scopes. Newly created shared skills start pending until enabled by a user in the UI.",
    input: z.object({
      action: z.enum([
        "list",
        "read",
        "create",
        "patch",
        "edit",
        "delete",
        "write_file",
        "remove_file",
      ]),
      scope: z.enum(["project", "global", "shared"]).optional(),
      id: z.string().optional(),
      path: z.string().optional(),
      text: z.string().optional(),
      oldText: z.string().optional(),
      newText: z.string().optional(),
      expectedRevision: z.string().nullable().optional(),
    }),
    async execute(input, context) {
      try {
        const result = await executeSkillManage(input, context);
        return {
          text: result.text,
          structuredContent: result.structuredContent,
        };
      } catch (error) {
        return {
          isError: true,
          text: error instanceof Error ? error.message : String(error),
        };
      }
    },
  });

  return [listTool, callTool, messageTool, messageGuildTool, getContextTool, skillManageTool];
}
