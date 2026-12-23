import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
  slugify,
  type EngineerConfig,
  type KnowledgeTarget,
  type ProjectEngineerAssignment,
  type WorkspaceEngineerEntry,
} from "../shared/types";
import { withTargetLock } from "./journal";
import {
  ACTIVE_FILE_MAX_BYTES,
  ACTIVE_FILE_MAX_LINES,
  MAX_MEMORY_FILE_BYTES,
  assertSafeWalk,
  compareCodeUnits,
  getGlobalKnowledgeRoot,
  getKnowledgeBaseSegments,
  getKnowledgeFilePath,
  getKnowledgeFileSegments,
  getPluginDataDir,
  isDreamAgent,
  isEnoent,
  listTopicIdsInScope,
  readSafeTextFile,
  sha256Text,
  truncateActiveFileForPrompt,
  writeOperationalFileAtomic,
  type TruncatedActiveFile,
} from "./knowledge";
import { resolveBoundWorkspace } from "./project-binding";
import {
  buildAdditiveInitialPrompt,
  buildEngineerRolePrompt,
  buildTeamRosterPrompt,
} from "./prompts";
import {
  resolveActiveSkillsForEngineer,
  type ResolvedActiveSkill,
} from "./skills";
import { getEngineer, listEngineers, readProjectTeam } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];

const MAX_TRACKED_AGENT_FINGERPRINTS = 2000;
const FINGERPRINT_LOCK_KEY = "__agent_fingerprints__";

interface ScopeMemorySnapshot {
  scope: "global" | "project";
  memoryPath: string;
  decisionsPath: string;
  archivePath: string;
  topicsDirPath: string;
  memory: (TruncatedActiveFile & { revision: string }) | null;
  decisions: (TruncatedActiveFile & { revision: string }) | null;
  archiveExists: boolean;
  topics: Array<{ id: string; path: string }>;
}

export interface ResolvedEngineerContext {
  engineer: EngineerConfig | null;
  assigned: boolean;
  assignment: ProjectEngineerAssignment | null;
  projectPath: string | null;
  projectName: string | null;
  rolePrompt: string;
  knowledgePrompt: string;
  skillsPrompt: string;
  rosterPrompt: string;
  /** Prompt sections in canonical injection order (suitable for appendSystemPrompt). */
  appendPrompts: string[];
  /** Full inline context block (with optional initial message) for non-append providers. */
  buildInlinePrompt: (message?: string) => string;
  activeSkills: ResolvedActiveSkill[];
  globalMemoryEnabled: boolean;
  projectMemoryEnabled: boolean;
  globalSkillsEnabled: boolean;
  projectSkillsEnabled: boolean;
  contextFingerprint: string;
}

async function readScopeMemorySnapshot(
  scope: "global" | "project",
  rootDir: string,
  target: KnowledgeTarget,
): Promise<ScopeMemorySnapshot> {
  const memoryFile = { kind: "memory" as const };
  const decisionsFile = { kind: "decisions" as const };
  const archiveFile = { kind: "archive" as const };

  const memoryPath = getKnowledgeFilePath(rootDir, target, memoryFile);
  const decisionsPath = getKnowledgeFilePath(rootDir, target, decisionsFile);
  const archivePath = getKnowledgeFilePath(rootDir, target, archiveFile);
  const topicsDirPath = path.join(rootDir, ...getKnowledgeBaseSegments(target, "memory"), "memory");

  let memoryRaw: string | null = null;
  let decisionsRaw: string | null = null;
  let archiveExists = false;
  let topicIds: string[] = [];

  try {
    memoryRaw = await readSafeTextFile(
      rootDir,
      getKnowledgeFileSegments(target, memoryFile),
      MAX_MEMORY_FILE_BYTES,
    );
  } catch (error) {
    console.error(`[paseo-engineers] Failed to read ${scope} memory.md:`, error);
  }

  try {
    decisionsRaw = await readSafeTextFile(
      rootDir,
      getKnowledgeFileSegments(target, decisionsFile),
      MAX_MEMORY_FILE_BYTES,
    );
  } catch (error) {
    console.error(`[paseo-engineers] Failed to read ${scope} decisions.md:`, error);
  }

  try {
    const walk = await assertSafeWalk(
      rootDir,
      getKnowledgeFileSegments(target, archiveFile),
      "read",
      "file",
    );
    archiveExists = walk.exists;
  } catch (error) {
    console.error(`[paseo-engineers] Failed to inspect ${scope} decisions-archive.md:`, error);
  }

  try {
    topicIds = await listTopicIdsInScope(rootDir, target);
  } catch (error) {
    console.error(`[paseo-engineers] Failed to list ${scope} topic files:`, error);
  }

  const topics: Array<{ id: string; path: string }> = topicIds.map((id) => ({
    id,
    path: getKnowledgeFilePath(rootDir, target, { kind: "topic", id }),
  }));

  return {
    scope,
    memoryPath,
    decisionsPath,
    archivePath,
    topicsDirPath,
    memory:
      memoryRaw !== null
        ? { ...truncateActiveFileForPrompt(memoryRaw), revision: sha256Text(memoryRaw) }
        : null,
    decisions:
      decisionsRaw !== null
        ? { ...truncateActiveFileForPrompt(decisionsRaw), revision: sha256Text(decisionsRaw) }
        : null,
    archiveExists,
    topics,
  };
}

function renderScopeMemorySection(snapshot: ScopeMemorySnapshot): string {
  const title =
    snapshot.scope === "global"
      ? "### Global Memory & Decisions"
      : "### Project Memory & Decisions";
  const lines: string[] = [title];

  lines.push(
    `- Memory file: \`${snapshot.memoryPath}\``,
    `- Decisions file: \`${snapshot.decisionsPath}\``,
    `- Topic files directory: \`${snapshot.topicsDirPath}/<topic>.md\``,
    `- Decisions archive: \`${snapshot.archivePath}\`${snapshot.archiveExists ? " (present; read on demand)" : " (on demand)"}`,
  );

  if (snapshot.topics.length > 0) {
    const topicList = snapshot.topics.map((t) => `\`${t.path}\``).join(", ");
    lines.push(`- Existing topic files (read on demand): ${topicList}`);
  }

  if (snapshot.memory && snapshot.memory.text.trim().length > 0) {
    lines.push("", `#### ${snapshot.scope === "global" ? "Global" : "Project"} memory.md`);
    if (snapshot.memory.truncated) {
      lines.push(
        `_(Showing first ${snapshot.memory.includedLines} of ${snapshot.memory.totalLines} lines, ${snapshot.memory.includedBytes} of ${snapshot.memory.totalBytes} bytes; read \`${snapshot.memoryPath}\` for full content.)_`,
      );
    }
    lines.push("", snapshot.memory.text.trimEnd());
  }

  if (snapshot.decisions && snapshot.decisions.text.trim().length > 0) {
    lines.push("", `#### ${snapshot.scope === "global" ? "Global" : "Project"} decisions.md`);
    if (snapshot.decisions.truncated) {
      lines.push(
        `_(Showing first ${snapshot.decisions.includedLines} of ${snapshot.decisions.totalLines} lines, ${snapshot.decisions.includedBytes} of ${snapshot.decisions.totalBytes} bytes; read \`${snapshot.decisionsPath}\` for full content.)_`,
      );
    }
    lines.push("", snapshot.decisions.text.trimEnd());
  }

  return lines.join("\n");
}

function buildKnowledgePrompt(input: {
  globalSnapshot: ScopeMemorySnapshot | null;
  projectSnapshot: ScopeMemorySnapshot | null;
}): string {
  const { globalSnapshot, projectSnapshot } = input;
  if (!globalSnapshot && !projectSnapshot) {
    return "";
  }

  const lines: string[] = ["## Engineer Memory & Decisions"];

  if (globalSnapshot && projectSnapshot) {
    lines.push(
      "",
      "**Precedence:** Project memory and decisions override Global memory and decisions whenever they conflict.",
    );
  }

  // Order: Global first, then Project.
  if (globalSnapshot) {
    lines.push("", renderScopeMemorySection(globalSnapshot));
  }
  if (projectSnapshot) {
    lines.push("", renderScopeMemorySection(projectSnapshot));
  }

  const guidanceLines: string[] = [
    "",
    "### Maintaining Memory & Decisions",
    `- Active prompt files (\`memory.md\` and \`decisions.md\`) are each bounded to ${ACTIVE_FILE_MAX_LINES} lines and ${ACTIVE_FILE_MAX_BYTES.toLocaleString("en-US")} bytes.`,
    "- Only write to the enabled file paths listed above.",
  ];

  if (projectSnapshot && globalSnapshot) {
    guidanceLines.push(
      "- Default ambiguous memory or decision writes to the **Project** files above. Write to Global files only for genuinely cross-project engineering knowledge.",
    );
  } else if (projectSnapshot) {
    guidanceLines.push(
      "- Write durable project knowledge directly to the **Project** `memory.md` and `decisions.md` paths above. Global memory is disabled or muted for this project; do not write to global memory paths.",
    );
  } else if (globalSnapshot) {
    guidanceLines.push(
      "- Project memory is disabled for this project. Default ambiguous writes would target Project and must NOT silently spill over into Global; only write to the Global paths above when the user explicitly wants cross-project global memory.",
    );
  }

  guidanceLines.push(
    "- Keep `memory.md` concise; move bulky reference material into on-demand topic files (`memory/<topic>.md`) and reference them from `memory.md`.",
    "- Preserve decision rationale in `decisions.md`. When a decision changes, mark the older decision as `Superseded by ...` instead of silently deleting its rationale.",
  );

  lines.push(...guidanceLines);
  return lines.join("\n");
}

function buildSkillsPrompt(input: {
  activeSkills: readonly ResolvedActiveSkill[];
  projectSkillsEnabled: boolean;
  globalSkillsEnabled: boolean;
}): string {
  const { activeSkills, projectSkillsEnabled, globalSkillsEnabled } = input;
  if (activeSkills.length === 0 && !projectSkillsEnabled && !globalSkillsEnabled) {
    return "";
  }

  const lines: string[] = [
    "## Engineer Skills",
    "",
    "Reusable procedural skills are available for this session (precedence: `project` > `global` > `shared`). Read a skill's `SKILL.md` before applying it.",
  ];

  if (activeSkills.length > 0) {
    lines.push("");
    for (const skill of activeSkills) {
      const desc = skill.description ? `: ${skill.description}` : "";
      lines.push(
        `- **${skill.name}** (\`${skill.id}\`, scope: \`${skill.scope}\`)${desc} - \`${skill.skillMdPath}\``,
      );
    }
  } else {
    lines.push("", "_No active skills are currently installed in enabled scopes._");
  }

  const writableScopes: string[] = [];
  if (projectSkillsEnabled) writableScopes.push("`project` (default)");
  if (globalSkillsEnabled) writableScopes.push("`global`");
  writableScopes.push("`shared` (new shared skills start pending until enabled in UI)");

  lines.push(
    "",
    "### Managing Skills",
    `- Use \`engineers_skill_manage\` (\`list\`, \`read\`, \`create\`, \`patch\`, \`edit\`, \`delete\`, \`write_file\`, \`remove_file\`) to manage skills.`,
    `- Enabled write scopes: ${writableScopes.join(", ")}.`,
    "- Default ambiguous skill operations to `scope: \"project\"`. Never spill over into `global` or `shared` if project skills are disabled.",
  );

  return lines.join("\n");
}

async function resolveEffectiveProfileForFingerprint(
  paseo: PaseoApi | null | undefined,
  engineer: EngineerConfig,
): Promise<Record<string, unknown> | null> {
  if (!paseo || engineer.modelConfigMode !== "profile") {
    return null;
  }
  const profileId = engineer.agentProfileId.trim();
  if (!profileId) {
    return null;
  }
  try {
    const { config } = await paseo.config.get();
    const profile = config.agentProfiles?.find((item) => item.id === profileId);
    if (!profile) {
      return { id: profileId, missing: true };
    }
    const sortedOptions: Record<string, unknown> = {};
    const merged = {
      ...(profile.featureValues ?? {}),
      ...(profile.options ?? {}),
    };
    for (const key of Object.keys(merged).sort(compareCodeUnits)) {
      sortedOptions[key] = merged[key];
    }
    return {
      id: profile.id,
      provider: profile.provider ?? "",
      model: profile.model ?? "",
      modeId: profile.modeId ?? "",
      thinkingOptionId: profile.thinkingOptionId ?? "",
      systemPrompt: profile.systemPrompt ?? "",
      options: sortedOptions,
    };
  } catch {
    return { id: profileId, unavailable: true };
  }
}

function canonicalEngineerRolePayload(engineer: EngineerConfig): Record<string, unknown> {
  const sortedProviderOptions: Record<string, unknown> = {};
  for (const key of Object.keys(engineer.providerOptions).sort(compareCodeUnits)) {
    sortedProviderOptions[key] = engineer.providerOptions[key];
  }
  return {
    slug: engineer.slug,
    name: engineer.name,
    guilds: [...engineer.guilds],
    goal: engineer.goal,
    jobDescription: engineer.jobDescription,
    successCriteria: engineer.successCriteria ?? "",
    whenToCall: engineer.whenToCall,
    whatNotToDo: engineer.whatNotToDo,
    modelConfigMode: engineer.modelConfigMode,
    agentProfileId: engineer.agentProfileId,
    provider: engineer.provider,
    model: engineer.model,
    modeId: engineer.modeId,
    thinkingOptionId: engineer.thinkingOptionId,
    providerOptions: sortedProviderOptions,
    globalMemoryEnabled: isGlobalMemoryEnabled(engineer),
    globalSkillsEnabled: isGlobalSkillsEnabled(engineer),
  };
}

function canonicalScopeMemoryFingerprint(
  snapshot: ScopeMemorySnapshot | null,
): Record<string, unknown> | null {
  if (!snapshot) return null;
  return {
    scope: snapshot.scope,
    memoryRevision: snapshot.memory?.revision ?? null,
    decisionsRevision: snapshot.decisions?.revision ?? null,
    archiveExists: snapshot.archiveExists,
    topics: snapshot.topics.map((t) => [t.id, t.path]),
  };
}

export interface ResolveEngineerContextInput {
  paseo?: PaseoApi | null;
  engineer: EngineerConfig | null;
  assigned: WorkspaceEngineerEntry[];
  assignment: ProjectEngineerAssignment | null;
  /** Canonical project checkout path (only set when project is verified/bound). */
  projectPath: string | null;
  projectName: string | null;
  /** True only when `engineer` is verified assigned to this bound project. */
  isAssignedEngineer: boolean;
}

/**
 * Single canonical context resolver used by `agent.open.before`, `startOrMessageEngineer`,
 * `previewRoleContextRpc`, `engineers_get_context`, and `contextDriftRpc`.
 */
export async function resolveEngineerContext(
  input: ResolveEngineerContextInput,
): Promise<ResolvedEngineerContext> {
  const {
    paseo,
    engineer,
    assigned,
    assignment,
    projectPath,
    projectName,
    isAssignedEngineer,
  } = input;

  const verifiedAssigned = Boolean(isAssignedEngineer && engineer && assignment && projectPath);
  const projectInstructions = assignment?.instructions ?? "";

  const globalMemoryEnabled = Boolean(
    verifiedAssigned &&
      engineer &&
      assignment &&
      isGlobalMemoryEnabled(engineer) &&
      isGlobalMemoryIncluded(assignment),
  );
  const projectMemoryEnabled = Boolean(
    verifiedAssigned && assignment && isProjectMemoryEnabled(assignment) && projectPath,
  );
  const globalSkillsEnabled = Boolean(
    verifiedAssigned && engineer && isGlobalSkillsEnabled(engineer),
  );
  const projectSkillsEnabled = Boolean(
    verifiedAssigned && assignment && isProjectSkillsEnabled(assignment) && projectPath,
  );

  let globalSnapshot: ScopeMemorySnapshot | null = null;
  let projectSnapshot: ScopeMemorySnapshot | null = null;
  let activeSkills: ResolvedActiveSkill[] = [];

  if (verifiedAssigned && engineer && projectPath) {
    const tasks: Array<Promise<void>> = [];

    if (globalMemoryEnabled) {
      tasks.push(
        readScopeMemorySnapshot("global", getGlobalKnowledgeRoot(), {
          scope: "global",
          engineerSlug: engineer.slug,
        }).then((snap) => {
          globalSnapshot = snap;
        }),
      );
    }

    if (projectMemoryEnabled) {
      const canonicalProject = path.resolve(projectPath);
      tasks.push(
        readScopeMemorySnapshot("project", canonicalProject, {
          scope: "project",
          projectPath: canonicalProject,
          engineerSlug: engineer.slug,
        }).then((snap) => {
          projectSnapshot = snap;
        }),
      );
    }

    tasks.push(
      resolveActiveSkillsForEngineer({
        engineer,
        assignment,
        projectPath,
      }).then((skills) => {
        activeSkills = skills;
      }),
    );

    await Promise.all(tasks);
  }

  const rolePrompt = engineer ? buildEngineerRolePrompt(engineer, projectInstructions) : "";
  const knowledgePrompt = verifiedAssigned
    ? buildKnowledgePrompt({ globalSnapshot, projectSnapshot })
    : "";
  const skillsPrompt = verifiedAssigned
    ? buildSkillsPrompt({
        activeSkills,
        projectSkillsEnabled,
        globalSkillsEnabled,
      })
    : "";
  const rosterPrompt =
    assigned.length > 0 || engineer
      ? buildTeamRosterPrompt(assigned, engineer?.slug ?? null, projectName)
      : "";

  const appendPrompts = [rolePrompt, knowledgePrompt, skillsPrompt, rosterPrompt].filter(
    (section) => section.trim().length > 0,
  );

  const effectiveProfile = engineer
    ? await resolveEffectiveProfileForFingerprint(paseo, engineer)
    : null;

  // Deterministic roster payload excluding transient activeInstances and timestamps.
  const canonicalRoster = [...assigned]
    .sort((a, b) => compareCodeUnits(a.engineer.slug, b.engineer.slug))
    .map((entry) => ({
      slug: entry.engineer.slug,
      name: entry.engineer.name,
      guilds: [...entry.engineer.guilds],
      goal: entry.engineer.goal,
      whenToCall: entry.engineer.whenToCall,
    }));

  const fingerprintPayload = {
    version: 1,
    verifiedAssigned,
    projectName: projectName?.trim() || null,
    engineer: engineer ? canonicalEngineerRolePayload(engineer) : null,
    effectiveProfile,
    assignment: verifiedAssigned && assignment
      ? {
          instructions: assignment.instructions ?? "",
          projectMemoryEnabled: isProjectMemoryEnabled(assignment),
          muteGlobalMemory: !isGlobalMemoryIncluded(assignment),
          projectSkillsEnabled: isProjectSkillsEnabled(assignment),
        }
      : null,
    roster: canonicalRoster,
    memory: {
      global: canonicalScopeMemoryFingerprint(globalSnapshot),
      project: canonicalScopeMemoryFingerprint(projectSnapshot),
    },
    skills: {
      projectSkillsEnabled,
      globalSkillsEnabled,
      active: activeSkills.map((s) => ({
        id: s.id,
        scope: s.scope,
        rootRevision: s.rootRevision,
        enabled: s.enabled,
      })),
    },
  };

  const contextFingerprint = sha256Text(JSON.stringify(fingerprintPayload));

  const combinedRoleAndKnowledge = [rolePrompt, knowledgePrompt, skillsPrompt]
    .filter((section) => section.trim().length > 0)
    .join("\n\n");

  return {
    engineer,
    assigned: verifiedAssigned,
    assignment: verifiedAssigned ? assignment : null,
    projectPath: verifiedAssigned ? projectPath : null,
    projectName,
    rolePrompt,
    knowledgePrompt,
    skillsPrompt,
    rosterPrompt,
    appendPrompts,
    buildInlinePrompt(message?: string): string {
      return buildAdditiveInitialPrompt({
        rolePrompt: combinedRoleAndKnowledge,
        rosterPrompt,
        message,
      });
    },
    activeSkills,
    globalMemoryEnabled,
    projectMemoryEnabled,
    globalSkillsEnabled,
    projectSkillsEnabled,
    contextFingerprint,
  };
}

// ============================================================================
// Persisted agent context fingerprints & drift detection
// ============================================================================

interface StoredAgentFingerprintRecord {
  engineerSlug: string;
  fingerprint: string;
  updatedAt: number;
}

interface AgentFingerprintsFile {
  version: 1;
  agents: Record<string, StoredAgentFingerprintRecord>;
}

function getAgentFingerprintsPath(): string {
  return path.join(getPluginDataDir(), "agent-fingerprints.json");
}

async function readAgentFingerprintsFile(): Promise<AgentFingerprintsFile> {
  const filePath = getAgentFingerprintsPath();
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<AgentFingerprintsFile>;
    const agents: Record<string, StoredAgentFingerprintRecord> = {};
    if (parsed && typeof parsed.agents === "object" && parsed.agents !== null) {
      for (const [agentId, rec] of Object.entries(parsed.agents)) {
        if (
          rec &&
          typeof rec.engineerSlug === "string" &&
          typeof rec.fingerprint === "string" &&
          typeof rec.updatedAt === "number"
        ) {
          agents[agentId] = rec;
        }
      }
    }
    return { version: 1, agents };
  } catch (error) {
    if (isEnoent(error)) {
      return { version: 1, agents: {} };
    }
    console.error(`[paseo-engineers] Failed to read "${filePath}":`, error);
    return { version: 1, agents: {} };
  }
}

export async function recordAgentContextFingerprint(
  agentId: string,
  engineerSlug: string,
  fingerprint: string,
): Promise<void> {
  if (!agentId || !engineerSlug || !fingerprint) return;
  await withTargetLock(FINGERPRINT_LOCK_KEY, async () => {
    const data = await readAgentFingerprintsFile();
    data.agents[agentId] = {
      engineerSlug,
      fingerprint,
      updatedAt: Date.now(),
    };

    const entries = Object.entries(data.agents);
    if (entries.length > MAX_TRACKED_AGENT_FINGERPRINTS) {
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      const excess = entries.length - MAX_TRACKED_AGENT_FINGERPRINTS;
      for (let i = 0; i < excess; i += 1) {
        delete data.agents[entries[i]![0]];
      }
    }

    await writeOperationalFileAtomic(
      getAgentFingerprintsPath(),
      `${JSON.stringify(data, null, 2)}\n`,
    );
  });
}

export async function removeAgentContextFingerprint(agentId: string): Promise<void> {
  if (!agentId) return;
  await withTargetLock(FINGERPRINT_LOCK_KEY, async () => {
    const data = await readAgentFingerprintsFile();
    if (!(agentId in data.agents)) return;
    delete data.agents[agentId];
    await writeOperationalFileAtomic(
      getAgentFingerprintsPath(),
      `${JSON.stringify(data, null, 2)}\n`,
    );
  });
}

export async function getRecordedAgentContextFingerprint(
  agentId: string,
): Promise<StoredAgentFingerprintRecord | null> {
  return withTargetLock(FINGERPRINT_LOCK_KEY, async () => {
    const data = await readAgentFingerprintsFile();
    return data.agents[agentId] ?? null;
  });
}

function extractEngineerMetaForDrift(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): { engineerSlug: string; contextFingerprint?: string } | null {
  const rawMeta = agent.metadata?.[ENGINEER_METADATA_KEY];
  const parsedMeta =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? EngineerAgentMetadataSchema.safeParse(rawMeta)
      : null;

  const slug =
    (parsedMeta?.success ? slugify(parsedMeta.data.engineerSlug) : "") ||
    (agent.labels?.[ENGINEER_LABEL_KEY] ? slugify(agent.labels[ENGINEER_LABEL_KEY]) : "");

  if (!slug) return null;

  return {
    engineerSlug: slug,
    ...(parsedMeta?.success && parsedMeta.data.contextFingerprint
      ? { contextFingerprint: parsedMeta.data.contextFingerprint }
      : {}),
  };
}

export async function checkAgentContextDrift(
  paseo: PaseoApi,
  input: { workspaceId: string; agentId: string },
): Promise<{ engineerSlug: string | null; stale: boolean }> {
  const refreshed = await paseo.agents.ref(input.agentId).refresh().catch(() => null);
  const agent = refreshed?.agent ?? null;
  if (
    !agent ||
    agent.archivedAt ||
    agent.background ||
    isDreamAgent(agent) ||
    !agent.workspaceId ||
    agent.workspaceId !== input.workspaceId
  ) {
    return { engineerSlug: null, stale: false };
  }

  const meta = extractEngineerMetaForDrift({
    labels: agent.labels,
    metadata: agent.metadata,
  });
  if (!meta) {
    return { engineerSlug: null, stale: false };
  }

  const recorded = await getRecordedAgentContextFingerprint(input.agentId);
  const baselineFingerprint = recorded?.fingerprint ?? meta.contextFingerprint ?? null;
  if (!baselineFingerprint) {
    return { engineerSlug: meta.engineerSlug, stale: false };
  }

  let bound: Awaited<ReturnType<typeof resolveBoundWorkspace>> | null = null;
  try {
    bound = await resolveBoundWorkspace(paseo, input.workspaceId);
  } catch {
    bound = null;
  }

  const [allEngineers, teamRead] = await Promise.all([
    listEngineers(),
    bound ? readProjectTeam(bound.projectPath, bound.projectRootPath) : Promise.resolve(null),
  ]);

  const assignedMap = teamRead && !teamRead.parseError ? teamRead.config.engineers : {};
  const assigned: WorkspaceEngineerEntry[] = [];
  for (const eng of allEngineers) {
    const asgn = assignedMap[eng.slug];
    if (!asgn) continue;
    assigned.push({
      engineer: eng,
      projectInstructions: asgn.instructions ?? "",
      isDefault: asgn.default === true,
      activeInstances: [],
    });
  }

  const assignment = assignedMap[meta.engineerSlug] ?? null;
  const engineer =
    allEngineers.find((e) => e.slug === meta.engineerSlug) ??
    (await getEngineer(meta.engineerSlug).catch(() => null));

  const live = await resolveEngineerContext({
    paseo,
    engineer,
    assigned,
    assignment,
    projectPath: bound?.projectPath ?? null,
    projectName: bound?.projectName ?? null,
    isAssignedEngineer: Boolean(bound && engineer && assignment),
  });

  return {
    engineerSlug: meta.engineerSlug,
    stale: baselineFingerprint !== live.contextFingerprint,
  };
}
