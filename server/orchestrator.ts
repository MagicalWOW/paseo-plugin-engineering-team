import * as path from "node:path";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
type JsonValue = PluginHookAgent["metadata"][string];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type PaseoAgentConfig = Parameters<
  ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]
>[0]["config"];
import {
  ENGINEER_GUILDS_LABEL_KEY,
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  ENGINEER_NAME_LABEL_KEY,
  EngineerAgentMetadataSchema,
  engineerGuildSlugs,
  formatProviderModelSpec,
  slugify,
  type ActiveEngineerInstance,
  type EngineerConfig,
  type GuildSummary,
  type ModelConfigMode,
  type ProjectEngineerAssignment,
  type RoutingDelivery,
  type WorkspaceEngineerEntry,
} from "../shared/types";
import {
  recordAgentContextFingerprint,
  resolveEngineerContext,
} from "./context-resolver";
import { isDreamAgent } from "./knowledge";
import {
  canonicalizeExistingPath,
  listAllWorkspaces,
  resolveBoundTarget,
  resolveBoundWorkspace,
} from "./project-binding";
import {
  INLINE_CONTEXT_PREFIX,
  aggregateAssignedGuilds,
  formatAttributedMessage,
} from "./prompts";
import { getEngineer, listEngineers, readProjectTeam } from "./storage";

const MAX_DELIVERED_INLINE_CONTEXT_AGENTS = 2000;
const providerAppendPromptSupport = new Map<string, boolean>();
const inFlightStartOnlyByKey = new Map<string, Promise<StartOrMessageEngineerResult>>();
const deliveredInlineContextAgents = new Set<string>();
const inFlightPendingInlineContextAgents = new Set<string>();

export function markInlineContextDelivered(agentId: string): void {
  if (!agentId || deliveredInlineContextAgents.has(agentId)) return;
  if (deliveredInlineContextAgents.size >= MAX_DELIVERED_INLINE_CONTEXT_AGENTS) {
    const oldest = deliveredInlineContextAgents.values().next().value;
    if (oldest !== undefined) {
      deliveredInlineContextAgents.delete(oldest);
    }
  }
  deliveredInlineContextAgents.add(agentId);
}

export function clearPendingInlineContextAgent(agentId: string): void {
  if (!agentId) return;
  deliveredInlineContextAgents.delete(agentId);
  inFlightPendingInlineContextAgents.delete(agentId);
}

export function clearAllPendingInlineContextState(): void {
  deliveredInlineContextAgents.clear();
  inFlightPendingInlineContextAgents.clear();
}

export function recordProviderAppendPromptSupport(provider: string, supported: boolean): void {
  const normalized = provider.trim().toLowerCase();
  if (normalized) {
    providerAppendPromptSupport.set(normalized, supported);
  }
}

export interface WorkspaceContextInfo {
  workspaceId: string;
  workspaceName: string | null;
  workspace: PaseoWorkspace | null;
  workspaceDirectory: string | null;
  cwd: string | null;
  projectId: string | null;
  projectName: string | null;
  projectRootPath: string | null;
}

export interface WorkspaceTeamSnapshot {
  workspaceId: string;
  workspaceName: string | null;
  workspace: PaseoWorkspace | null;
  cwd: string | null;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  projectRootPath: string | null;
  assignments: Record<string, ProjectEngineerAssignment>;
  assigned: WorkspaceEngineerEntry[];
  guilds: GuildSummary[];
  allEngineers: EngineerConfig[];
  activeAgents: PaseoAgent[];
  parseError?: string;
}

export interface CrossWorkspaceEngineerInstance {
  engineerSlug: string;
  engineerName: string;
  guilds: string[];
  instance: ActiveEngineerInstance;
}

export function extractAgentEngineerSlug(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, JsonValue>> | null;
}): string | null {
  const fromLabel = agent.labels?.[ENGINEER_LABEL_KEY]?.trim();
  if (fromLabel) {
    return slugify(fromLabel) || null;
  }

  const rawMeta = agent.metadata?.[ENGINEER_METADATA_KEY];
  if (rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)) {
    const parsed = EngineerAgentMetadataSchema.safeParse(rawMeta);
    if (parsed.success) {
      return slugify(parsed.data.engineerSlug) || null;
    }
  }

  return null;
}

export function extractAgentEngineerMetadata(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, JsonValue>> | null;
}): {
  engineerSlug: string;
  engineerName?: string;
  guilds: string[];
  projectId?: string | null;
  inlineContextInjected?: boolean;
  pendingInlineContext?: boolean;
  contextFingerprint?: string;
} | null {
  const rawMeta = agent.metadata?.[ENGINEER_METADATA_KEY];
  const parsedMeta =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? EngineerAgentMetadataSchema.safeParse(rawMeta)
      : null;

  const slug =
    (parsedMeta?.success ? slugify(parsedMeta.data.engineerSlug) : "") ||
    (agent.labels?.[ENGINEER_LABEL_KEY] ? slugify(agent.labels[ENGINEER_LABEL_KEY]) : "");

  if (!slug) {
    return null;
  }

  const labelGuilds = agent.labels?.[ENGINEER_GUILDS_LABEL_KEY]
    ? agent.labels[ENGINEER_GUILDS_LABEL_KEY].split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];

  return {
    engineerSlug: slug,
    engineerName:
      (parsedMeta?.success ? parsedMeta.data.engineerName : undefined) ??
      agent.labels?.[ENGINEER_NAME_LABEL_KEY] ??
      undefined,
    guilds: (parsedMeta?.success ? parsedMeta.data.guilds : undefined) ?? labelGuilds,
    projectId: parsedMeta?.success ? parsedMeta.data.projectId : undefined,
    inlineContextInjected: parsedMeta?.success ? parsedMeta.data.inlineContextInjected : undefined,
    pendingInlineContext: parsedMeta?.success ? parsedMeta.data.pendingInlineContext : undefined,
    contextFingerprint: parsedMeta?.success ? parsedMeta.data.contextFingerprint : undefined,
  };
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const resolvedChild = path.resolve(childPath);
  const resolvedParent = path.resolve(parentPath);
  if (resolvedChild === resolvedParent) return true;
  const rel = path.relative(resolvedParent, resolvedChild);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export async function resolveWorkspaceContext(
  paseo: PaseoApi,
  workspaceId: string,
  fallbackCwd?: string | null,
): Promise<WorkspaceContextInfo> {
  let workspace: PaseoWorkspace | null = null;
  try {
    workspace = await paseo.workspaces.ref(workspaceId).refresh();
  } catch {
    workspace = null;
  }

  if (!workspace) {
    try {
      const listed = await listAllWorkspaces(paseo);
      workspace = listed.find((entry) => entry.id === workspaceId) ?? null;
    } catch {
      workspace = null;
    }
  }

  const workspaceDirectory: string | null = workspace?.workspaceDirectory ?? null;
  let cwd: string | null =
    workspaceDirectory ?? workspace?.projectRootPath ?? fallbackCwd ?? null;
  let projectId: string | null = workspace?.projectId ?? null;
  let projectName: string | null = workspace
    ? workspace.projectCustomName || workspace.projectDisplayName || null
    : null;
  let projectRootPath: string | null = workspace?.projectRootPath ?? null;
  const workspaceName: string | null = workspace ? workspace.title || workspace.name : null;

  if (!projectRootPath || !projectName || !projectId) {
    try {
      const projectList = await paseo.projects.list();
      const matchedById = projectId
        ? projectList.projects.find((project) => project.projectId === projectId)
        : undefined;
      const matchedByCwd =
        !matchedById && cwd
          ? projectList.projects
              .filter(
                (project) =>
                  Boolean(project.projectRootPath) && isPathInside(cwd!, project.projectRootPath),
              )
              .sort((a, b) => b.projectRootPath.length - a.projectRootPath.length)[0]
          : undefined;
      const matched = matchedById ?? matchedByCwd;
      if (matched) {
        projectId = projectId ?? matched.projectId;
        projectName = projectName ?? (matched.projectCustomName || matched.projectDisplayName);
        projectRootPath = projectRootPath ?? matched.projectRootPath;
        cwd = cwd ?? matched.projectRootPath;
      }
    } catch {
      // Proceed with whatever workspace info is available.
    }
  }

  return {
    workspaceId,
    workspaceName,
    workspace,
    workspaceDirectory,
    cwd,
    projectId,
    projectName,
    projectRootPath,
  };
}

async function listActiveAgents(paseo: PaseoApi, workspaceId?: string): Promise<PaseoAgent[]> {
  const agents: PaseoAgent[] = [];
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
    const result = await paseo.agents.list({
      scope: "active",
      includeBackground: false,
      filter: {
        ...(workspaceId ? { workspaceId } : {}),
        includeArchived: false,
        includeBackground: false,
        includeInternal: false,
      },
      page: {
        limit: 200,
        ...(cursor ? { cursor } : {}),
      },
    });

    for (const entry of result.entries) {
      const agent = entry.agent;
      if (agent.archivedAt || agent.background || agent.internal || isDreamAgent(agent)) {
        continue;
      }
      if (workspaceId && agent.workspaceId && agent.workspaceId !== workspaceId) {
        continue;
      }
      agents.push(agent);
    }

    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) {
      break;
    }
    cursor = result.pageInfo.nextCursor;
  }

  return agents;
}

const INSTANCE_STATUS_PRIORITY: Record<string, number> = {
  idle: 0,
  running: 1,
  initializing: 2,
  closed: 3,
  error: 4,
};

function sortActiveInstances(instances: ActiveEngineerInstance[]): ActiveEngineerInstance[] {
  return [...instances].sort((a, b) => {
    const rankA = INSTANCE_STATUS_PRIORITY[a.status] ?? 99;
    const rankB = INSTANCE_STATUS_PRIORITY[b.status] ?? 99;
    return rankA - rankB;
  });
}

function toActiveInstance(
  agent: PaseoAgent,
  workspaceId: string,
  workspaceName?: string | null,
): ActiveEngineerInstance {
  return {
    agentId: agent.id,
    workspaceId: agent.workspaceId ?? workspaceId,
    workspaceName: workspaceName ?? null,
    title: agent.title,
    status: agent.status,
    provider: agent.provider,
    model: agent.model,
  };
}

export async function listWorkspaceTeam(
  paseo: PaseoApi,
  workspaceId: string,
  fallbackCwd?: string | null,
): Promise<WorkspaceTeamSnapshot> {
  const [ctx, allEngineers, activeAgents] = await Promise.all([
    resolveWorkspaceContext(paseo, workspaceId, fallbackCwd),
    listEngineers(),
    listActiveAgents(paseo, workspaceId).catch((error) => {
      console.error(
        `[paseo-engineers] Failed to list active agents for workspace "${workspaceId}":`,
        error,
      );
      return [] as PaseoAgent[];
    }),
  ]);

  const canonicalWorkspaceDir = ctx.workspaceDirectory
    ? await canonicalizeExistingPath(ctx.workspaceDirectory).catch(() => null)
    : null;
  const canonicalCwd = !canonicalWorkspaceDir && ctx.cwd
    ? await canonicalizeExistingPath(ctx.cwd).catch(() => null)
    : null;
  const canonicalProjectRoot = ctx.projectRootPath
    ? ((await canonicalizeExistingPath(ctx.projectRootPath).catch(() => null)) ??
      path.resolve(ctx.projectRootPath))
    : null;

  // Match resolveBoundWorkspace canonical checkout path rule (workspaceDirectory realpath > projectRootPath realpath).
  const primaryProjectPath =
    canonicalWorkspaceDir ?? canonicalCwd ?? canonicalProjectRoot ?? ctx.cwd ?? ctx.projectRootPath;
  const teamRead = primaryProjectPath
    ? await readProjectTeam(primaryProjectPath, canonicalProjectRoot ?? ctx.projectRootPath)
    : null;

  const activeBySlug = new Map<string, ActiveEngineerInstance[]>();
  for (const agent of activeAgents) {
    const slug = extractAgentEngineerSlug(agent);
    if (!slug) continue;
    const list = activeBySlug.get(slug) ?? [];
    list.push(toActiveInstance(agent, workspaceId, ctx.workspaceName));
    activeBySlug.set(slug, list);
  }

  const assignedMap = teamRead?.config.engineers ?? {};
  const assigned: WorkspaceEngineerEntry[] = [];
  for (const engineer of allEngineers) {
    const assignment = assignedMap[engineer.slug];
    if (!assignment) continue;
    assigned.push({
      engineer,
      projectInstructions: assignment.instructions ?? "",
      isDefault: assignment.default === true,
      activeInstances: sortActiveInstances(activeBySlug.get(engineer.slug) ?? []),
    });
  }

  const guilds = aggregateAssignedGuilds(assigned);

  const resolvedProjectPath =
    canonicalWorkspaceDir ??
    canonicalProjectRoot ??
    (teamRead && teamRead.exists ? path.dirname(path.dirname(teamRead.configPath)) : primaryProjectPath);

  return {
    workspaceId,
    workspaceName: ctx.workspaceName,
    workspace: ctx.workspace,
    cwd: ctx.cwd,
    projectId: ctx.projectId,
    projectName: ctx.projectName,
    projectPath: resolvedProjectPath,
    projectRootPath: canonicalProjectRoot ?? ctx.projectRootPath,
    assignments: teamRead && !teamRead.parseError ? teamRead.config.engineers : {},
    assigned,
    guilds,
    allEngineers,
    activeAgents,
    ...(teamRead?.parseError ? { parseError: teamRead.parseError } : {}),
  };
}

export function findEngineerByHandle(
  assigned: WorkspaceEngineerEntry[],
  handle: string,
): WorkspaceEngineerEntry | null {
  const clean = handle.trim().replace(/^@+/, "");
  const targetSlug = slugify(clean);
  if (!targetSlug) return null;

  for (const entry of assigned) {
    if (entry.engineer.slug === targetSlug || slugify(entry.engineer.name) === targetSlug) {
      return entry;
    }
  }
  return null;
}

export function findGlobalEngineerByHandle(
  engineers: EngineerConfig[],
  handle: string,
): EngineerConfig | null {
  const clean = handle.trim().replace(/^@+/, "");
  const targetSlug = slugify(clean);
  if (!targetSlug) return null;

  for (const engineer of engineers) {
    if (engineer.slug === targetSlug || slugify(engineer.name) === targetSlug) {
      return engineer;
    }
  }
  return null;
}

export function findGuildByHandle(
  assigned: WorkspaceEngineerEntry[],
  handle: string,
): { guildName: string; guildSlug: string; members: WorkspaceEngineerEntry[] } | null {
  const clean = handle.trim().replace(/^@+/, "");
  const targetSlug = slugify(clean);
  if (!targetSlug) return null;

  const members: WorkspaceEngineerEntry[] = [];
  let guildName: string | null = null;

  for (const entry of assigned) {
    const matchingGuild = entry.engineer.guilds.find((g) => slugify(g) === targetSlug);
    if (matchingGuild) {
      if (!guildName) guildName = matchingGuild;
      members.push(entry);
    }
  }

  if (members.length === 0 || !guildName) {
    return null;
  }

  return {
    guildName,
    guildSlug: targetSlug,
    members,
  };
}

type ProviderSnapshotEntry = Awaited<
  ReturnType<PaseoApi["providers"]["snapshot"]>
>["entries"][number];

type CatalogModelLike = {
  id: string;
  isDefault?: boolean;
  isSelectable?: boolean;
};

function pickCatalogDefaultModelId(
  models?: ReadonlyArray<CatalogModelLike> | null,
): string | null {
  if (!models || models.length === 0) return null;
  const match = models.find(
    (model) =>
      model.isDefault === true &&
      model.isSelectable !== false &&
      Boolean(model.id?.trim()),
  );
  return match ? match.id.trim() : null;
}

export async function inferNeedsInlineContext(
  paseo: PaseoApi,
  rawProvider: string,
  cwd?: string | null,
  preloadedSnapshotEntry?: Pick<ProviderSnapshotEntry, "source"> | null,
): Promise<boolean> {
  const normalized = rawProvider.trim().toLowerCase();
  if (!normalized) {
    return false;
  }

  const observed = providerAppendPromptSupport.get(normalized);
  if (typeof observed === "boolean") {
    return !observed;
  }

  if (normalized.includes("antigravity") || normalized.includes("acp")) {
    return true;
  }

  if (preloadedSnapshotEntry) {
    return preloadedSnapshotEntry.source === "custom";
  }

  try {
    const snapshot = await paseo.providers.snapshot(cwd ? { cwd } : undefined);
    const entry = snapshot.entries.find((item) => item.provider.toLowerCase() === normalized);
    if (entry?.source === "custom") {
      return true;
    }
  } catch {
    // Default to native appendSystemPrompt when snapshot cannot be read.
  }

  return false;
}

function extractProviderId(spec?: string | null): string {
  const trimmed = spec?.trim() ?? "";
  if (!trimmed) return "";
  const slashIdx = trimmed.indexOf("/");
  return slashIdx > 0 ? trimmed.slice(0, slashIdx).trim() : trimmed;
}

async function resolveProviderModelSpec(
  paseo: PaseoApi,
  rawProvider: string,
  rawModel: string | undefined,
  cwd: string | null | undefined,
  subjectLabel: string,
): Promise<{
  providerSpec: string;
  providerId: string;
  snapshotEntry?: ProviderSnapshotEntry;
}> {
  const cleanProvider = rawProvider.trim();
  const cleanModel = rawModel?.trim() ?? "";

  if (cleanModel) {
    return {
      providerSpec: formatProviderModelSpec(cleanProvider, cleanModel),
      providerId: extractProviderId(cleanProvider),
    };
  }

  const slashIdx = cleanProvider.indexOf("/");
  if (slashIdx > 0 && slashIdx < cleanProvider.length - 1) {
    return {
      providerSpec: cleanProvider,
      providerId: cleanProvider.slice(0, slashIdx).trim(),
    };
  }

  const providerId = extractProviderId(cleanProvider);
  const normalizedProvider = providerId.toLowerCase();
  const listOptions = cwd ? { cwd } : undefined;

  let snapshotEntry: ProviderSnapshotEntry | undefined;
  let diagnosticDetail: string | null = null;

  try {
    const snapshot = await paseo.providers.snapshot(listOptions);
    snapshotEntry = snapshot.entries.find(
      (entry) => entry.provider.toLowerCase() === normalizedProvider,
    );
    const defaultFromSnapshot = pickCatalogDefaultModelId(snapshotEntry?.models);
    if (defaultFromSnapshot) {
      return {
        providerSpec: formatProviderModelSpec(providerId, defaultFromSnapshot),
        providerId,
        snapshotEntry,
      };
    }
    if (snapshotEntry?.error?.trim()) {
      diagnosticDetail = snapshotEntry.error.trim();
    }
  } catch (error) {
    diagnosticDetail = error instanceof Error ? error.message : String(error);
  }

  if (typeof paseo.providers?.listModels === "function") {
    try {
      const modelsResult = await paseo.providers.listModels(providerId, listOptions);
      const defaultFromList = pickCatalogDefaultModelId(modelsResult?.models);
      if (defaultFromList) {
        return {
          providerSpec: formatProviderModelSpec(providerId, defaultFromList),
          providerId,
          snapshotEntry,
        };
      }
      if (modelsResult?.error?.trim()) {
        diagnosticDetail = modelsResult.error.trim();
      }
    } catch (error) {
      if (!diagnosticDetail) {
        diagnosticDetail = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const detailSuffix = diagnosticDetail ? ` (${diagnosticDetail})` : "";
  throw new Error(
    `${subjectLabel} uses provider "${providerId}" with no model selected, and the host catalog has no default model for "${providerId}"${detailSuffix}. Select an explicit model or choose a Paseo agent profile.`,
  );
}

export interface PreviewRoleContextInput {
  engineerSlug: string;
  projectPath?: string;
  workspaceId?: string;
  provider?: string;
  profileId?: string;
  modelConfigMode?: ModelConfigMode;
}

export interface PreviewRoleContextResult {
  needsInlineContext: boolean;
  contextBlock: string;
  engineerSlug: string;
  assigned: boolean;
  contextFingerprint: string;
}

export async function previewRoleContext(
  paseo: PaseoApi,
  input: PreviewRoleContextInput,
): Promise<PreviewRoleContextResult> {
  const bound = await resolveBoundTarget(paseo, {
    projectPath: input.projectPath,
    workspaceId: input.workspaceId,
  });

  let assigned: WorkspaceEngineerEntry[];
  let assignments: Record<string, ProjectEngineerAssignment>;
  let projectName: string | null = bound.projectName;

  if (bound.workspaceId) {
    const team = await listWorkspaceTeam(paseo, bound.workspaceId, bound.projectPath);
    assigned = team.assigned;
    assignments = team.assignments;
    projectName = team.projectName ?? projectName;
  } else {
    const [allEngineers, teamRead] = await Promise.all([
      listEngineers(),
      readProjectTeam(bound.projectPath, bound.projectRootPath),
    ]);
    assignments = !teamRead.parseError ? teamRead.config.engineers : {};
    assigned = [];
    for (const engineer of allEngineers) {
      const assignment = assignments[engineer.slug];
      if (!assignment) continue;
      assigned.push({
        engineer,
        projectInstructions: assignment.instructions ?? "",
        isDefault: assignment.default === true,
        activeInstances: [],
      });
    }
  }

  const assignedEntry = findEngineerByHandle(assigned, input.engineerSlug);
  if (!assignedEntry) {
    const normalizedSlug = slugify(input.engineerSlug.replace(/^@+/, "")) || input.engineerSlug.trim();
    const resolved = await resolveEngineerContext({
      paseo,
      engineer: null,
      assigned,
      assignment: null,
      projectPath: null,
      projectName,
      isAssignedEngineer: false,
    });
    return {
      needsInlineContext: false,
      contextBlock: "",
      engineerSlug: normalizedSlug,
      assigned: false,
      contextFingerprint: resolved.contextFingerprint,
    };
  }

  const engineer = assignedEntry.engineer;
  const effectiveMode = input.modelConfigMode ?? engineer.modelConfigMode;
  let rawProvider = "";

  if (effectiveMode === "profile") {
    const explicitProvider = extractProviderId(input.provider);
    if (explicitProvider) {
      rawProvider = explicitProvider;
    } else {
      const effectiveProfileId = input.profileId?.trim() || engineer.agentProfileId.trim();
      if (effectiveProfileId) {
        try {
          const { config: daemonConfig } = await paseo.config.get();
          const profile = daemonConfig.agentProfiles?.find(
            (item) => item.id === effectiveProfileId,
          );
          rawProvider = extractProviderId(profile?.provider);
        } catch {
          rawProvider = "";
        }
      }
      if (!rawProvider) {
        rawProvider = extractProviderId(engineer.provider);
      }
    }
  } else {
    rawProvider = extractProviderId(input.provider) || extractProviderId(engineer.provider);
  }

  const needsInlineContext = rawProvider
    ? await inferNeedsInlineContext(paseo, rawProvider, bound.projectPath)
    : false;

  const resolvedContext = await resolveEngineerContext({
    paseo,
    engineer,
    assigned,
    assignment: assignments[engineer.slug] ?? { instructions: assignedEntry.projectInstructions },
    projectPath: bound.projectPath,
    projectName,
    isAssignedEngineer: true,
  });

  const contextBlock = needsInlineContext ? resolvedContext.buildInlinePrompt() : "";

  return {
    needsInlineContext,
    contextBlock,
    engineerSlug: engineer.slug,
    assigned: true,
    contextFingerprint: resolvedContext.contextFingerprint,
  };
}

export async function resolveEngineerAgentConfig(
  paseo: PaseoApi,
  engineer: EngineerConfig,
  cwd?: string | null,
): Promise<{
  config: PaseoAgentConfig;
  rawProvider: string;
  needsInlineContext: boolean;
}> {
  if (engineer.modelConfigMode === "profile") {
    const profileId = engineer.agentProfileId.trim();
    if (!profileId) {
      throw new Error(
        `Engineer "${engineer.name}" (@${engineer.slug}) uses profile mode but has no Paseo agent profile selected.`,
      );
    }
    const { config: daemonConfig } = await paseo.config.get();
    const profile = daemonConfig.agentProfiles?.find((item) => item.id === profileId);
    if (!profile) {
      throw new Error(
        `Agent profile "${profileId}" configured for Engineer "${engineer.name}" (@${engineer.slug}) was not found in Paseo config.`,
      );
    }

    const rawProvider = profile.provider.trim();
    if (!rawProvider) {
      throw new Error(
        `Agent profile "${profile.name}" for Engineer "${engineer.name}" has no provider configured.`,
      );
    }

    const { providerSpec, providerId, snapshotEntry } = await resolveProviderModelSpec(
      paseo,
      rawProvider,
      profile.model,
      cwd,
      `Agent profile "${profile.name}" for Engineer "${engineer.name}" (@${engineer.slug})`,
    );

    const mergedOptions: Record<string, unknown> = {
      ...(profile.featureValues ?? {}),
      ...(profile.options ?? {}),
    };
    const hasOptions = Object.keys(mergedOptions).length > 0;

    const config: PaseoAgentConfig = {
      provider: providerSpec,
      ...(profile.modeId ? { modeId: profile.modeId } : {}),
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
      ...(hasOptions ? { options: mergedOptions } : {}),
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
    };

    const needsInlineContext = await inferNeedsInlineContext(
      paseo,
      providerId,
      cwd,
      snapshotEntry,
    );
    return { config, rawProvider: providerId, needsInlineContext };
  }

  const rawProvider = engineer.provider.trim();
  if (!rawProvider) {
    throw new Error(
      `Engineer "${engineer.name}" (@${engineer.slug}) has no provider configured. Set a provider or select a Paseo agent profile.`,
    );
  }

  const { providerSpec, providerId, snapshotEntry } = await resolveProviderModelSpec(
    paseo,
    rawProvider,
    engineer.model,
    cwd,
    `Engineer "${engineer.name}" (@${engineer.slug})`,
  );

  const hasOptions = Object.keys(engineer.providerOptions).length > 0;
  const config: PaseoAgentConfig = {
    provider: providerSpec,
    ...(engineer.modeId.trim() ? { modeId: engineer.modeId.trim() } : {}),
    ...(engineer.thinkingOptionId.trim()
      ? { thinkingOptionId: engineer.thinkingOptionId.trim() }
      : {}),
    ...(hasOptions ? { options: { ...engineer.providerOptions } } : {}),
  };

  const needsInlineContext = await inferNeedsInlineContext(
    paseo,
    providerId,
    cwd,
    snapshotEntry,
  );
  return { config, rawProvider: providerId, needsInlineContext };
}

export type ActiveTurnBehaviorOption = "steer" | "queue" | "interrupt";

export interface StartOrMessageEngineerInput {
  workspaceId: string;
  engineerSlug: string;
  message?: string;
  fromAgentId?: string | null;
  fromLabel?: string | null;
  fromWorkspaceName?: string | null;
  forceNew?: boolean;
  /**
   * When true, ensure an active Engineer tab exists without sending any message:
   * reuse an existing active tab without sending a check-in prompt, or start a
   * fresh idle tab without injecting a synthetic initial message.
   */
  startOnly?: boolean;
  source?: "mention" | "slash" | "tool" | "ui";
  skipAgentId?: string | null;
  activeTurnBehavior?: ActiveTurnBehaviorOption;
  team?: WorkspaceTeamSnapshot;
}

export interface StartOrMessageEngineerResult<
  Action extends "started" | "messaged" | "existing" = "started" | "messaged" | "existing",
> {
  action: Action;
  agentId: string;
  engineerSlug: string;
  engineerName: string;
  workspaceId: string;
}

async function startOrMessageEngineerInternal(
  paseo: PaseoApi,
  input: StartOrMessageEngineerInput,
): Promise<StartOrMessageEngineerResult> {
  const team = input.team ?? (await listWorkspaceTeam(paseo, input.workspaceId));

  const assignedEntry = findEngineerByHandle(team.assigned, input.engineerSlug);
  const projectLabel = team.projectName ? ` "${team.projectName}"` : "";
  const assignedHandles = team.assigned.map((entry) => `@${entry.engineer.slug}`).join(", ");

  if (!assignedEntry) {
    const globalMatch = findGlobalEngineerByHandle(team.allEngineers, input.engineerSlug);
    if (globalMatch) {
      throw new Error(
        `Engineer "${globalMatch.name}" (@${globalMatch.slug}) is not assigned to project${projectLabel}. You may only work with Engineers assigned to this project: ${assignedHandles || "none"}.`,
      );
    }
    throw new Error(
      `Engineer "${input.engineerSlug}" is not assigned to project${projectLabel}. Assigned Engineers: ${assignedHandles || "none"}.`,
    );
  }

  const globalEngineer = assignedEntry.engineer;
  const projectInstructions = assignedEntry.projectInstructions;
  const activeInstances: ActiveEngineerInstance[] = assignedEntry.activeInstances;

  const candidateInstances = input.skipAgentId
    ? activeInstances.filter((inst) => inst.agentId !== input.skipAgentId)
    : activeInstances;

  const trimmedMessage = input.message?.trim() ?? "";
  const isStartOnly = input.startOnly === true && trimmedMessage.length === 0;

  if (!input.forceNew && candidateInstances.length > 0) {
    const targetInstance = candidateInstances[0]!;
    if (isStartOnly) {
      return {
        action: "existing",
        agentId: targetInstance.agentId,
        engineerSlug: globalEngineer.slug,
        engineerName: globalEngineer.name,
        workspaceId: input.workspaceId,
      };
    }

    const rawText =
      trimmedMessage || `Checking in - you were called in this workspace as ${globalEngineer.name}.`;
    const formattedText = input.fromLabel
      ? formatAttributedMessage({
          message: rawText,
          fromLabel: input.fromLabel,
          fromAgentId: input.fromAgentId,
          fromWorkspaceName: input.fromWorkspaceName ?? team.workspaceName,
        })
      : rawText;

    await paseo.agents.ref(targetInstance.agentId).send(formattedText, {
      activeTurnBehavior: input.activeTurnBehavior ?? "steer",
      ...(input.fromAgentId && input.source === "tool" ? { sourceAgentId: input.fromAgentId } : {}),
    });

    return {
      action: "messaged",
      agentId: targetInstance.agentId,
      engineerSlug: globalEngineer.slug,
      engineerName: globalEngineer.name,
      workspaceId: input.workspaceId,
    };
  }

  const { config, needsInlineContext } = await resolveEngineerAgentConfig(
    paseo,
    globalEngineer,
    team.cwd,
  );

  // Only resolve full context here for inline providers when we are actually sending an initial prompt.
  // In startOnly mode without a user message, never fabricate a synthetic prompt.
  let inlineContextBlock: string | undefined;
  let inlineContextFingerprint: string | undefined;
  const shouldInjectInlineContext = needsInlineContext && !isStartOnly;

  const formattedUserMessage = trimmedMessage
    ? input.fromLabel
      ? formatAttributedMessage({
          message: trimmedMessage,
          fromLabel: input.fromLabel,
          fromAgentId: input.fromAgentId,
          fromWorkspaceName: input.fromWorkspaceName ?? team.workspaceName,
        })
      : trimmedMessage
    : "";

  if (shouldInjectInlineContext) {
    let verifiedProjectPath: string | null = null;
    try {
      const bound = await resolveBoundWorkspace(paseo, input.workspaceId, team.workspace);
      verifiedProjectPath = bound.projectPath;
    } catch {
      verifiedProjectPath = null;
    }

    const resolvedContext = await resolveEngineerContext({
      paseo,
      engineer: globalEngineer,
      assigned: team.assigned,
      assignment: team.assignments[globalEngineer.slug] ?? { instructions: projectInstructions },
      projectPath: verifiedProjectPath,
      projectName: team.projectName,
      isAssignedEngineer: Boolean(verifiedProjectPath),
    });

    inlineContextFingerprint = resolvedContext.contextFingerprint;
    const initialBody =
      formattedUserMessage ||
      `You have joined this workspace as ${globalEngineer.name}. Acknowledge briefly and wait for instructions.`;
    inlineContextBlock = resolvedContext.buildInlinePrompt(initialBody);
  }

  const labels: Record<string, string> = {
    [ENGINEER_LABEL_KEY]: globalEngineer.slug,
    [ENGINEER_NAME_LABEL_KEY]: globalEngineer.name,
    [ENGINEER_GUILDS_LABEL_KEY]: engineerGuildSlugs(globalEngineer).join(","),
  };

  // Persist pendingInlineContext on every silent startOnly create so agent.open.before
  // (which can run before agents.create resolves) clears it for native appendSystemPrompt
  // providers while non-append providers deliver role context on the first user turn.
  const metadata: Record<string, JsonValue> = {
    [ENGINEER_METADATA_KEY]: {
      engineerSlug: globalEngineer.slug,
      engineerName: globalEngineer.name,
      guilds: globalEngineer.guilds,
      projectId: team.projectId,
      inlineContextInjected: shouldInjectInlineContext,
      ...(isStartOnly ? { pendingInlineContext: true } : {}),
      ...(shouldInjectInlineContext && inlineContextFingerprint
        ? { contextFingerprint: inlineContextFingerprint }
        : {}),
    },
  };

  const prompt: string | undefined = shouldInjectInlineContext
    ? inlineContextBlock
    : formattedUserMessage || undefined;

  const created = await paseo.workspaces.ref(input.workspaceId).agents.create({
    config,
    title: globalEngineer.name,
    ...(prompt !== undefined ? { prompt } : {}),
    labels,
    metadata,
  });

  if (shouldInjectInlineContext && inlineContextFingerprint) {
    await recordAgentContextFingerprint(
      created.id,
      globalEngineer.slug,
      inlineContextFingerprint,
    ).catch(() => {});
  }

  return {
    action: "started",
    agentId: created.id,
    engineerSlug: globalEngineer.slug,
    engineerName: globalEngineer.name,
    workspaceId: input.workspaceId,
  };
}

export async function startOrMessageEngineer(
  paseo: PaseoApi,
  input: StartOrMessageEngineerInput & { startOnly?: false },
): Promise<StartOrMessageEngineerResult<"started" | "messaged">>;
export async function startOrMessageEngineer(
  paseo: PaseoApi,
  input: StartOrMessageEngineerInput,
): Promise<StartOrMessageEngineerResult>;
export async function startOrMessageEngineer(
  paseo: PaseoApi,
  input: StartOrMessageEngineerInput,
): Promise<StartOrMessageEngineerResult> {
  const isDedupableStartOnly =
    input.startOnly === true &&
    !input.forceNew &&
    (input.message?.trim() ?? "").length === 0;

  if (!isDedupableStartOnly) {
    return startOrMessageEngineerInternal(paseo, input);
  }

  const normalizedHandle = slugify(input.engineerSlug.trim().replace(/^@+/, ""));
  const dedupKey = normalizedHandle
    ? `${input.workspaceId.trim()}::${normalizedHandle}`
    : null;
  if (!dedupKey) {
    return startOrMessageEngineerInternal(paseo, input);
  }

  const existingPromise = inFlightStartOnlyByKey.get(dedupKey);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = startOrMessageEngineerInternal(paseo, input).finally(() => {
    if (inFlightStartOnlyByKey.get(dedupKey) === promise) {
      inFlightStartOnlyByKey.delete(dedupKey);
    }
  });
  inFlightStartOnlyByKey.set(dedupKey, promise);
  return promise;
}

/**
 * For sessions created with `startOnly: true` on providers that lack native
 * `appendSystemPrompt` support, deliver the canonical inline role context once
 * on the first user turn (steering the active turn without fabricating a turn
 * at startup).
 */
export async function deliverPendingInlineContextOnFirstTurn(
  paseo: PaseoApi,
  agent: PluginHookAgent,
  turnId: string | null,
): Promise<boolean> {
  if (agent.background || isDreamAgent(agent) || !agent.workspaceId) {
    return false;
  }
  if (
    deliveredInlineContextAgents.has(agent.id) ||
    inFlightPendingInlineContextAgents.has(agent.id)
  ) {
    return false;
  }

  const engineerMeta = extractAgentEngineerMetadata({ metadata: agent.metadata });
  if (!engineerMeta?.pendingInlineContext) {
    return false;
  }

  if (engineerMeta.inlineContextInjected) {
    markInlineContextDelivered(agent.id);
    return false;
  }

  inFlightPendingInlineContextAgents.add(agent.id);
  try {
    // Re-check in case agent.open.before natively injected concurrently before we entered.
    if (deliveredInlineContextAgents.has(agent.id)) {
      return false;
    }

    // If the user's first prompt already included an inline context block, don't duplicate it.
    if (turnId) {
      const timeline = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const userEntry = timeline?.entries.find(
        (entry) => entry.turnId === turnId && entry.item.type === "user_message",
      );
      if (
        userEntry &&
        userEntry.item.type === "user_message" &&
        userEntry.item.text.includes(INLINE_CONTEXT_PREFIX)
      ) {
        markInlineContextDelivered(agent.id);
        await paseo.agents
          .ref(agent.id)
          .setMetadata({
            [ENGINEER_METADATA_KEY]: {
              engineerSlug: engineerMeta.engineerSlug,
              ...(engineerMeta.engineerName ? { engineerName: engineerMeta.engineerName } : {}),
              guilds: engineerMeta.guilds,
              ...(engineerMeta.projectId !== undefined ? { projectId: engineerMeta.projectId } : {}),
              inlineContextInjected: true,
              pendingInlineContext: false,
              ...(engineerMeta.contextFingerprint
                ? { contextFingerprint: engineerMeta.contextFingerprint }
                : {}),
            },
          })
          .catch(() => {});
        return false;
      }
    }

    const team = await listWorkspaceTeam(paseo, agent.workspaceId, agent.cwd).catch(() => null);
    const boundWorkspace = await resolveBoundWorkspace(
      paseo,
      agent.workspaceId,
      team?.workspace,
    ).catch(() => null);

    const assignedEntry = team
      ? findEngineerByHandle(team.assigned, engineerMeta.engineerSlug)
      : null;
    const engineer =
      assignedEntry?.engineer ?? (await getEngineer(engineerMeta.engineerSlug).catch(() => null));
    if (!engineer) {
      clearPendingInlineContextAgent(agent.id);
      return false;
    }

    const verifiedAssigned = Boolean(assignedEntry && boundWorkspace);
    const resolvedContext = await resolveEngineerContext({
      paseo,
      engineer,
      assigned: team?.assigned ?? [],
      assignment:
        assignedEntry && team
          ? (team.assignments[engineer.slug] ?? {
              instructions: assignedEntry.projectInstructions ?? "",
            })
          : null,
      projectPath: verifiedAssigned ? boundWorkspace!.projectPath : null,
      projectName: team?.projectName ?? boundWorkspace?.projectName ?? null,
      isAssignedEngineer: verifiedAssigned,
    });

    const contextBlock = resolvedContext.buildInlinePrompt();
    if (!contextBlock) {
      markInlineContextDelivered(agent.id);
      return false;
    }

    if (deliveredInlineContextAgents.has(agent.id)) {
      return false;
    }

    await paseo.agents.ref(agent.id).send(contextBlock, {
      activeTurnBehavior: "steer",
    });

    markInlineContextDelivered(agent.id);

    await Promise.all([
      recordAgentContextFingerprint(
        agent.id,
        engineer.slug,
        resolvedContext.contextFingerprint,
      ).catch(() => {}),
      paseo.agents
        .ref(agent.id)
        .setMetadata({
          [ENGINEER_METADATA_KEY]: {
            engineerSlug: engineer.slug,
            engineerName: engineer.name,
            guilds: engineer.guilds,
            ...(engineerMeta.projectId !== undefined ? { projectId: engineerMeta.projectId } : {}),
            inlineContextInjected: true,
            pendingInlineContext: false,
            contextFingerprint: resolvedContext.contextFingerprint,
          },
        })
        .catch(() => {}),
    ]);

    return true;
  } finally {
    inFlightPendingInlineContextAgents.delete(agent.id);
  }
}

export interface MessageGuildInput {
  workspaceId: string;
  guild: string;
  message: string;
  fromAgentId?: string | null;
  fromLabel?: string | null;
  fromWorkspaceName?: string | null;
  source?: "mention" | "slash" | "tool" | "ui";
  alreadyNotifiedAgentIds?: Set<string>;
  activeTurnBehavior?: ActiveTurnBehaviorOption;
  team?: WorkspaceTeamSnapshot;
}

export interface MessageGuildResult {
  guild: string;
  deliveries: RoutingDelivery[];
  warnings: string[];
}

export async function messageGuild(
  paseo: PaseoApi,
  input: MessageGuildInput,
): Promise<MessageGuildResult> {
  const team = input.team ?? (await listWorkspaceTeam(paseo, input.workspaceId));
  const found = findGuildByHandle(team.assigned, input.guild);

  if (!found) {
    const knownGuilds = team.guilds.map((g) => `@${g.slug}`).join(", ");
    return {
      guild: input.guild.replace(/^@+/, ""),
      deliveries: [],
      warnings: [
        `No guild matching "${input.guild}" is assigned to this project.${knownGuilds ? ` Available guilds: ${knownGuilds}.` : ""}`,
      ],
    };
  }

  const trimmedMessage = input.message.trim();
  if (!trimmedMessage) {
    return {
      guild: found.guildName,
      deliveries: [],
      warnings: [`Cannot message guild @${found.guildSlug} with an empty message.`],
    };
  }

  const targets: Array<{
    agentId: string;
    engineerSlug: string;
    engineerName: string;
  }> = [];
  const seenAgentIds = new Set<string>(input.alreadyNotifiedAgentIds ?? []);
  if (input.fromAgentId) {
    seenAgentIds.add(input.fromAgentId);
  }

  const inactiveMembers: string[] = [];

  for (const member of found.members) {
    if (member.activeInstances.length === 0) {
      inactiveMembers.push(`@${member.engineer.slug}`);
      continue;
    }
    for (const instance of member.activeInstances) {
      if (seenAgentIds.has(instance.agentId)) continue;
      seenAgentIds.add(instance.agentId);
      targets.push({
        agentId: instance.agentId,
        engineerSlug: member.engineer.slug,
        engineerName: member.engineer.name,
      });
    }
  }

  if (targets.length === 0) {
    const inactiveHint =
      inactiveMembers.length > 0
        ? ` Inactive members: ${inactiveMembers.join(", ")}. Call an Engineer directly to start them.`
        : "";
    return {
      guild: found.guildName,
      deliveries: [],
      warnings: [
        `No other active Engineers in guild "${found.guildName}" (@${found.guildSlug}) in this workspace.${inactiveHint}`,
      ],
    };
  }

  const formattedText = input.fromLabel
    ? formatAttributedMessage({
        message: trimmedMessage,
        fromLabel: input.fromLabel,
        fromAgentId: input.fromAgentId,
        fromWorkspaceName: input.fromWorkspaceName ?? team.workspaceName,
        guildTarget: found.guildSlug,
      })
    : trimmedMessage;

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      await paseo.agents.ref(target.agentId).send(formattedText, {
        activeTurnBehavior: input.activeTurnBehavior ?? "steer",
        ...(input.fromAgentId && input.source === "tool"
          ? { sourceAgentId: input.fromAgentId }
          : {}),
      });
      return target;
    }),
  );

  const deliveries: RoutingDelivery[] = [];
  const warnings: string[] = [];

  for (let i = 0; i < settled.length; i++) {
    const result = settled[i]!;
    const target = targets[i]!;
    if (result.status === "fulfilled") {
      deliveries.push({
        targetType: "guild",
        targetHandle: `@${found.guildSlug}`,
        engineerSlug: target.engineerSlug,
        engineerName: target.engineerName,
        agentId: target.agentId,
        action: "messaged",
      });
    } else {
      const reason =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      warnings.push(
        `Failed to notify ${target.engineerName} (@${target.engineerSlug}, ${target.agentId}): ${reason}`,
      );
    }
  }

  return {
    guild: found.guildName,
    deliveries,
    warnings,
  };
}

export interface DispatchTargetInput {
  workspaceId: string;
  target: string;
  message?: string;
  fromAgentId?: string | null;
  fromLabel?: string | null;
  fromWorkspaceName?: string | null;
  forceNew?: boolean;
  source?: "mention" | "slash" | "tool" | "ui";
}

export interface DispatchTargetResult {
  deliveries: RoutingDelivery[];
  warnings: string[];
  summary: string;
}

export async function dispatchTarget(
  paseo: PaseoApi,
  input: DispatchTargetInput,
): Promise<DispatchTargetResult> {
  const cleanTarget = input.target.trim().replace(/^@+/, "");
  const team = await listWorkspaceTeam(paseo, input.workspaceId);

  const assignedEngineer = findEngineerByHandle(team.assigned, cleanTarget);
  if (assignedEngineer) {
    const result = await startOrMessageEngineer(paseo, {
      workspaceId: input.workspaceId,
      engineerSlug: assignedEngineer.engineer.slug,
      message: input.message,
      fromAgentId: input.fromAgentId,
      fromLabel: input.fromLabel,
      fromWorkspaceName: input.fromWorkspaceName,
      forceNew: input.forceNew,
      source: input.source,
      team,
    });
    const delivery: RoutingDelivery = {
      targetType: "engineer",
      targetHandle: `@${result.engineerSlug}`,
      engineerSlug: result.engineerSlug,
      engineerName: result.engineerName,
      agentId: result.agentId,
      action: result.action === "started" ? "started" : "messaged",
    };
    return {
      deliveries: [delivery],
      warnings: [],
      summary:
        result.action === "started"
          ? `Started ${result.engineerName} (@${result.engineerSlug})`
          : `Messaged ${result.engineerName} (@${result.engineerSlug})`,
    };
  }

  const guildMatch = findGuildByHandle(team.assigned, cleanTarget);
  if (guildMatch) {
    const message = input.message?.trim() ?? "";
    if (!message) {
      const warning = `Provide a message when notifying guild @${guildMatch.guildSlug}.`;
      return {
        deliveries: [],
        warnings: [warning],
        summary: warning,
      };
    }
    const result = await messageGuild(paseo, {
      workspaceId: input.workspaceId,
      guild: guildMatch.guildSlug,
      message,
      fromAgentId: input.fromAgentId,
      fromLabel: input.fromLabel,
      fromWorkspaceName: input.fromWorkspaceName,
      source: input.source,
      team,
    });
    const summary =
      result.deliveries.length > 0
        ? `Messaged ${result.deliveries.length} Engineer${result.deliveries.length === 1 ? "" : "s"} in @${guildMatch.guildSlug}: ${result.deliveries.map((d) => d.engineerName).join(", ")}`
        : (result.warnings[0] ?? `No active Engineers notified in @${guildMatch.guildSlug}.`);
    return {
      deliveries: result.deliveries,
      warnings: result.warnings,
      summary,
    };
  }

  const projectLabel = team.projectName ? ` "${team.projectName}"` : "";
  const assignedHandles = team.assigned.map((e) => `@${e.engineer.slug}`);
  const guildHandles = team.guilds.map((g) => `@${g.slug}`);
  const availableList = [...assignedHandles, ...guildHandles].join(", ");

  const globalEngineer = findGlobalEngineerByHandle(team.allEngineers, cleanTarget);
  if (globalEngineer) {
    throw new Error(
      `Engineer "${globalEngineer.name}" (@${globalEngineer.slug}) is not assigned to project${projectLabel}. You may only work with Engineers assigned to this project: ${availableList || "none"}.`,
    );
  }

  throw new Error(
    `No assigned Engineer or guild matching "@${cleanTarget}" in project${projectLabel}.${availableList ? ` Assigned targets: ${availableList}.` : " No Engineers are assigned to this project."}`,
  );
}

export async function listAllWorkspacesActiveEngineers(
  paseo: PaseoApi,
): Promise<CrossWorkspaceEngineerInstance[]> {
  const [workspaces, agents, engineers] = await Promise.all([
    listAllWorkspaces(paseo).catch(() => [] as PaseoWorkspace[]),
    listActiveAgents(paseo),
    listEngineers(),
  ]);

  const workspaceNames = new Map<string, string>();
  for (const ws of workspaces) {
    workspaceNames.set(ws.id, ws.title || ws.name);
  }

  const engineersBySlug = new Map<string, EngineerConfig>();
  for (const engineer of engineers) {
    engineersBySlug.set(engineer.slug, engineer);
  }

  const results: CrossWorkspaceEngineerInstance[] = [];
  for (const agent of agents) {
    const meta = extractAgentEngineerMetadata(agent);
    if (!meta) continue;
    const globalConfig = engineersBySlug.get(meta.engineerSlug);
    const workspaceId = agent.workspaceId ?? "";
    results.push({
      engineerSlug: meta.engineerSlug,
      engineerName: globalConfig?.name ?? meta.engineerName ?? agent.title ?? meta.engineerSlug,
      guilds: globalConfig?.guilds ?? meta.guilds,
      instance: toActiveInstance(
        agent,
        workspaceId,
        workspaceId ? (workspaceNames.get(workspaceId) ?? null) : null,
      ),
    });
  }

  return results;
}
