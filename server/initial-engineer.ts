import { randomUUID } from "node:crypto";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  ENGINEER_METADATA_KEY,
  ENGINEER_SLUG_REGEX,
  INITIAL_ENGINEER_METADATA_KEY,
} from "../shared/types";
import type { resolveEngineerAgentConfig } from "./orchestrator";

const Selection = z.object({
  projectId: z.string().min(1),
  engineerSlug: z.string().regex(ENGINEER_SLUG_REGEX),
});

type Pending = { selection: z.infer<typeof Selection>; expiry: NodeJS.Timeout };

// Paseo launches the original request.agent even when workspace.create.before
// returns a replacement. Only an opaque, single-use marker goes to disk.
export function registerInitialEngineer(server: PluginServerContext) {
  const provisioning = new Map<string, Pending>();
  const ready = new Map<string, Pending>();

  function take(map: Map<string, Pending>, key: string) {
    const entry = map.get(key);
    if (!entry) return;
    map.delete(key);
    clearTimeout(entry.expiry);
    return entry.selection;
  }

  const before = server.addHook("workspace.create.before", async ({ request }) => {
    const data = request.metadata?.[INITIAL_ENGINEER_METADATA_KEY];
    if (data == null) return;
    const metadata = { ...request.metadata };
    delete metadata[INITIAL_ENGINEER_METADATA_KEY];
    if (request.agent && !request.background && !request.internal &&
        request.agent.metadata?.[ENGINEER_METADATA_KEY] == null) {
      const selection = Selection.parse(data);
      const marker = randomUUID();
      metadata[INITIAL_ENGINEER_METADATA_KEY] = marker;
      // Worktree preparation may take minutes, or fail without emitting an event.
      const expiry = setTimeout(() => provisioning.delete(marker), 10 * 60_000).unref();
      provisioning.set(marker, { selection, expiry });
    }
    return { ...request, metadata };
  });

  const after = server.addHook("workspace.create.after", async ({ workspace }) => {
    const marker = workspace.metadata[INITIAL_ENGINEER_METADATA_KEY];
    if (typeof marker !== "string") {
      take(ready, workspace.id);
      return;
    }
    const selection = take(provisioning, marker);
    if (!selection) return;
    take(ready, workspace.id);
    const expiry = setTimeout(() => ready.delete(workspace.id), 30_000).unref();
    ready.set(workspace.id, { selection, expiry });
  });

  return {
    // Claim before any await, even for explicit selections or failed launches.
    consume: (id: string | null) => id ? take(ready, id) : undefined,
    dispose() {
      before();
      after();
      for (const map of [provisioning, ready]) {
        for (const key of map.keys()) take(map, key);
      }
    },
  };
}

export function initialSessionConfig(
  original: PluginHookRequests["agent.create.before"]["config"],
  { rawProvider, config }: Awaited<ReturnType<typeof resolveEngineerAgentConfig>>,
): typeof original {
  // SDK launches use provider/model, lifecycle hooks take separate fields.
  const model = config.provider.slice(rawProvider.length + 1);
  return {
    ...original,
    provider: rawProvider,
    model: model || undefined,
    modeId: config.modeId,
    thinkingOptionId: config.thinkingOptionId,
    providerOptions: config.options,
    featureValues: config.options,
    systemPrompt: config.systemPrompt ?? original.systemPrompt,
  };
}
