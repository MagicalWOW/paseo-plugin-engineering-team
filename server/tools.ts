import {
  defineAgentTool,
  type AgentToolContext,
  type AgentToolDefinition,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import { slugify, workerTeamSlugs } from "../shared/types";
import { resolveWorkerContext } from "./context-resolver";
import { extractAgentWorkerMetadata, isDreamAgent } from "./knowledge";
import {
  findWorkerByHandle,
  listAllWorkspacesActiveWorkers,
  listWorkspaceWorkforce,
  messageTeam,
  resolveBoundWorkforce,
  resolveWorkspaceContext,
  startOrMessageWorker,
  type WorkspaceWorkforceSnapshot,
} from "./orchestrator";
import { formatAttributedMessage } from "./prompts";
import { executeSkillManage } from "./skills";
import { getWorker } from "./storage";

const ActiveTurnBehaviorToolSchema = z
  .enum(["steer", "interrupt"])
  .optional()
  .describe(
    'Delivery mode when the recipient has a running turn. Omit or use "steer" (default) to steer the running turn; Paseo waits automatically if the provider cannot steer. Use "interrupt" only when explicitly asked to stop the running turn. Do not queue workforce messages.',
  );

export function normalizeToolActiveTurnBehavior(behavior?: unknown): "steer" | "interrupt" {
  return behavior === "interrupt" ? "interrupt" : "steer";
}

async function resolveCallerAttribution(
  context: AgentToolContext,
  prefetchedWorkforce?: WorkspaceWorkforceSnapshot | null,
): Promise<{
  fromLabel: string;
  fromAgentId: string;
  fromWorkspaceId: string | null;
  fromWorkspaceName: string | null;
  workerSlug: string | null;
}> {
  const meta = extractAgentWorkerMetadata({ metadata: context.agent.metadata });
  const workerSlug = meta?.workerSlug ?? null;
  const fromLabel = workerSlug
    ? `${meta?.workerName || context.agent.title || workerSlug} (@${workerSlug})`
    : context.agent.title?.trim() || `Tab ${context.agent.id}`;

  let fromWorkspaceName: string | null = null;
  if (context.agent.workspaceId) {
    if (prefetchedWorkforce?.workspaceId === context.agent.workspaceId) {
      fromWorkspaceName = prefetchedWorkforce.workspaceName;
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
    workerSlug,
  };
}

async function resolveWorkforceAndCaller(
  context: AgentToolContext,
  targetWorkspaceId: string,
): Promise<{
  workforce: WorkspaceWorkforceSnapshot;
  caller: Awaited<ReturnType<typeof resolveCallerAttribution>>;
}> {
  if (targetWorkspaceId === context.agent.workspaceId) {
    const workforce = await listWorkspaceWorkforce(
      context.paseo,
      targetWorkspaceId,
      context.agent.cwd,
    );
    return { workforce, caller: await resolveCallerAttribution(context, workforce) };
  }
  const [workforce, caller] = await Promise.all([
    listWorkspaceWorkforce(context.paseo, targetWorkspaceId),
    resolveCallerAttribution(context),
  ]);
  return { workforce, caller };
}

export function createFactoryTools(): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: "factory_list",
    title: "List Project Workers",
    description:
      "List ONLY the Workers assigned to this project (name, @slug, teams, goal, when to call, and active tabs in this workspace). Only Workers assigned to this project may be called. Pass scope='all_workspaces' only when explicitly locating an active Worker in another workspace.",
    input: z.object({
      scope: z.enum(["workspace", "all_workspaces"]).optional(),
      team: z.string().optional(),
    }),
    async execute(input, context) {
      const scope = input.scope ?? "workspace";
      const teamFilter = input.team ? slugify(input.team.replace(/^@+/, "")) : null;

      if (scope === "all_workspaces") {
        const allActive = await listAllWorkspacesActiveWorkers(context.paseo);
        const filtered = teamFilter
          ? allActive.filter((item) => item.teams.some((team) => slugify(team) === teamFilter))
          : allActive;

        const lines =
          filtered.length === 0
            ? [
                teamFilter
                  ? `No active Workers in team @${teamFilter} across workspaces.`
                  : "No active Workers found across workspaces.",
              ]
            : filtered.map((item) => {
                const wsLabel = item.instance.workspaceName
                  ? `${item.instance.workspaceName} (${item.instance.workspaceId})`
                  : item.instance.workspaceId || "unknown workspace";
                const teamText = item.teams.length > 0 ? ` [${item.teams.join(", ")}]` : "";
                return `- ${item.workerName} (@${item.workerSlug})${teamText} - workspace: ${wsLabel} - agentId: ${item.instance.agentId} (${item.instance.status})`;
              });

        return {
          text: lines.join("\n"),
          structuredContent: { scope, team: teamFilter, activeWorkers: filtered },
        };
      }

      const workspaceId = context.agent.workspaceId;
      if (!workspaceId) {
        return {
          isError: true,
          text: "Current session is not attached to a workspace. Pass scope='all_workspaces' to list Workers across workspaces.",
        };
      }

      const workforce = await listWorkspaceWorkforce(context.paseo, workspaceId, context.agent.cwd);
      const entries = teamFilter
        ? workforce.assigned.filter((entry) => workerTeamSlugs(entry.worker).includes(teamFilter))
        : workforce.assigned;

      if (entries.length === 0) {
        return {
          text: teamFilter
            ? `No Workers in team @${teamFilter} are assigned to this project.`
            : "No Workers are assigned to this project.",
          structuredContent: {
            scope,
            workspaceId,
            projectName: workforce.projectName,
            assigned: [],
            teams: workforce.teams,
          },
        };
      }

      const lines = entries.map(({ worker, activeInstances }) => {
        const teamText = worker.teams.length > 0 ? worker.teams.join(", ") : "none";
        const activeText =
          activeInstances.length > 0
            ? activeInstances.map((inst) => `${inst.agentId} (${inst.status})`).join(", ")
            : "inactive";
        const parts = [
          `- ${worker.name} (@${worker.slug}) | Teams: ${teamText} | Active: ${activeText}`,
        ];
        if (worker.goal.trim()) parts.push(`  Goal: ${worker.goal.trim().replace(/\s+/g, " ")}`);
        if (worker.whenToCall.trim()) {
          parts.push(`  When to call: ${worker.whenToCall.trim().replace(/\s+/g, " ")}`);
        }
        return parts.join("\n");
      });

      return {
        text: lines.join("\n"),
        structuredContent: {
          scope,
          workspaceId,
          workspaceName: workforce.workspaceName,
          projectName: workforce.projectName,
          assigned: entries,
          teams: workforce.teams,
        },
      };
    },
  });

  const callTool = defineAgentTool({
    name: "factory_call",
    title: "Call Project Worker",
    description:
      'Call a Worker assigned to this project by @slug or name in the current workspace (or another workspaceId). Cross-workspace calls require assignment to both projects. Messages an existing active tab by default instead of spawning a duplicate; starts a new tab only if inactive or forceNew is true. Messages steer a running turn by default (omit activeTurnBehavior to steer; use "interrupt" only when explicitly asked to stop a running turn).',
    input: z.object({
      worker: z.string().min(1),
      message: z.string().min(1),
      workspaceId: z.string().optional(),
      forceNew: z.boolean().optional(),
      activeTurnBehavior: ActiveTurnBehaviorToolSchema,
    }),
    async execute(input, context) {
      const callerWorkspaceId = context.agent.workspaceId;
      if (!callerWorkspaceId) {
        return { isError: true, text: "A current workspace is required to call a Worker." };
      }

      try {
        const targetWorkspaceId = input.workspaceId?.trim() || callerWorkspaceId;
        // A tool caller's cwd is not evidence of project membership.
        const callerWorkforce = await listWorkspaceWorkforce(context.paseo, callerWorkspaceId);

        let workforce = callerWorkforce;
        if (targetWorkspaceId !== callerWorkspaceId) {
          await resolveBoundWorkforce(context.paseo, callerWorkforce);
          workforce = await listWorkspaceWorkforce(context.paseo, targetWorkspaceId);
          const target = findWorkerByHandle(workforce.assigned, input.worker);
          if (
            !target ||
            !callerWorkforce.assigned.some(({ worker }) => worker.slug === target.worker.slug)
          ) {
            return {
              isError: true,
              text: "The Worker must be assigned to both the current and destination projects.",
            };
          }
        }
        const caller = await resolveCallerAttribution(context, callerWorkforce);
        const result = await startOrMessageWorker(context.paseo, {
          workspaceId: targetWorkspaceId,
          workerSlug: input.worker,
          message: input.message,
          fromAgentId: caller.fromAgentId,
          fromLabel: caller.fromLabel,
          fromWorkspaceName: caller.fromWorkspaceName,
          forceNew: input.forceNew,
          source: "tool",
          skipAgentId: context.agent.id,
          activeTurnBehavior: normalizeToolActiveTurnBehavior(input.activeTurnBehavior),
          workforce,
        });

        const verb = result.action === "started" ? "Started" : "Messaged";
        return {
          text: `${verb} ${result.workerName} (@${result.workerSlug}) in workspace ${result.workspaceId} (agentId: ${result.agentId}).`,
          structuredContent: result,
        };
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  const messageTool = defineAgentTool({
    name: "factory_message",
    title: "Message Active Project Worker",
    description:
      'Send a direct message with sender attribution to an already-active Worker assigned to this project (by @slug/name) or reply to an exact agentId. Does not spawn a new tab. Messages steer a running turn by default (omit activeTurnBehavior to steer; use "interrupt" only when explicitly asked to stop a running turn).',
    input: z.object({
      worker: z.string().optional(),
      agentId: z.string().optional(),
      message: z.string().min(1),
      workspaceId: z.string().optional(),
      activeTurnBehavior: ActiveTurnBehaviorToolSchema,
    }),
    async execute(input, context) {
      if (!input.worker?.trim() && !input.agentId?.trim()) {
        return {
          isError: true,
          text: "Provide either 'worker' (slug/name) or 'agentId' to send a message.",
        };
      }

      if (input.agentId?.trim()) {
        const targetAgentId = input.agentId.trim();
        if (targetAgentId === context.agent.id) {
          return { isError: true, text: "INVALID: Cannot send a message to yourself." };
        }

        const [refreshedTarget, caller] = await Promise.all([
          context.paseo.agents.ref(targetAgentId).refresh().catch(() => null),
          resolveCallerAttribution(context),
        ]);
        const targetAgent = refreshedTarget?.agent;
        if (
          targetAgent &&
          (targetAgent.background ||
            targetAgent.internal ||
            targetAgent.archivedAt ||
            isDreamAgent(targetAgent))
        ) {
          return {
            isError: true,
            text: `DISABLED: Refusing to message background, internal, archived, or dream helper agent "${targetAgentId}".`,
          };
        }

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
            text: `Messaged active Worker tab ${targetAgentId}.`,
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

      const { workforce, caller } = await resolveWorkforceAndCaller(context, targetWorkspaceId);
      const handle = input.worker!.trim();
      const entry = findWorkerByHandle(workforce.assigned, handle);
      if (!entry) {
        const assignedHandles = workforce.assigned.map((e) => `@${e.worker.slug}`).join(", ");
        return {
          isError: true,
          text: `Worker "${handle}" is not assigned to this project. You may only work with Workers assigned to this project: ${assignedHandles || "none"}.`,
        };
      }
      const targetSlug = entry.worker.slug;
      const activeInstances = entry.activeInstances.filter((inst) => inst.agentId !== context.agent.id);
      if (activeInstances.length === 0) {
        return {
          isError: true,
          text: `Worker "@${targetSlug}" is assigned to this project but is not currently active in workspace ${targetWorkspaceId}. Use factory_call to start them.`,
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
        const displayName = entry.worker.name || target.title || targetSlug;
        return {
          text: `Messaged ${displayName} (@${targetSlug}) in workspace ${targetWorkspaceId} (agentId: ${target.agentId}).`,
          structuredContent: {
            action: "messaged",
            agentId: target.agentId,
            workerSlug: targetSlug,
            workerName: displayName,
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

  const messageTeamTool = defineAgentTool({
    name: "factory_message_team",
    title: "Message Project Worker Team",
    description:
      'Send a message with sender attribution to all currently active Workers assigned to this project who belong to a team in the current workspace (or another workspaceId). Messages steer a running turn by default (omit activeTurnBehavior to steer; use "interrupt" only when explicitly asked to stop a running turn).',
    input: z.object({
      team: z.string().min(1),
      message: z.string().min(1),
      workspaceId: z.string().optional(),
      activeTurnBehavior: ActiveTurnBehaviorToolSchema,
    }),
    async execute(input, context) {
      const targetWorkspaceId = input.workspaceId?.trim() || context.agent.workspaceId;
      if (!targetWorkspaceId) {
        return { isError: true, text: "No workspaceId available. Provide workspaceId explicitly." };
      }

      const { workforce, caller } = await resolveWorkforceAndCaller(context, targetWorkspaceId);
      const result = await messageTeam(context.paseo, {
        workspaceId: targetWorkspaceId,
        team: input.team,
        message: input.message,
        fromAgentId: caller.fromAgentId,
        fromLabel: caller.fromLabel,
        fromWorkspaceName: caller.fromWorkspaceName,
        source: "tool",
        activeTurnBehavior: normalizeToolActiveTurnBehavior(input.activeTurnBehavior),
        workforce,
      });

      const lines: string[] = [];
      if (result.deliveries.length > 0) {
        lines.push(
          `Notified ${result.deliveries.length} active Worker${result.deliveries.length === 1 ? "" : "s"} in team "${result.team}": ${result.deliveries.map((d) => `${d.workerName} (@${d.workerSlug}, ${d.agentId})`).join(", ")}.`,
        );
      }
      for (const warning of result.warnings) lines.push(`Warning: ${warning}`);

      return {
        text: lines.join("\n") || `No active Workers notified for team "${result.team}".`,
        structuredContent: result,
        isError: result.deliveries.length === 0 && result.warnings.length > 0,
      };
    },
  });

  const getContextTool = defineAgentTool({
    name: "factory_get_context",
    title: "Get Worker Context",
    description:
      "Return this Worker's full global definition and the current workspace's Factory Workforce roster.",
    input: z.object({}),
    async execute(_input, context) {
      let meta = extractAgentWorkerMetadata({ metadata: context.agent.metadata });
      const [refreshed, workforce] = await Promise.all([
        meta
          ? Promise.resolve(null)
          : context.paseo.agents.ref(context.agent.id).refresh().catch(() => null),
        context.agent.workspaceId
          ? listWorkspaceWorkforce(context.paseo, context.agent.workspaceId, context.agent.cwd)
          : Promise.resolve(null),
      ]);
      if (!meta && refreshed?.agent) {
        meta = extractAgentWorkerMetadata({
          labels: refreshed.agent.labels,
          metadata: refreshed.agent.metadata,
        });
      }

      const assignedEntry =
        meta && workforce ? findWorkerByHandle(workforce.assigned, meta.workerSlug) : null;
      const [worker, bound] = await Promise.all([
        assignedEntry?.worker
          ? Promise.resolve(assignedEntry.worker)
          : meta
            ? getWorker(meta.workerSlug)
            : Promise.resolve(null),
        workforce ? resolveBoundWorkforce(context.paseo, workforce).catch(() => null) : Promise.resolve(null),
      ]);
      const verifiedProjectPath = bound?.projectPath ?? null;

      const resolvedContext = await resolveWorkerContext({
        paseo: context.paseo,
        worker,
        assigned: workforce?.assigned ?? [],
        assignment:
          assignedEntry && workforce ? (workforce.assignments[assignedEntry.worker.slug] ?? {}) : null,
        projectPath: verifiedProjectPath,
        projectName: workforce?.projectName ?? null,
        isAssignedWorker: Boolean(assignedEntry && verifiedProjectPath),
      });

      const lines: string[] = [];
      if (worker) {
        lines.push(`Worker: ${worker.name} (@${worker.slug})`);
        if (worker.teams.length > 0) lines.push(`Teams: ${worker.teams.join(", ")}`);
        for (const [label, value] of [
          ["Goal", worker.goal],
          ["Job Description", worker.jobDescription],
          ["Success Criteria", worker.successCriteria],
          ["When to Call", worker.whenToCall],
          ["What Not to Do", worker.whatNotToDo],
        ] as const) {
          if (value?.trim()) lines.push(`\n${label}:\n${value.trim()}`);
        }
        if (resolvedContext.knowledgePrompt) lines.push(`\n${resolvedContext.knowledgePrompt}`);
        if (resolvedContext.skillsPrompt) lines.push(`\n${resolvedContext.skillsPrompt}`);
      } else {
        lines.push("This tab is not running as a configured Worker.");
      }

      if (workforce && workforce.assigned.length > 0) {
        lines.push(
          `\nProject Workforce (${workforce.projectName || workforce.workspaceName || workforce.workspaceId}):`,
        );
        for (const entry of workforce.assigned) {
          const activeLabel =
            entry.activeInstances.length > 0
              ? `active (${entry.activeInstances.map((i) => i.agentId).join(", ")})`
              : "inactive";
          lines.push(`- ${entry.worker.name} (@${entry.worker.slug}) - ${activeLabel}`);
        }
      } else {
        lines.push("\nProject Workforce: no Workers assigned to this project.");
      }

      return {
        text: lines.join("\n"),
        structuredContent: {
          worker,
          workspaceId: context.agent.workspaceId,
          projectName: workforce?.projectName ?? null,
          assigned: workforce?.assigned ?? [],
          teams: workforce?.teams ?? [],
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
    name: "factory_skill_manage",
    title: "Manage Worker Skills",
    description:
      "List, read, create, patch, edit, delete, or manage supporting files in Worker skills across project (default) or global scopes.",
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
      scope: z.enum(["project", "global"]).optional(),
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
        return { text: result.text, structuredContent: result.structuredContent };
      } catch (error) {
        return { isError: true, text: error instanceof Error ? error.message : String(error) };
      }
    },
  });

  return [listTool, callTool, messageTool, messageTeamTool, getContextTool, skillManageTool];
}
