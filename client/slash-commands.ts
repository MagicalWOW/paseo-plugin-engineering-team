import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  dispatchTargetRpc,
  dreamStartRpc,
  learnRpc,
  listWorkersRpc,
  messageTeamRpc,
} from "../shared/rpc";
import {
  RESERVED_SLASH_COMMANDS,
  type RoutingDelivery,
  slugify,
  toSlashCommandName,
  WORKER_LABEL_KEY,
  WORKER_METADATA_KEY,
  WorkerAgentMetadataSchema,
} from "../shared/types";
import type { FactorySyncHub } from "./host-data";
import {
  type FactoryTranslator,
  messages,
  translateWithI18n,
} from "./i18n";

function getFocusedAgentId(workspaceLayout: PluginWorkspaceLayout): string | undefined {
  const state = workspaceLayout.get();
  if (!state.focusedTabId) return undefined;
  const focusedTab = state.tabs.find((tab) => tab.id === state.focusedTabId);
  if (!focusedTab || focusedTab.panelId !== "paseo/agent") return undefined;
  const agentId = focusedTab.params.agentId;
  return typeof agentId === "string" && agentId.length > 0 ? agentId : undefined;
}

function openDeliveredTabs(
  workspaceLayout: PluginWorkspaceLayout,
  deliveries: readonly RoutingDelivery[],
  hasMessage: boolean,
) {
  if (
    deliveries.length === 1 &&
    (deliveries[0].action === "started" || !hasMessage)
  ) {
    try {
      workspaceLayout.open(
        {
          panelId: "paseo/agent",
          params: { agentId: deliveries[0].agentId },
        },
        { intent: hasMessage ? "background" : "reveal" },
      );
    } catch {
      // Ignore if workspace layout is unavailable.
    }
  }
}

function surfaceWarningsIfUndelivered(
  deliveries: readonly RoutingDelivery[],
  warnings: readonly string[],
) {
  if (deliveries.length === 0 && warnings.length > 0) {
    throw new Error(warnings.join(" "));
  }
}

function parseTargetAndMessage(rawArgs: string): { target: string; message: string } {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { target: "", message: "" };
  }
  const match = trimmed.match(/^@?(\S+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    return { target: "", message: "" };
  }
  return {
    target: (match[1] ?? "").trim(),
    message: (match[2] ?? "").trim(),
  };
}

const DYNAMIC_WORKER_HINT = messages.message("slash.dynamicWorker.hint");
const DYNAMIC_TEAM_HINT = messages.message("slash.dynamicTeam.hint");
function registerSafeSlashCommand(
  client: PluginClientContext,
  contribution: Parameters<PluginClientContext["addSlashCommand"]>[0],
): PluginCleanup | null {
  try {
    return client.addSlashCommand(contribution);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[factory] Could not register slash command /${contribution.name}: ${message}`,
    );
    return null;
  }
}

function parseDreamScope(
  rawArgs: string,
  t: FactoryTranslator,
): "project" | "global" {
  const trimmed = rawArgs.trim().toLowerCase();
  if (!trimmed || trimmed === "project") return "project";
  if (trimmed === "global") return "global";
  throw new Error(t("slash.dream.usage"));
}

function parseLearnArgs(rawArgs: string): {
  scope: "project" | "global";
  instructions: string;
} {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { scope: "project", instructions: "" };
  }
  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    return { scope: "project", instructions: trimmed };
  }
  const first = (match[1] ?? "").toLowerCase();
  if (first === "project" || first === "global") {
    return {
      scope: first,
      instructions: (match[2] ?? "").trim(),
    };
  }
  return {
    scope: "project",
    instructions: trimmed,
  };
}

function assertWorkerAgent(
  agent: {
    metadata?: Readonly<Record<string, unknown>>;
    labels?: Readonly<Record<string, string>>;
  },
  commandName: string,
  t: FactoryTranslator,
): void {
  const parsed = WorkerAgentMetadataSchema.safeParse(
    agent.metadata?.[WORKER_METADATA_KEY],
  );
  const labelSlug =
    typeof agent.labels?.[WORKER_LABEL_KEY] === "string"
      ? agent.labels[WORKER_LABEL_KEY].trim()
      : "";
  if (!parsed.success && labelSlug.length === 0) {
    throw new Error(t("slash.workerTabRequired", { command: commandName }));
  }
}

function truncateDescription(text: string, maxLength = 72): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 3)}...`;
}

function runCleanups(cleanups: readonly PluginCleanup[]) {
  for (const cleanup of cleanups) {
    try {
      void cleanup();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

async function dispatchSlashTarget(
  client: PluginClientContext,
  workspace: { id: string },
  workspaceLayout: PluginWorkspaceLayout,
  target: string,
  message: string,
  openTabs: boolean,
) {
  const fromAgentId = getFocusedAgentId(workspaceLayout);
  const result = await client.rpc(dispatchTargetRpc, {
    workspaceId: workspace.id,
    target,
    ...(message ? { message } : {}),
    ...(fromAgentId ? { fromAgentId } : {}),
    source: "slash",
  });
  if (openTabs) openDeliveredTabs(workspaceLayout, result.deliveries, Boolean(message));
  surfaceWarningsIfUndelivered(result.deliveries, result.warnings);
}

export function registerFactorySlashCommands(
  client: PluginClientContext,
  syncHub: FactorySyncHub,
): () => void {
  const staticCleanups: PluginCleanup[] = [];
  let dynamicCleanups: PluginCleanup[] = [];
  let syncVersion = 0;
  let disposed = false;

  const t = translateWithI18n(client.i18n);

  const pushStatic = (cleanup: PluginCleanup | null) => {
    if (cleanup) {
      staticCleanups.push(cleanup);
    }
  };

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "worker",
      context: "workspace",
      description: messages.message("slash.worker.description"),
      argumentHint: messages.message("slash.worker.hint"),
      async onSubmit({ workspace, workspaceLayout, args }) {
        const { target, message } = parseTargetAndMessage(args);
        if (!target) {
          workspaceLayout.open({ panelId: "factory" });
          return;
        }
        await dispatchSlashTarget(client, workspace, workspaceLayout, target, message, true);
      },
    }),
  );

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "team",
      context: "workspace",
      description: messages.message("slash.team.description"),
      argumentHint: messages.message("slash.team.hint"),
      async onSubmit({ workspace, workspaceLayout, args }) {
        const { target: team, message } = parseTargetAndMessage(args);
        if (!team || !message) {
          throw new Error(t("slash.team.usage"));
        }
        const fromAgentId = getFocusedAgentId(workspaceLayout);
        const result = await client.rpc(messageTeamRpc, {
          workspaceId: workspace.id,
          team,
          message,
          ...(fromAgentId ? { fromAgentId } : {}),
          source: "slash",
        });
        surfaceWarningsIfUndelivered(result.deliveries, result.warnings);
      },
    }),
  );

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "dream",
      context: "agent",
      description: messages.message("slash.dream.description"),
      argumentHint: messages.message("slash.dream.hint"),
      async onSubmit({ workspace, agent, args }) {
        assertWorkerAgent(agent, "dream", t);
        const scope = parseDreamScope(args, t);
        await client.rpc(dreamStartRpc, {
          workspaceId: workspace.id,
          agentId: agent.id,
          scope,
        });
      },
    }),
  );

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "learn",
      context: "agent",
      description: messages.message("slash.learn.description"),
      argumentHint: messages.message("slash.learn.hint"),
      async onSubmit({ workspace, agent, args }) {
        assertWorkerAgent(agent, "learn", t);
        const { scope, instructions } = parseLearnArgs(args);
        await client.rpc(learnRpc, {
          workspaceId: workspace.id,
          agentId: agent.id,
          scope,
          instructions,
        });
      },
    }),
  );

  function clearDynamicCommands() {
    runCleanups(dynamicCleanups);
    dynamicCleanups = [];
  }

  async function syncDynamicCommands() {
    if (disposed) return;
    const currentVersion = ++syncVersion;
    try {
      const { workers } = await client.rpc(listWorkersRpc, {});
      if (disposed || currentVersion !== syncVersion) return;

      clearDynamicCommands();

      const registered = new Set<string>(RESERVED_SLASH_COMMANDS);
      const teamDisplayNames = new Map<string, string>();

      for (const worker of workers) {
        const slug = worker.slug.toLowerCase();
        const commandName = toSlashCommandName(slug);
        if (commandName && !registered.has(commandName)) {
          registered.add(commandName);
          const description = worker.goal
            ? truncateDescription(`${worker.name} - ${worker.goal}`)
            : messages.message("slash.dynamicWorker.description", {
                name: truncateDescription(worker.name, 48),
              });

          const cleanup = registerSafeSlashCommand(client, {
            name: commandName,
            context: "workspace",
            description,
            argumentHint: DYNAMIC_WORKER_HINT,
            async onSubmit({ workspace, workspaceLayout, args }) {
              await dispatchSlashTarget(client, workspace, workspaceLayout, slug, args.trim(), true);
            },
          });
          if (cleanup) {
            dynamicCleanups.push(cleanup);
          }
        }

        for (const team of worker.teams) {
          const teamSlug = slugify(team);
          if (teamSlug && !teamDisplayNames.has(teamSlug)) {
            teamDisplayNames.set(teamSlug, team);
          }
        }
      }

      for (const [teamSlug, displayName] of teamDisplayNames.entries()) {
        const commandName = toSlashCommandName(teamSlug);
        if (!commandName || registered.has(commandName)) continue;
        registered.add(commandName);

        const cleanup = registerSafeSlashCommand(client, {
          name: commandName,
          context: "workspace",
          description: messages.message("slash.dynamicTeam.description", {
            name: truncateDescription(displayName, 36),
          }),
          argumentHint: DYNAMIC_TEAM_HINT,
          async onSubmit({ workspace, workspaceLayout, args }) {
            const message = args.trim();
            if (!message) {
              throw new Error(
                t("slash.dynamicTeam.usage", { command: commandName }),
              );
            }
            await dispatchSlashTarget(client, workspace, workspaceLayout, teamSlug, message, false);
          },
        });
        if (cleanup) {
          dynamicCleanups.push(cleanup);
        }
      }
    } catch {
      // Ignore transient RPC failures; next factoryChanged event will retry.
    }
  }

  void syncDynamicCommands();

  const unsubscribe = syncHub.subscribe((event) => {
    if (event.reason === "workers" || event.reason === "sync") {
      void syncDynamicCommands();
    }
  });

  return () => {
    disposed = true;
    syncVersion += 1;
    unsubscribe();
    clearDynamicCommands();
    runCleanups(staticCleanups);
  };
}
