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
} from "../shared/types";
import type { TeamSyncHub } from "./host-data";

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

const VALID_SLASH_COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

function toSlashCommandName(raw: string): string | null {
  const candidate = raw.toLowerCase().replace(/_/g, "-");
  return VALID_SLASH_COMMAND_NAME.test(candidate) ? candidate : null;
}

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

function parseDreamScope(rawArgs: string): "project" | "global" {
  const trimmed = rawArgs.trim().toLowerCase();
  if (!trimmed || trimmed === "project") return "project";
  if (trimmed === "global") return "global";
  throw new Error("Usage: /dream [project|global]");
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
): void {
  const parsed = EngineerAgentMetadataSchema.safeParse(
    agent.metadata?.[ENGINEER_METADATA_KEY],
  );
  const labelSlug =
    typeof agent.labels?.[ENGINEER_LABEL_KEY] === "string"
      ? agent.labels[ENGINEER_LABEL_KEY].trim()
      : "";
  if (!parsed.success && labelSlug.length === 0) {
    throw new Error(`Run /${commandName} from an active Engineer tab.`);
  }
}

function truncateDescription(text: string, maxLength = 72): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 3)}...`;
}

export function registerTeamSlashCommands(
  client: PluginClientContext,
  syncHub: TeamSyncHub,
): () => void {
  const staticCleanups: PluginCleanup[] = [];
  let dynamicCleanups: PluginCleanup[] = [];
  let syncVersion = 0;
  let disposed = false;

  const pushStatic = (cleanup: PluginCleanup | null) => {
    if (cleanup) {
      staticCleanups.push(cleanup);
    }
  };

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "engineer",
      context: "workspace",
      description: "Start or message an Engineer (or guild)",
      argumentHint: "<engineer> [message]",
      async onSubmit({ workspace, workspaceLayout, args }) {
        const { target, message } = parseTargetAndMessage(args);
        if (!target) {
          workspaceLayout.open({ panelId: "team" });
          return;
        }
        const fromAgentId = getFocusedAgentId(workspaceLayout);
        const result = await client.rpc(dispatchTargetRpc, {
          workspaceId: workspace.id,
          target,
          ...(message ? { message } : {}),
          ...(fromAgentId ? { fromAgentId } : {}),
          source: "slash",
        });
        openDeliveredTabs(workspaceLayout, result.deliveries, Boolean(message));
        surfaceWarningsIfUndelivered(result.deliveries, result.warnings);
      },
    }),
  );

  pushStatic(
    registerSafeSlashCommand(client, {
      name: "guild",
      context: "workspace",
      description: "Message all active Engineers in a guild",
      argumentHint: "<guild> <message>",
      async onSubmit({ workspace, workspaceLayout, args }) {
        const { target: guild, message } = parseTargetAndMessage(args);
        if (!guild || !message) {
          throw new Error("Usage: /guild <guild> <message>");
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
      description: "Consolidate memory and decisions for the focused Engineer",
      argumentHint: "[project|global]",
      async onSubmit({ workspace, agent, args }) {
        assertEngineerAgent(agent, "dream");
        const scope = parseDreamScope(args);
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
      description: "Capture a lesson or skill in project, global, or shared scope",
      argumentHint: "[project|global|shared] [instructions]",
      async onSubmit({ workspace, agent, args }) {
        assertEngineerAgent(agent, "learn");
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
    for (const cleanup of dynamicCleanups) {
      try {
        void cleanup();
      } catch {
        // Ignore cleanup errors.
      }
    }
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
            : `Start or message ${engineer.name}`;

          const cleanup = registerSafeSlashCommand(client, {
            name: commandName,
            context: "workspace",
            description,
            argumentHint: "[message]",
            async onSubmit({ workspace, workspaceLayout, args }) {
              const message = args.trim();
              const fromAgentId = getFocusedAgentId(workspaceLayout);
              const result = await client.rpc(dispatchTargetRpc, {
                workspaceId: workspace.id,
                target: slug,
                ...(message ? { message } : {}),
                ...(fromAgentId ? { fromAgentId } : {}),
                source: "slash",
              });
              openDeliveredTabs(workspaceLayout, result.deliveries, Boolean(message));
              surfaceWarningsIfUndelivered(result.deliveries, result.warnings);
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
          description: truncateDescription(
            `Message active Engineers in guild ${displayName}`,
          ),
          argumentHint: "<message>",
          async onSubmit({ workspace, workspaceLayout, args }) {
            const message = args.trim();
            if (!message) {
              throw new Error(`Usage: /${commandName} <message>`);
            }
            const fromAgentId = getFocusedAgentId(workspaceLayout);
            const result = await client.rpc(dispatchTargetRpc, {
              workspaceId: workspace.id,
              target: guildSlug,
              message,
              ...(fromAgentId ? { fromAgentId } : {}),
              source: "slash",
            });
            surfaceWarningsIfUndelivered(result.deliveries, result.warnings);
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
    for (const cleanup of staticCleanups) {
      try {
        void cleanup();
      } catch {
        // Ignore cleanup errors.
      }
    }
  };
}
