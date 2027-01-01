import * as path from "node:path";
import type { PluginHandlerContext, PluginHookAgent } from "@getpaseo/plugin/server";
import {
  WORKER_LABEL_KEY,
  WORKER_METADATA_KEY,
  WORKER_NAME_LABEL_KEY,
  WORKER_TEAMS_LABEL_KEY,
  formatProviderModelSpec,
  slugify,
  workerTeamSlugs,
  type ActiveWorkerInstance,
  type ModelConfigMode,
  type ProjectWorkerAssignment,
  type RoutingDelivery,
  type TeamSummary,
  type WorkerConfig,
  type WorkspaceWorkerEntry,
} from "../shared/types";
import { recordAgentContextFingerprint, resolveWorkerContext } from "./context-resolver";
import {
  extractAgentWorkerMetadata,
  extractAgentWorkerSlug,
  isDreamAgent,
  mergeProfileOptions,
  resolveAgentProfile,
} from "./knowledge";
import {
  canonicalizeExistingPath,
  findWorkspaceById,
  listAllWorkspaces,
  resolveBoundTarget,
  resolveBoundWorkspace,
} from "./project-binding";
import {
  INLINE_CONTEXT_PREFIX,
  aggregateAssignedTeams,
  formatAttributedMessage,
} from "./prompts";
import { listWorkers, readProjectWorkforce } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];
type JsonValue = PluginHookAgent["metadata"][string];
type PaseoWorkspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];
type PaseoAgent = Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"][number]["agent"];
type PaseoAgentConfig = Parameters<
  ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]
>[0]["config"];

export { extractAgentWorkerMetadata, extractAgentWorkerSlug };

const MAX_DELIVERED_INLINE_CONTEXT_AGENTS = 2000;
const providerAppendPromptSupport = new Map<string, boolean>();
const inFlightStartOnlyByKey = new Map<string, Promise<StartOrMessageWorkerResult>>();
const deliveredInlineContextAgents = new Set<string>();
const inFlightPendingInlineContextAgents = new Set<string>();

export function markInlineContextDelivered(agentId: string): void {
  if (!agentId || deliveredInlineContextAgents.has(agentId)) return;
  if (deliveredInlineContextAgents.size >= MAX_DELIVERED_INLINE_CONTEXT_AGENTS) {
    const oldest = deliveredInlineContextAgents.values().next().value;
    if (oldest !== undefined) deliveredInlineContextAgents.delete(oldest);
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
  if (normalized) providerAppendPromptSupport.set(normalized, supported);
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

export interface WorkspaceWorkforceSnapshot {
  workspaceId: string;
  workspaceName: string | null;
  workspace: PaseoWorkspace | null;
  cwd: string | null;
  projectId: string | null;
  projectName: string | null;
  projectPath: string | null;
  projectRootPath: string | null;
  assignments: Record<string, ProjectWorkerAssignment>;
  assigned: WorkspaceWorkerEntry[];
  teams: TeamSummary[];
  allWorkers: WorkerConfig[];
  activeAgents: PaseoAgent[];
  parseError?: string;
}

export interface CrossWorkspaceWorkerInstance {
  workerSlug: string;
  workerName: string;
  teams: string[];
  instance: ActiveWorkerInstance;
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
  const workspace = await findWorkspaceById(paseo, workspaceId);

  const workspaceDirectory = workspace?.workspaceDirectory ?? null;
  let cwd = workspaceDirectory ?? workspace?.projectRootPath ?? fallbackCwd ?? null;
  let projectId = workspace?.projectId ?? null;
  let projectName = workspace
    ? workspace.projectCustomName || workspace.projectDisplayName || null
    : null;
  let projectRootPath = workspace?.projectRootPath ?? null;
  const workspaceName = workspace ? workspace.title || workspace.name : null;

  if (!projectRootPath || !projectName || !projectId) {
    try {
      const { projects } = await paseo.projects.list();
      const matched =
        (projectId ? projects.find((p) => p.projectId === projectId) : undefined) ??
        (cwd
          ? projects
              .filter((p) => Boolean(p.projectRootPath) && isPathInside(cwd!, p.projectRootPath))
              .sort((a, b) => b.projectRootPath.length - a.projectRootPath.length)[0]
          : undefined);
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

  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    const result = await paseo.agents.list({
      scope: "active",
      includeBackground: false,
      filter: {
        ...(workspaceId ? { workspaceId } : {}),
        includeArchived: false,
        includeBackground: false,
        includeInternal: false,
      },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });

    for (const { agent } of result.entries) {
      if (agent.archivedAt || agent.background || agent.internal || isDreamAgent(agent)) continue;
      if (workspaceId && agent.workspaceId && agent.workspaceId !== workspaceId) continue;
      agents.push(agent);
    }

    if (!result.pageInfo.hasMore || !result.pageInfo.nextCursor) break;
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

function sortActiveInstances(instances: ActiveWorkerInstance[]): ActiveWorkerInstance[] {
  return [...instances].sort(
    (a, b) => (INSTANCE_STATUS_PRIORITY[a.status] ?? 99) - (INSTANCE_STATUS_PRIORITY[b.status] ?? 99),
  );
}

function toActiveInstance(
  agent: PaseoAgent,
  workspaceId: string,
  workspaceName?: string | null,
): ActiveWorkerInstance {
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

export async function listWorkspaceWorkforce(
  paseo: PaseoApi,
  workspaceId: string,
  fallbackCwd?: string | null,
  options?: { includeActiveAgents?: boolean },
): Promise<WorkspaceWorkforceSnapshot> {
  const includeActiveAgents = options?.includeActiveAgents !== false;
  const [ctx, allWorkers, activeAgents] = await Promise.all([
    resolveWorkspaceContext(paseo, workspaceId, fallbackCwd),
    listWorkers(),
    includeActiveAgents
      ? listActiveAgents(paseo, workspaceId).catch((error) => {
          console.error(
            `[factory] Failed to list active agents for workspace "${workspaceId}":`,
            error,
          );
          return [] as PaseoAgent[];
        })
      : Promise.resolve([] as PaseoAgent[]),
  ]);

  const [canonicalWorkspaceDir, canonicalRootRaw, canonicalCwdRaw] = await Promise.all([
    ctx.workspaceDirectory
      ? canonicalizeExistingPath(ctx.workspaceDirectory).catch(() => null)
      : Promise.resolve(null),
    ctx.projectRootPath
      ? canonicalizeExistingPath(ctx.projectRootPath).catch(() => null)
      : Promise.resolve(null),
    !ctx.workspaceDirectory && ctx.cwd
      ? canonicalizeExistingPath(ctx.cwd).catch(() => null)
      : Promise.resolve(null),
  ]);
  const canonicalCwd = canonicalWorkspaceDir
    ? null
    : (canonicalCwdRaw ??
      (ctx.cwd ? await canonicalizeExistingPath(ctx.cwd).catch(() => null) : null));
  const canonicalProjectRoot = ctx.projectRootPath
    ? (canonicalRootRaw ?? path.resolve(ctx.projectRootPath))
    : null;

  const primaryProjectPath =
    canonicalWorkspaceDir ?? canonicalCwd ?? canonicalProjectRoot ?? ctx.cwd ?? ctx.projectRootPath;
  const workforceRead = primaryProjectPath
    ? await readProjectWorkforce(primaryProjectPath, canonicalProjectRoot ?? ctx.projectRootPath)
    : null;

  const activeBySlug = new Map<string, ActiveWorkerInstance[]>();
  for (const agent of activeAgents) {
    const slug = extractAgentWorkerSlug(agent);
    if (!slug) continue;
    const list = activeBySlug.get(slug) ?? [];
    list.push(toActiveInstance(agent, workspaceId, ctx.workspaceName));
    activeBySlug.set(slug, list);
  }

  const assignedMap = workforceRead?.config.workers ?? {};
  const assigned: WorkspaceWorkerEntry[] = [];
  for (const worker of allWorkers) {
    if (!Object.hasOwn(assignedMap, worker.slug)) continue;
    const assignment = assignedMap[worker.slug];
    if (!assignment) continue;
    assigned.push({
      worker,
      isDefault: assignment.default === true,
      activeInstances: sortActiveInstances(activeBySlug.get(worker.slug) ?? []),
    });
  }

  const resolvedProjectPath =
    canonicalWorkspaceDir ??
    canonicalProjectRoot ??
    (workforceRead?.exists ? path.dirname(path.dirname(workforceRead.configPath)) : primaryProjectPath);

  return {
    workspaceId,
    workspaceName: ctx.workspaceName,
    workspace: ctx.workspace,
    cwd: ctx.cwd,
    projectId: ctx.projectId,
    projectName: ctx.projectName,
    projectPath: resolvedProjectPath,
    projectRootPath: canonicalProjectRoot ?? ctx.projectRootPath,
    assignments: workforceRead && !workforceRead.parseError ? workforceRead.config.workers : {},
    assigned,
    teams: aggregateAssignedTeams(assigned),
    allWorkers,
    activeAgents,
    ...(workforceRead?.parseError ? { parseError: workforceRead.parseError } : {}),
  };
}

function findByHandle<T>(
  items: readonly T[],
  handle: string,
  getWorkerConfig: (item: T) => WorkerConfig,
): T | null {
  const targetSlug = slugify(handle.trim().replace(/^@+/, ""));
  if (!targetSlug) return null;
  return (
    items.find((item) => getWorkerConfig(item).slug === targetSlug) ??
    items.find((item) => slugify(getWorkerConfig(item).name) === targetSlug) ??
    null
  );
}

export function findWorkerByHandle(
  assigned: WorkspaceWorkerEntry[],
  handle: string,
): WorkspaceWorkerEntry | null {
  return findByHandle(assigned, handle, (entry) => entry.worker);
}

export function findGlobalWorkerByHandle(
  workers: WorkerConfig[],
  handle: string,
): WorkerConfig | null {
  return findByHandle(workers, handle, (worker) => worker);
}

export function findTeamByHandle(
  assigned: WorkspaceWorkerEntry[],
  handle: string,
): { teamName: string; teamSlug: string; members: WorkspaceWorkerEntry[] } | null {
  const targetSlug = slugify(handle.trim().replace(/^@+/, ""));
  if (!targetSlug) return null;

  const members: WorkspaceWorkerEntry[] = [];
  let teamName: string | null = null;

  for (const entry of assigned) {
    const matchingTeam = entry.worker.teams.find((t) => slugify(t) === targetSlug);
    if (matchingTeam) {
      teamName ??= matchingTeam;
      members.push(entry);
    }
  }

  return members.length > 0 && teamName ? { teamName, teamSlug: targetSlug, members } : null;
}

type ProviderSnapshotEntry = Awaited<
  ReturnType<PaseoApi["providers"]["snapshot"]>
>["entries"][number];

type CatalogModelLike = {
  id: string;
  isDefault?: boolean;
  isSelectable?: boolean;
};

function pickCatalogDefaultModelId(models?: ReadonlyArray<CatalogModelLike> | null): string | null {
  const match = models?.find(
    (model) => model.isDefault === true && model.isSelectable !== false && Boolean(model.id?.trim()),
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
  if (!normalized) return false;

  const observed = providerAppendPromptSupport.get(normalized);
  if (typeof observed === "boolean") return !observed;
  if (normalized.includes("antigravity") || normalized.includes("acp")) return true;
  if (preloadedSnapshotEntry) return preloadedSnapshotEntry.source === "custom";

  try {
    const snapshot = await paseo.providers.snapshot(cwd ? { cwd } : undefined);
    const entry = snapshot.entries.find((item) => item.provider.toLowerCase() === normalized);
    if (entry?.source === "custom") return true;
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
    return { providerSpec: cleanProvider, providerId: cleanProvider.slice(0, slashIdx).trim() };
  }

  const providerId = extractProviderId(cleanProvider);
  const normalizedProvider = providerId.toLowerCase();
  const listOptions = cwd ? { cwd } : undefined;
  let snapshotEntry: ProviderSnapshotEntry | undefined;
  let diagnosticDetail: string | null = null;

  try {
    const snapshot = await paseo.providers.snapshot(listOptions);
    snapshotEntry = snapshot.entries.find((e) => e.provider.toLowerCase() === normalizedProvider);
    const defaultFromSnapshot = pickCatalogDefaultModelId(snapshotEntry?.models);
    if (defaultFromSnapshot) {
      return {
        providerSpec: formatProviderModelSpec(providerId, defaultFromSnapshot),
        providerId,
        snapshotEntry,
      };
    }
    if (snapshotEntry?.error?.trim()) diagnosticDetail = snapshotEntry.error.trim();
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
      if (modelsResult?.error?.trim()) diagnosticDetail = modelsResult.error.trim();
    } catch (error) {
      diagnosticDetail ??= error instanceof Error ? error.message : String(error);
    }
  }

  const detailSuffix = diagnosticDetail ? ` (${diagnosticDetail})` : "";
  throw new Error(
    `${subjectLabel} uses provider "${providerId}" with no model selected, and the host catalog has no default model for "${providerId}"${detailSuffix}. Select an explicit model or choose a Paseo agent profile.`,
  );
}

export interface PreviewRoleContextInput {
  workerSlug: string;
  projectPath?: string;
  workspaceId?: string;
  provider?: string;
  profileId?: string;
  modelConfigMode?: ModelConfigMode;
}

export interface PreviewRoleContextResult {
  needsInlineContext: boolean;
  contextBlock: string;
  workerSlug: string;
  assigned: boolean;
  contextFingerprint: string;
}

export async function previewRoleContext(
  paseo: PaseoApi,
  input: PreviewRoleContextInput,
): Promise<PreviewRoleContextResult> {
  const [bound, allWorkers] = await Promise.all([
    resolveBoundTarget(paseo, { projectPath: input.projectPath, workspaceId: input.workspaceId }),
    listWorkers(),
  ]);
  const workforceRead = await readProjectWorkforce(bound.projectPath, bound.projectRootPath);
  const assignments = !workforceRead.parseError ? workforceRead.config.workers : {};
  const assigned: WorkspaceWorkerEntry[] = [];
  for (const worker of allWorkers) {
    if (!Object.hasOwn(assignments, worker.slug)) continue;
    const assignment = assignments[worker.slug];
    if (assignment) {
      assigned.push({ worker, isDefault: assignment.default === true, activeInstances: [] });
    }
  }

  const assignedEntry = findWorkerByHandle(assigned, input.workerSlug);
  if (!assignedEntry) {
    const normalizedSlug = slugify(input.workerSlug.replace(/^@+/, "")) || input.workerSlug.trim();
    const resolved = await resolveWorkerContext({
      paseo,
      worker: null,
      assigned,
      assignment: null,
      projectPath: null,
      projectName: bound.projectName,
      isAssignedWorker: false,
    });
    return {
      needsInlineContext: false,
      contextBlock: "",
      workerSlug: normalizedSlug,
      assigned: false,
      contextFingerprint: resolved.contextFingerprint,
    };
  }

  const worker = assignedEntry.worker;
  const effectiveMode = input.modelConfigMode ?? worker.modelConfigMode;
  let rawProvider = extractProviderId(input.provider);

  if (!rawProvider && effectiveMode === "profile") {
    const effectiveProfileId = input.profileId?.trim() || worker.agentProfileId.trim();
    if (effectiveProfileId) {
      const profile = await resolveAgentProfile(paseo, effectiveProfileId).catch(() => null);
      rawProvider = extractProviderId(profile?.provider);
    }
  }
  if (!rawProvider) rawProvider = extractProviderId(worker.provider);

  const [needsInlineContext, resolvedContext] = await Promise.all([
    rawProvider ? inferNeedsInlineContext(paseo, rawProvider, bound.projectPath) : Promise.resolve(false),
    resolveWorkerContext({
      paseo,
      worker,
      assigned,
      assignment: assignments[worker.slug] ?? {},
      projectPath: bound.projectPath,
      projectName: bound.projectName,
      isAssignedWorker: true,
    }),
  ]);

  return {
    needsInlineContext,
    contextBlock: needsInlineContext ? resolvedContext.buildInlinePrompt() : "",
    workerSlug: worker.slug,
    assigned: true,
    contextFingerprint: resolvedContext.contextFingerprint,
  };
}

export async function resolveWorkerAgentConfig(
  paseo: PaseoApi,
  worker: WorkerConfig,
  cwd?: string | null,
): Promise<{
  config: PaseoAgentConfig;
  rawProvider: string;
  needsInlineContext: boolean;
}> {
  if (worker.modelConfigMode === "profile") {
    const profileId = worker.agentProfileId.trim();
    if (!profileId) {
      throw new Error(
        `Worker "${worker.name}" (@${worker.slug}) uses profile mode but has no Paseo agent profile selected.`,
      );
    }
    const profile = await resolveAgentProfile(paseo, profileId);
    if (!profile) {
      throw new Error(
        `Agent profile "${profileId}" configured for Worker "${worker.name}" (@${worker.slug}) was not found in Paseo config.`,
      );
    }

    const rawProvider = profile.provider.trim();
    if (!rawProvider) {
      throw new Error(
        `Agent profile "${profile.name}" for Worker "${worker.name}" has no provider configured.`,
      );
    }

    const { providerSpec, providerId, snapshotEntry } = await resolveProviderModelSpec(
      paseo,
      rawProvider,
      profile.model,
      cwd,
      `Agent profile "${profile.name}" for Worker "${worker.name}" (@${worker.slug})`,
    );

    const mergedOptions = mergeProfileOptions(profile);
    const config: PaseoAgentConfig = {
      provider: providerSpec,
      ...(profile.modeId ? { modeId: profile.modeId } : {}),
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
      ...(Object.keys(mergedOptions).length > 0 ? { options: mergedOptions } : {}),
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
    };

    const needsInlineContext = await inferNeedsInlineContext(paseo, providerId, cwd, snapshotEntry);
    return { config, rawProvider: providerId, needsInlineContext };
  }

  const rawProvider = worker.provider.trim();
  if (!rawProvider) {
    throw new Error(
      `Worker "${worker.name}" (@${worker.slug}) has no provider configured. Set a provider or select a Paseo agent profile.`,
    );
  }

  const { providerSpec, providerId, snapshotEntry } = await resolveProviderModelSpec(
    paseo,
    rawProvider,
    worker.model,
    cwd,
    `Worker "${worker.name}" (@${worker.slug})`,
  );

  const config: PaseoAgentConfig = {
    provider: providerSpec,
    ...(worker.modeId.trim() ? { modeId: worker.modeId.trim() } : {}),
    ...(worker.thinkingOptionId.trim()
      ? { thinkingOptionId: worker.thinkingOptionId.trim() }
      : {}),
    ...(Object.keys(worker.providerOptions).length > 0
      ? { options: { ...worker.providerOptions } }
      : {}),
  };

  const needsInlineContext = await inferNeedsInlineContext(paseo, providerId, cwd, snapshotEntry);
  return { config, rawProvider: providerId, needsInlineContext };
}

export type ActiveTurnBehaviorOption = "steer" | "queue" | "interrupt";

export interface StartOrMessageWorkerInput {
  workspaceId: string;
  workerSlug: string;
  message?: string;
  fromAgentId?: string | null;
  fromLabel?: string | null;
  fromWorkspaceName?: string | null;
  forceNew?: boolean;
  startOnly?: boolean;
  source?: "mention" | "slash" | "tool" | "ui";
  skipAgentId?: string | null;
  activeTurnBehavior?: ActiveTurnBehaviorOption;
  workforce?: WorkspaceWorkforceSnapshot;
}

export interface StartOrMessageWorkerResult<
  Action extends "started" | "messaged" | "existing" = "started" | "messaged" | "existing",
> {
  action: Action;
  agentId: string;
  workerSlug: string;
  workerName: string;
  workspaceId: string;
}

export async function resolveBoundWorkforce(
  paseo: PaseoApi,
  workforce: WorkspaceWorkforceSnapshot,
) {
  if (!workforce.workspace || workforce.workspace.id !== workforce.workspaceId) {
    throw new Error("Cannot verify the workspace for this Worker roster.");
  }
  const bound = await resolveBoundWorkspace(paseo, workforce.workspaceId, workforce.workspace);
  if (
    bound.projectPath !== workforce.projectPath ||
    bound.projectRootPath !== workforce.projectRootPath ||
    (workforce.projectId !== null && bound.projectId !== workforce.projectId)
  ) {
    throw new Error("Worker roster does not match the workspace project.");
  }
  return bound;
}

async function startOrMessageWorkerInternal(
  paseo: PaseoApi,
  input: StartOrMessageWorkerInput,
): Promise<StartOrMessageWorkerResult> {
  const workforce = input.workforce ?? (await listWorkspaceWorkforce(paseo, input.workspaceId));

  const assignedEntry = findWorkerByHandle(workforce.assigned, input.workerSlug);
  const projectLabel = workforce.projectName ? ` "${workforce.projectName}"` : "";
  const assignedHandles = workforce.assigned.map((entry) => `@${entry.worker.slug}`).join(", ");

  if (!assignedEntry) {
    const globalMatch = findGlobalWorkerByHandle(workforce.allWorkers, input.workerSlug);
    if (globalMatch) {
      throw new Error(
        `Worker "${globalMatch.name}" (@${globalMatch.slug}) is not assigned to project${projectLabel}. You may only work with Workers assigned to this project: ${assignedHandles || "none"}.`,
      );
    }
    throw new Error(
      `Worker "${input.workerSlug}" is not assigned to project${projectLabel}. Assigned Workers: ${assignedHandles || "none"}.`,
    );
  }

  const globalWorker = assignedEntry.worker;
  const candidateInstances = input.skipAgentId
    ? assignedEntry.activeInstances.filter((inst) => inst.agentId !== input.skipAgentId)
    : assignedEntry.activeInstances;

  const trimmedMessage = input.message?.trim() ?? "";
  const isStartOnly = input.startOnly === true && trimmedMessage.length === 0;

  if (!input.forceNew && candidateInstances.length > 0) {
    if (input.source === "tool") await resolveBoundWorkforce(paseo, workforce);
    const targetInstance = candidateInstances[0]!;
    if (isStartOnly) {
      return {
        action: "existing",
        agentId: targetInstance.agentId,
        workerSlug: globalWorker.slug,
        workerName: globalWorker.name,
        workspaceId: input.workspaceId,
      };
    }

    const rawText =
      trimmedMessage || `Checking in - you were called in this workspace as ${globalWorker.name}.`;
    const formattedText = input.fromLabel
      ? formatAttributedMessage({
          message: rawText,
          fromLabel: input.fromLabel,
          fromAgentId: input.fromAgentId,
          fromWorkspaceName: input.fromWorkspaceName ?? workforce.workspaceName,
        })
      : rawText;

    await paseo.agents.ref(targetInstance.agentId).send(formattedText, {
      activeTurnBehavior: input.activeTurnBehavior ?? "steer",
      ...(input.fromAgentId && input.source === "tool" ? { sourceAgentId: input.fromAgentId } : {}),
    });

    return {
      action: "messaged",
      agentId: targetInstance.agentId,
      workerSlug: globalWorker.slug,
      workerName: globalWorker.name,
      workspaceId: input.workspaceId,
    };
  }

  const bound = await resolveBoundWorkforce(paseo, workforce);
  const { config, needsInlineContext } = await resolveWorkerAgentConfig(
    paseo,
    globalWorker,
    workforce.cwd,
  );

  let inlineContextBlock: string | undefined;
  let inlineContextFingerprint: string | undefined;
  const shouldInjectInlineContext = needsInlineContext && !isStartOnly;

  const formattedUserMessage = trimmedMessage
    ? input.fromLabel
      ? formatAttributedMessage({
          message: trimmedMessage,
          fromLabel: input.fromLabel,
          fromAgentId: input.fromAgentId,
          fromWorkspaceName: input.fromWorkspaceName ?? workforce.workspaceName,
        })
      : trimmedMessage
    : "";

  if (shouldInjectInlineContext) {
    const resolvedContext = await resolveWorkerContext({
      paseo,
      worker: globalWorker,
      assigned: workforce.assigned,
      assignment: workforce.assignments[globalWorker.slug] ?? {},
      projectPath: bound.projectPath,
      projectName: workforce.projectName,
      isAssignedWorker: true,
    });
    inlineContextFingerprint = resolvedContext.contextFingerprint;
    inlineContextBlock = resolvedContext.buildInlinePrompt(
      formattedUserMessage ||
        `You have joined this workspace as ${globalWorker.name}. Acknowledge briefly and wait for instructions.`,
    );
  }

  const created = await paseo.workspaces.ref(input.workspaceId).agents.create({
    config,
    title: globalWorker.name,
    ...(shouldInjectInlineContext
      ? { prompt: inlineContextBlock }
      : formattedUserMessage
        ? { prompt: formattedUserMessage }
        : {}),
    labels: {
      [WORKER_LABEL_KEY]: globalWorker.slug,
      [WORKER_NAME_LABEL_KEY]: globalWorker.name,
      [WORKER_TEAMS_LABEL_KEY]: workerTeamSlugs(globalWorker).join(","),
    },
    metadata: {
      [WORKER_METADATA_KEY]: {
        workerSlug: globalWorker.slug,
        workerName: globalWorker.name,
        teams: globalWorker.teams,
        projectId: workforce.projectId,
        inlineContextInjected: shouldInjectInlineContext,
        ...(isStartOnly ? { pendingInlineContext: true } : {}),
        ...(shouldInjectInlineContext && inlineContextFingerprint
          ? { contextFingerprint: inlineContextFingerprint }
          : {}),
      },
    } satisfies Record<string, JsonValue>,
  });

  if (shouldInjectInlineContext && inlineContextFingerprint) {
    await recordAgentContextFingerprint(
      created.id,
      globalWorker.slug,
      inlineContextFingerprint,
    ).catch(() => {});
  }

  return {
    action: "started",
    agentId: created.id,
    workerSlug: globalWorker.slug,
    workerName: globalWorker.name,
    workspaceId: input.workspaceId,
  };
}

export async function startOrMessageWorker(
  paseo: PaseoApi,
  input: StartOrMessageWorkerInput & { startOnly?: false },
): Promise<StartOrMessageWorkerResult<"started" | "messaged">>;
export async function startOrMessageWorker(
  paseo: PaseoApi,
  input: StartOrMessageWorkerInput,
): Promise<StartOrMessageWorkerResult>;
export async function startOrMessageWorker(
  paseo: PaseoApi,
  input: StartOrMessageWorkerInput,
): Promise<StartOrMessageWorkerResult> {
  if (input.workforce && input.workforce.workspaceId !== input.workspaceId) {
    throw new Error("Worker roster does not match the requested workspace.");
  }

  const isDedupableStartOnly =
    input.startOnly === true && !input.forceNew && (input.message?.trim() ?? "").length === 0;
  if (!isDedupableStartOnly) {
    return startOrMessageWorkerInternal(paseo, input);
  }

  const normalizedHandle = slugify(input.workerSlug.trim().replace(/^@+/, ""));
  if (!normalizedHandle) return startOrMessageWorkerInternal(paseo, input);

  const dedupKey = `${input.workspaceId.trim()}::${normalizedHandle}`;
  const existingPromise = inFlightStartOnlyByKey.get(dedupKey);
  if (existingPromise) return existingPromise;

  const promise = startOrMessageWorkerInternal(paseo, input).finally(() => {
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
  if (
    agent.background ||
    isDreamAgent(agent) ||
    !agent.workspaceId ||
    deliveredInlineContextAgents.has(agent.id) ||
    inFlightPendingInlineContextAgents.has(agent.id)
  ) {
    return false;
  }

  const workerMeta = extractAgentWorkerMetadata({ metadata: agent.metadata });
  if (!workerMeta?.pendingInlineContext) return false;
  if (workerMeta.inlineContextInjected) {
    markInlineContextDelivered(agent.id);
    return false;
  }

  inFlightPendingInlineContextAgents.add(agent.id);
  try {
    if (deliveredInlineContextAgents.has(agent.id)) return false;

    if (turnId) {
      const timeline = await paseo.agents
        .ref(agent.id)
        .timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true })
        .catch(() => null);
      const userEntry = timeline?.entries.find(
        (entry) => entry.turnId === turnId && entry.item.type === "user_message",
      );
      if (userEntry?.item.type === "user_message" && userEntry.item.text.includes(INLINE_CONTEXT_PREFIX)) {
        markInlineContextDelivered(agent.id);
        await paseo.agents
          .ref(agent.id)
          .setMetadata({
            [WORKER_METADATA_KEY]: {
              workerSlug: workerMeta.workerSlug,
              ...(workerMeta.workerName ? { workerName: workerMeta.workerName } : {}),
              teams: workerMeta.teams,
              ...(workerMeta.projectId !== undefined ? { projectId: workerMeta.projectId } : {}),
              inlineContextInjected: true,
              pendingInlineContext: false,
              ...(workerMeta.contextFingerprint
                ? { contextFingerprint: workerMeta.contextFingerprint }
                : {}),
            },
          })
          .catch(() => {});
        return false;
      }
    }

    const workforce = await listWorkspaceWorkforce(paseo, agent.workspaceId, agent.cwd, {
      includeActiveAgents: false,
    }).catch(() => null);
    if (!workforce) return false;
    const assignedEntry = workforce.assigned.find(
      ({ worker }) => worker.slug === workerMeta.workerSlug,
    );
    if (!assignedEntry) return false;
    const bound = await resolveBoundWorkforce(paseo, workforce).catch(() => null);
    if (!bound) return false;

    const { worker } = assignedEntry;
    const resolvedContext = await resolveWorkerContext({
      paseo,
      worker,
      assigned: workforce.assigned,
      assignment: workforce.assignments[worker.slug] ?? {},
      projectPath: bound.projectPath,
      projectName: workforce.projectName ?? bound.projectName,
      isAssignedWorker: true,
    });

    const contextBlock = resolvedContext.buildInlinePrompt();
    if (!contextBlock) {
      markInlineContextDelivered(agent.id);
      return false;
    }
    if (deliveredInlineContextAgents.has(agent.id)) return false;

    await paseo.agents.ref(agent.id).send(contextBlock, { activeTurnBehavior: "steer" });
    markInlineContextDelivered(agent.id);

    await Promise.all([
      recordAgentContextFingerprint(agent.id, worker.slug, resolvedContext.contextFingerprint).catch(
        () => {},
      ),
      paseo.agents
        .ref(agent.id)
        .setMetadata({
          [WORKER_METADATA_KEY]: {
            workerSlug: worker.slug,
            workerName: worker.name,
            teams: worker.teams,
            ...(workerMeta.projectId !== undefined ? { projectId: workerMeta.projectId } : {}),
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

export interface MessageTeamInput {
  workspaceId: string;
  team: string;
  message: string;
  fromAgentId?: string | null;
  fromLabel?: string | null;
  fromWorkspaceName?: string | null;
  source?: "mention" | "slash" | "tool" | "ui";
  alreadyNotifiedAgentIds?: Set<string>;
  activeTurnBehavior?: ActiveTurnBehaviorOption;
  workforce?: WorkspaceWorkforceSnapshot;
}

export interface MessageTeamResult {
  team: string;
  deliveries: RoutingDelivery[];
  warnings: string[];
}

export async function messageTeam(
  paseo: PaseoApi,
  input: MessageTeamInput,
): Promise<MessageTeamResult> {
  const workforce = input.workforce ?? (await listWorkspaceWorkforce(paseo, input.workspaceId));
  const found = findTeamByHandle(workforce.assigned, input.team);

  if (!found) {
    const knownTeams = workforce.teams.map((t) => `@${t.slug}`).join(", ");
    return {
      team: input.team.replace(/^@+/, ""),
      deliveries: [],
      warnings: [
        `No team matching "${input.team}" is assigned to this project.${knownTeams ? ` Available teams: ${knownTeams}.` : ""}`,
      ],
    };
  }

  const trimmedMessage = input.message.trim();
  if (!trimmedMessage) {
    return {
      team: found.teamName,
      deliveries: [],
      warnings: [`Cannot message team @${found.teamSlug} with an empty message.`],
    };
  }

  const targets: Array<{ agentId: string; workerSlug: string; workerName: string }> = [];
  const seenAgentIds = new Set<string>(input.alreadyNotifiedAgentIds ?? []);
  if (input.fromAgentId) seenAgentIds.add(input.fromAgentId);

  const inactiveMembers: string[] = [];
  for (const member of found.members) {
    if (member.activeInstances.length === 0) {
      inactiveMembers.push(`@${member.worker.slug}`);
      continue;
    }
    for (const instance of member.activeInstances) {
      if (seenAgentIds.has(instance.agentId)) continue;
      seenAgentIds.add(instance.agentId);
      targets.push({
        agentId: instance.agentId,
        workerSlug: member.worker.slug,
        workerName: member.worker.name,
      });
    }
  }

  if (targets.length === 0) {
    const inactiveHint =
      inactiveMembers.length > 0
        ? ` Inactive members: ${inactiveMembers.join(", ")}. Call a Worker directly to start them.`
        : "";
    return {
      team: found.teamName,
      deliveries: [],
      warnings: [
        `No other active Workers in team "${found.teamName}" (@${found.teamSlug}) in this workspace.${inactiveHint}`,
      ],
    };
  }

  const formattedText = input.fromLabel
    ? formatAttributedMessage({
        message: trimmedMessage,
        fromLabel: input.fromLabel,
        fromAgentId: input.fromAgentId,
        fromWorkspaceName: input.fromWorkspaceName ?? workforce.workspaceName,
        teamTarget: found.teamSlug,
      })
    : trimmedMessage;

  const settled = await Promise.allSettled(
    targets.map(async (target) => {
      await paseo.agents.ref(target.agentId).send(formattedText, {
        activeTurnBehavior: input.activeTurnBehavior ?? "steer",
        ...(input.fromAgentId && input.source === "tool" ? { sourceAgentId: input.fromAgentId } : {}),
      });
      return target;
    }),
  );

  const deliveries: RoutingDelivery[] = [];
  const warnings: string[] = [];
  for (let i = 0; i < settled.length; i += 1) {
    const result = settled[i]!;
    const target = targets[i]!;
    if (result.status === "fulfilled") {
      deliveries.push({
        targetType: "team",
        targetHandle: `@${found.teamSlug}`,
        workerSlug: target.workerSlug,
        workerName: target.workerName,
        agentId: target.agentId,
        action: "messaged",
      });
    } else {
      const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
      warnings.push(
        `Failed to notify ${target.workerName} (@${target.workerSlug}, ${target.agentId}): ${reason}`,
      );
    }
  }

  return { team: found.teamName, deliveries, warnings };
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
  const workforce = await listWorkspaceWorkforce(paseo, input.workspaceId);

  const assignedWorker = findWorkerByHandle(workforce.assigned, cleanTarget);
  if (assignedWorker) {
    const result = await startOrMessageWorker(paseo, {
      workspaceId: input.workspaceId,
      workerSlug: assignedWorker.worker.slug,
      message: input.message,
      fromAgentId: input.fromAgentId,
      fromLabel: input.fromLabel,
      fromWorkspaceName: input.fromWorkspaceName,
      forceNew: input.forceNew,
      source: input.source,
      workforce,
    });
    const action = result.action === "started" ? "started" : "messaged";
    return {
      deliveries: [
        {
          targetType: "worker",
          targetHandle: `@${result.workerSlug}`,
          workerSlug: result.workerSlug,
          workerName: result.workerName,
          agentId: result.agentId,
          action,
        },
      ],
      warnings: [],
      summary: `${action === "started" ? "Started" : "Messaged"} ${result.workerName} (@${result.workerSlug})`,
    };
  }

  const teamMatch = findTeamByHandle(workforce.assigned, cleanTarget);
  if (teamMatch) {
    const message = input.message?.trim() ?? "";
    if (!message) {
      const warning = `Provide a message when notifying team @${teamMatch.teamSlug}.`;
      return { deliveries: [], warnings: [warning], summary: warning };
    }
    const result = await messageTeam(paseo, {
      workspaceId: input.workspaceId,
      team: teamMatch.teamSlug,
      message,
      fromAgentId: input.fromAgentId,
      fromLabel: input.fromLabel,
      fromWorkspaceName: input.fromWorkspaceName,
      source: input.source,
      workforce,
    });
    const summary =
      result.deliveries.length > 0
        ? `Messaged ${result.deliveries.length} Worker${result.deliveries.length === 1 ? "" : "s"} in @${teamMatch.teamSlug}: ${result.deliveries.map((d) => d.workerName).join(", ")}`
        : (result.warnings[0] ?? `No active Workers notified in @${teamMatch.teamSlug}.`);
    return { deliveries: result.deliveries, warnings: result.warnings, summary };
  }

  const projectLabel = workforce.projectName ? ` "${workforce.projectName}"` : "";
  const availableList = [
    ...workforce.assigned.map((e) => `@${e.worker.slug}`),
    ...workforce.teams.map((t) => `@${t.slug}`),
  ].join(", ");

  const globalWorker = findGlobalWorkerByHandle(workforce.allWorkers, cleanTarget);
  if (globalWorker) {
    throw new Error(
      `Worker "${globalWorker.name}" (@${globalWorker.slug}) is not assigned to project${projectLabel}. You may only work with Workers assigned to this project: ${availableList || "none"}.`,
    );
  }
  throw new Error(
    `No assigned Worker or team matching "@${cleanTarget}" in project${projectLabel}.${availableList ? ` Assigned targets: ${availableList}.` : " No Workers are assigned to this project."}`,
  );
}

export async function listAllWorkspacesActiveWorkers(
  paseo: PaseoApi,
): Promise<CrossWorkspaceWorkerInstance[]> {
  const [workspaces, agents, workers] = await Promise.all([
    listAllWorkspaces(paseo).catch(() => [] as PaseoWorkspace[]),
    listActiveAgents(paseo),
    listWorkers(),
  ]);

  const workspaceNames = new Map(workspaces.map((ws) => [ws.id, ws.title || ws.name]));
  const workersBySlug = new Map(workers.map((w) => [w.slug, w]));

  const results: CrossWorkspaceWorkerInstance[] = [];
  for (const agent of agents) {
    const meta = extractAgentWorkerMetadata(agent);
    if (!meta) continue;
    const globalConfig = workersBySlug.get(meta.workerSlug);
    const workspaceId = agent.workspaceId ?? "";
    results.push({
      workerSlug: meta.workerSlug,
      workerName: globalConfig?.name ?? meta.workerName ?? agent.title ?? meta.workerSlug,
      teams: globalConfig?.teams ?? meta.teams,
      instance: toActiveInstance(
        agent,
        workspaceId,
        workspaceId ? (workspaceNames.get(workspaceId) ?? null) : null,
      ),
    });
  }

  return results;
}
