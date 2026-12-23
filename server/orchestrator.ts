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
  aggregateAssignedGuilds,
  formatAttributedMessage,
} from "./prompts";
import { listEngineers, readProjectTeam } from "./storage";

const providerAppendPromptSupport = new Map<string, boolean>();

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

export async function inferNeedsInlineContext(
  paseo: PaseoApi,
  rawProvider: string,
  cwd?: string | null,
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

    const mergedOptions: Record<string, unknown> = {
      ...(profile.featureValues ?? {}),
      ...(profile.options ?? {}),
    };
    const hasOptions = Object.keys(mergedOptions).length > 0;

    const config: PaseoAgentConfig = {
      provider: formatProviderModelSpec(rawProvider, profile.model),
      ...(profile.modeId ? { modeId: profile.modeId } : {}),
      ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
      ...(hasOptions ? { options: mergedOptions } : {}),
      ...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
    };

    const needsInlineContext = await inferNeedsInlineContext(paseo, rawProvider, cwd);
    return { config, rawProvider, needsInlineContext };
  }

  const rawProvider = engineer.provider.trim();
  if (!rawProvider) {
    throw new Error(
      `Engineer "${engineer.name}" (@${engineer.slug}) has no provider configured. Set a provider or select a Paseo agent profile.`,
    );
  }

  const hasOptions = Object.keys(engineer.providerOptions).length > 0;
  const config: PaseoAgentConfig = {
    provider: formatProviderModelSpec(rawProvider, engineer.model),
    ...(engineer.modeId.trim() ? { modeId: engineer.modeId.trim() } : {}),
    ...(engineer.thinkingOptionId.trim()
      ? { thinkingOptionId: engineer.thinkingOptionId.trim() }
      : {}),
    ...(hasOptions ? { options: { ...engineer.providerOptions } } : {}),
  };

  const needsInlineContext = await inferNeedsInlineContext(paseo, rawProvider, cwd);
  return { config, rawProvider, needsInlineContext };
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
  source?: "mention" | "slash" | "tool" | "ui";
  skipAgentId?: string | null;
  activeTurnBehavior?: ActiveTurnBehaviorOption;
  team?: WorkspaceTeamSnapshot;
}

export interface StartOrMessageEngineerResult {
  action: "started" | "messaged";
  agentId: string;
  engineerSlug: string;
  engineerName: string;
  workspaceId: string;
}

export async function startOrMessageEngineer(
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

  if (!input.forceNew && candidateInstances.length > 0) {
    const targetInstance = candidateInstances[0]!;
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

  // Only resolve full context here for inline providers; native providers resolve in agent.open.before.
  let inlineContextBlock: string | undefined;
  let inlineContextFingerprint: string | undefined;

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

  if (needsInlineContext) {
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

  const metadata: Record<string, JsonValue> = {
    [ENGINEER_METADATA_KEY]: {
      engineerSlug: globalEngineer.slug,
      engineerName: globalEngineer.name,
      guilds: globalEngineer.guilds,
      projectId: team.projectId,
      inlineContextInjected: needsInlineContext,
      ...(needsInlineContext && inlineContextFingerprint
        ? { contextFingerprint: inlineContextFingerprint }
        : {}),
    },
  };

  const prompt: string | undefined = needsInlineContext
    ? inlineContextBlock
    : formattedUserMessage || undefined;

  const created = await paseo.workspaces.ref(input.workspaceId).agents.create({
    config,
    title: globalEngineer.name,
    ...(prompt !== undefined ? { prompt } : {}),
    labels,
    metadata,
  });

  if (needsInlineContext && inlineContextFingerprint) {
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
      action: result.action,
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
