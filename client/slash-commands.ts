import type { PluginCleanup } from "@getpaseo/plugin";
import type {
  PluginClientContext,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  dispatchTargetRpc,
  dreamStartRpc,
  learnRpc,
  listEngineersRpc,
  messageGuildRpc,
} from "../shared/rpc";
import {
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  RESERVED_SLASH_COMMANDS,
  type RoutingDelivery,
  slugify,
  toSlashCommandName,
} from "../shared/types";
import type { TeamSyncHub } from "./host-data";
import {
  messages,
  type TeamTranslator,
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

const DYNAMIC_ENGINEER_HINT = messages.message("slash.dynamicEngineer.hint");
const DYNAMIC_GUILD_HINT = messages.message("slash.dynamicGuild.hint");
function registerSafeSlashCommand(
  client: PluginClientContext,
  contribution: Parameters<PluginClientContext["addSlashCommand"]>[0],
): PluginCleanup | null {
  try {
    return client.addSlashCommand(contribution);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[paseo-engineers] Could not register slash command /${contribution.name}: ${message}`,
    );
    return null;
  }
}

function parseDreamScope(
  rawArgs: string,
  t: TeamTranslator,
): "project" | "global" {
  const trimmed = rawArgs.trim().toLowerCase();
  if (!trimmed || trimmed === "project") return "project";
  if (trimmed === "global") return "global";
  throw new Error(t("slash.dream.usage"));
}

function parseLearnArgs(rawArgs: string): {
  scope: "project" | "global" | "shared";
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
  if (first === "project" || first === "global" || first === "shared") {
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

function assertEngineerAgent(
  agent: {
    metadata?: Readonly<Record<string, unknown>>;
    labels?: Readonly<Record<string, string>>;
  },
  commandName: string,
  t: TeamTranslator,
): void {
  const parsed = EngineerAgentMetadataSchema.safeParse(
    agent.metadata?.[ENGINEER_METADATA_KEY],
  );
  const labelSlug =
    typeof agent.labels?.[ENGINEER_LABEL_KEY] === "string"
      ? agent.labels[ENGINEER_LABEL_KEY].trim()
      : "";
  if (!parsed.success && labelSlug.length === 0) {
    throw new Error(t("slash.engineerTabRequired", { command: commandName }));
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

export function registerTeamSlashCommands(
  client: PluginClientContext,
  syncHub: TeamSyncHub,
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
      name: "engineer",
      context: "workspace",
      description: messages.message("slash.engineer.description"),
      argumentHint: messages.message("slash.engineer.hint"),
      async onSubmit({ workspace, workspaceLayout, args }) {
        const { target, message } = parseTargetAndMessage(args);
        if (!target) {
          workspaceLayout.open({ panelId: "team" });
          return;
        }
        await dispatchSlashTarget(client, workspace, workspaceLayout, target, message, true);
      },
    }),
  );

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "guild",
      context: "workspace",
      description: messages.message("slash.guild.description"),
      argumentHint: messages.message("slash.guild.hint"),
      async onSubmit({ workspace, workspaceLayout, args }) {
        const { target: guild, message } = parseTargetAndMessage(args);
        if (!guild || !message) {
          throw new Error(t("slash.guild.usage"));
        }
        const fromAgentId = getFocusedAgentId(workspaceLayout);
        const result = await client.rpc(messageGuildRpc, {
          workspaceId: workspace.id,
          guild,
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
        assertEngineerAgent(agent, "dream", t);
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
        assertEngineerAgent(agent, "learn", t);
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
      const { engineers } = await client.rpc(listEngineersRpc, {});
      if (disposed || currentVersion !== syncVersion) return;

      clearDynamicCommands();

      const registered = new Set<string>(RESERVED_SLASH_COMMANDS);
      const guildDisplayNames = new Map<string, string>();

      for (const engineer of engineers) {
        const slug = engineer.slug.toLowerCase();
        const commandName = toSlashCommandName(slug);
        if (commandName && !registered.has(commandName)) {
          registered.add(commandName);
          const description = engineer.goal
            ? truncateDescription(`${engineer.name} - ${engineer.goal}`)
            : messages.message("slash.dynamicEngineer.description", {
                name: truncateDescription(engineer.name, 48),
              });

          const cleanup = registerSafeSlashCommand(client, {
            name: commandName,
            context: "workspace",
            description,
            argumentHint: DYNAMIC_ENGINEER_HINT,
            async onSubmit({ workspace, workspaceLayout, args }) {
              await dispatchSlashTarget(client, workspace, workspaceLayout, slug, args.trim(), true);
            },
          });
          if (cleanup) {
            dynamicCleanups.push(cleanup);
          }
        }

        for (const guild of engineer.guilds) {
          const guildSlug = slugify(guild);
          if (guildSlug && !guildDisplayNames.has(guildSlug)) {
            guildDisplayNames.set(guildSlug, guild);
          }
        }
      }

      for (const [guildSlug, displayName] of guildDisplayNames.entries()) {
        const commandName = toSlashCommandName(guildSlug);
        if (!commandName || registered.has(commandName)) continue;
        registered.add(commandName);

        const cleanup = registerSafeSlashCommand(client, {
          name: commandName,
          context: "workspace",
          description: messages.message("slash.dynamicGuild.description", {
            name: truncateDescription(displayName, 36),
          }),
          argumentHint: DYNAMIC_GUILD_HINT,
          async onSubmit({ workspace, workspaceLayout, args }) {
            const message = args.trim();
            if (!message) {
              throw new Error(
                t("slash.dynamicGuild.usage", { command: commandName }),
              );
            }
            await dispatchSlashTarget(client, workspace, workspaceLayout, guildSlug, message, false);
          },
        });
        if (cleanup) {
          dynamicCleanups.push(cleanup);
        }
      }
    } catch {
      // Ignore transient RPC failures; next teamChanged event will retry.
    }
  }

  void syncDynamicCommands();

  const unsubscribe = syncHub.subscribe((event) => {
    if (event.reason === "engineers" || event.reason === "sync") {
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
