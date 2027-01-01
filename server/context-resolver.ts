import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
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
  createCachedJsonStore,
  extractAgentEngineerMetadata,
  getGlobalKnowledgeRoot,
  getKnowledgeBaseSegments,
  getKnowledgeFilePath,
  getPluginDataDir,
  isDreamAgent,
  isEnoent,
  listTopicIdsInScope,
  mergeProfileOptions,
  readVerifiedLeafTextFile,
  resolveAgentProfile,
  sha256Text,
  truncateActiveFileForPrompt,
  type TruncatedActiveFile,
} from "./knowledge";
import { resolveBoundWorkspace } from "./project-binding";
import {
  buildAdditiveInitialPrompt,
  buildEngineerRolePrompt,
  buildTeamRosterPrompt,
} from "./prompts";
import { resolveActiveSkillsForEngineer, type ResolvedActiveSkill } from "./skills";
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
  const memoryPath = getKnowledgeFilePath(rootDir, target, { kind: "memory" });
  const decisionsPath = getKnowledgeFilePath(rootDir, target, { kind: "decisions" });
  const archivePath = getKnowledgeFilePath(rootDir, target, { kind: "archive" });
  const baseSegments = getKnowledgeBaseSegments(target, "memory");
  const topicsDirPath = path.join(rootDir, ...baseSegments, "memory");

  let baseWalk: Awaited<ReturnType<typeof assertSafeWalk>> | null = null;
  try {
    baseWalk = await assertSafeWalk(rootDir, baseSegments, "read", "dir");
  } catch (error) {
    console.error(`[paseo-engineers] Failed to inspect ${scope} memory dir:`, error);
  }

  let memoryRaw: string | null = null;
  let decisionsRaw: string | null = null;
  let archiveExists = false;
  let topicIds: string[] = [];

  if (baseWalk?.exists) {
    const dir = baseWalk.fullPath;
    [memoryRaw, decisionsRaw, archiveExists, topicIds] = await Promise.all([
      readVerifiedLeafTextFile(dir, "memory.md", MAX_MEMORY_FILE_BYTES).catch((error) => {
        console.error(`[paseo-engineers] Failed to read ${scope} memory.md:`, error);
        return null;
      }),
      readVerifiedLeafTextFile(dir, "decisions.md", MAX_MEMORY_FILE_BYTES).catch((error) => {
        console.error(`[paseo-engineers] Failed to read ${scope} decisions.md:`, error);
        return null;
      }),
      fs
        .lstat(path.join(dir, "decisions-archive.md"))
        .then((st) => {
          if (st.isSymbolicLink() || !st.isFile()) {
            throw new Error(`Refusing to access non-regular archive file.`);
          }
          return true;
        })
        .catch((error) => {
          if (!isEnoent(error)) {
            console.error(`[paseo-engineers] Failed to inspect ${scope} decisions-archive.md:`, error);
          }
          return false;
        }),
      listTopicIdsInScope(rootDir, target).catch((error) => {
        console.error(`[paseo-engineers] Failed to list ${scope} topic files:`, error);
        return [] as string[];
      }),
    ]);
  }

  const wrap = (raw: string | null) =>
    raw !== null ? { ...truncateActiveFileForPrompt(raw), revision: sha256Text(raw) } : null;

  return {
    scope,
    memoryPath,
    decisionsPath,
    archivePath,
    topicsDirPath,
    memory: wrap(memoryRaw),
    decisions: wrap(decisionsRaw),
    archiveExists,
    topics: topicIds.map((id) => ({
      id,
      path: getKnowledgeFilePath(rootDir, target, { kind: "topic", id }),
    })),
  };
}

function renderScopeMemorySection(snapshot: ScopeMemorySnapshot): string {
  const label = snapshot.scope === "global" ? "Global" : "Project";
  const lines: string[] = [
    `### ${label} Memory & Decisions`,
    `- Memory file: \`${snapshot.memoryPath}\``,
    `- Decisions file: \`${snapshot.decisionsPath}\``,
    `- Topic files directory: \`${snapshot.topicsDirPath}/<topic>.md\``,
    `- Decisions archive: \`${snapshot.archivePath}\`${snapshot.archiveExists ? " (present; read on demand)" : " (on demand)"}`,
  ];

  if (snapshot.topics.length > 0) {
    lines.push(
      `- Existing topic files (read on demand): ${snapshot.topics.map((t) => `\`${t.path}\``).join(", ")}`,
    );
  }

  const appendActiveFile = (
    name: string,
    filePath: string,
    file: (TruncatedActiveFile & { revision: string }) | null,
  ) => {
    if (!file || file.text.trim().length === 0) return;
    lines.push("", `#### ${label} ${name}`);
    if (file.truncated) {
      lines.push(
        `_(Showing first ${file.includedLines} of ${file.totalLines} lines, ${file.includedBytes} of ${file.totalBytes} bytes; read \`${filePath}\` for full content.)_`,
      );
    }
    lines.push("", file.text.trimEnd());
  };

  appendActiveFile("memory.md", snapshot.memoryPath, snapshot.memory);
  appendActiveFile("decisions.md", snapshot.decisionsPath, snapshot.decisions);
  return lines.join("\n");
}

function buildKnowledgePrompt(input: {
  globalSnapshot: ScopeMemorySnapshot | null;
  projectSnapshot: ScopeMemorySnapshot | null;
}): string {
  const { globalSnapshot, projectSnapshot } = input;
  if (!globalSnapshot && !projectSnapshot) return "";

  const lines: string[] = ["## Engineer Memory & Decisions"];
  if (globalSnapshot && projectSnapshot) {
    lines.push(
      "",
      "**Precedence:** Project memory and decisions override Global memory and decisions whenever they conflict.",
    );
  }
  if (globalSnapshot) lines.push("", renderScopeMemorySection(globalSnapshot));
  if (projectSnapshot) lines.push("", renderScopeMemorySection(projectSnapshot));

  const scopeRule =
    projectSnapshot && globalSnapshot
      ? "- Default ambiguous memory or decision writes to the **Project** files above. Write to Global files only for genuinely cross-project engineering knowledge."
      : projectSnapshot
        ? "- Write durable project knowledge directly to the **Project** `memory.md` and `decisions.md` paths above. Global memory is disabled or muted for this project; do not write to global memory paths."
        : "- Project memory is disabled for this project. Default ambiguous writes would target Project and must NOT silently spill over into Global; only write to the Global paths above when the user explicitly wants cross-project global memory.";

  lines.push(
    "",
    "### Maintaining Memory & Decisions",
    `- Active prompt files (\`memory.md\` and \`decisions.md\`) are each bounded to ${ACTIVE_FILE_MAX_LINES} lines and ${ACTIVE_FILE_MAX_BYTES.toLocaleString("en-US")} bytes.`,
    "- Only write to the enabled file paths listed above.",
    scopeRule,
    "- Keep `memory.md` concise; move bulky reference material into on-demand topic files (`memory/<topic>.md`) and reference them from `memory.md`.",
    "- Preserve decision rationale in `decisions.md`. When a decision changes, mark the older decision as `Superseded by ...` instead of silently deleting its rationale.",
  );
  return lines.join("\n");
}

function buildSkillsPrompt(input: {
  activeSkills: readonly ResolvedActiveSkill[];
  projectSkillsEnabled: boolean;
  globalSkillsEnabled: boolean;
}): string {
  const { activeSkills, projectSkillsEnabled, globalSkillsEnabled } = input;
  if (activeSkills.length === 0 && !projectSkillsEnabled && !globalSkillsEnabled) return "";

  const lines: string[] = [
    "## Engineer Skills",
    "",
    "Reusable procedural skills are available for this session (precedence: `project` > `global`). Read a skill's `SKILL.md` before applying it.",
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

  lines.push(
    "",
    "### Managing Skills",
    "- Use `engineers_skill_manage` (`list`, `read`, `create`, `patch`, `edit`, `delete`, `write_file`, `remove_file`) to manage skills.",
    `- Enabled write scopes: ${writableScopes.join(", ")}.`,
    '- Default ambiguous skill operations to `scope: "project"`. Never spill over into `global` if project skills are disabled.',
  );

  return lines.join("\n");
}

function sortRecordKeys(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort(compareCodeUnits)) {
    out[key] = record[key];
  }
  return out;
}

async function resolveEffectiveProfileForFingerprint(
  paseo: PaseoApi | null | undefined,
  engineer: EngineerConfig,
): Promise<Record<string, unknown> | null> {
  if (!paseo || engineer.modelConfigMode !== "profile") return null;
  const profileId = engineer.agentProfileId.trim();
  if (!profileId) return null;
  try {
    const profile = await resolveAgentProfile(paseo, profileId);
    if (!profile) return { id: profileId, missing: true };
    return {
      id: profile.id,
      provider: profile.provider ?? "",
      model: profile.model ?? "",
      modeId: profile.modeId ?? "",
      thinkingOptionId: profile.thinkingOptionId ?? "",
      systemPrompt: profile.systemPrompt ?? "",
      options: sortRecordKeys(mergeProfileOptions(profile)),
    };
  } catch {
    return { id: profileId, unavailable: true };
  }
}

function canonicalEngineerRolePayload(engineer: EngineerConfig): Record<string, unknown> {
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
    providerOptions: sortRecordKeys(engineer.providerOptions),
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
  const { paseo, engineer, assigned, assignment, projectPath, projectName, isAssignedEngineer } =
    input;

  const verifiedAssigned = Boolean(isAssignedEngineer && engineer && assignment && projectPath);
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

  const canonicalProject = projectPath ? path.resolve(projectPath) : null;
  const [globalSnapshot, projectSnapshot, activeSkills, effectiveProfile] = await Promise.all([
    verifiedAssigned && engineer && globalMemoryEnabled
      ? readScopeMemorySnapshot("global", getGlobalKnowledgeRoot(), {
          scope: "global",
          engineerSlug: engineer.slug,
        })
      : Promise.resolve(null),
    verifiedAssigned && engineer && projectMemoryEnabled && canonicalProject
      ? readScopeMemorySnapshot("project", canonicalProject, {
          scope: "project",
          projectPath: canonicalProject,
          engineerSlug: engineer.slug,
        })
      : Promise.resolve(null),
    verifiedAssigned && engineer && projectPath
      ? resolveActiveSkillsForEngineer({ engineer, assignment, projectPath })
      : Promise.resolve([] as ResolvedActiveSkill[]),
    engineer ? resolveEffectiveProfileForFingerprint(paseo, engineer) : Promise.resolve(null),
  ]);

  const rolePrompt = engineer ? buildEngineerRolePrompt(engineer) : "";
  const knowledgePrompt = verifiedAssigned
    ? buildKnowledgePrompt({ globalSnapshot, projectSnapshot })
    : "";
  const skillsPrompt = verifiedAssigned
    ? buildSkillsPrompt({ activeSkills, projectSkillsEnabled, globalSkillsEnabled })
    : "";
  const rosterPrompt =
    assigned.length > 0 || engineer
      ? buildTeamRosterPrompt(assigned, engineer?.slug ?? null, projectName)
      : "";

  const appendPrompts = [rolePrompt, knowledgePrompt, skillsPrompt, rosterPrompt].filter(
    (section) => section.trim().length > 0,
  );

  const canonicalRoster = [...assigned]
    .sort((a, b) => compareCodeUnits(a.engineer.slug, b.engineer.slug))
    .map((entry) => ({
      slug: entry.engineer.slug,
      name: entry.engineer.name,
      guilds: [...entry.engineer.guilds],
      goal: entry.engineer.goal,
      whenToCall: entry.engineer.whenToCall,
    }));

  const contextFingerprint = sha256Text(
    JSON.stringify({
      version: 1,
      verifiedAssigned,
      projectName: projectName?.trim() || null,
      engineer: engineer ? canonicalEngineerRolePayload(engineer) : null,
      effectiveProfile,
      assignment:
        verifiedAssigned && assignment
          ? {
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
        })),
      },
    }),
  );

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

const agentFingerprintsStore = createCachedJsonStore<AgentFingerprintsFile>(
  () => path.join(getPluginDataDir(), "agent-fingerprints.json"),
  () => ({ version: 1, agents: {} }),
  (raw) => {
    const parsed = raw as Partial<AgentFingerprintsFile>;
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
  },
);

export async function recordAgentContextFingerprint(
  agentId: string,
  engineerSlug: string,
  fingerprint: string,
): Promise<void> {
  if (!agentId || !engineerSlug || !fingerprint) return;
  await withTargetLock(FINGERPRINT_LOCK_KEY, async () => {
    const data = await agentFingerprintsStore.read();
    const existing = data.agents[agentId];
    if (existing?.fingerprint === fingerprint && existing.engineerSlug === engineerSlug) {
      return;
    }
    data.agents[agentId] = { engineerSlug, fingerprint, updatedAt: Date.now() };

    const entries = Object.entries(data.agents);
    if (entries.length > MAX_TRACKED_AGENT_FINGERPRINTS) {
      entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (let i = 0; i < entries.length - MAX_TRACKED_AGENT_FINGERPRINTS; i += 1) {
        delete data.agents[entries[i]![0]];
      }
    }

    await agentFingerprintsStore.write(data);
  });
}

export async function removeAgentContextFingerprint(agentId: string): Promise<void> {
  if (!agentId) return;
  await withTargetLock(FINGERPRINT_LOCK_KEY, async () => {
    const data = await agentFingerprintsStore.read();
    if (!(agentId in data.agents)) return;
    delete data.agents[agentId];
    await agentFingerprintsStore.write(data);
  });
}

export async function getRecordedAgentContextFingerprint(
  agentId: string,
): Promise<StoredAgentFingerprintRecord | null> {
  return withTargetLock(FINGERPRINT_LOCK_KEY, async () => {
    const data = await agentFingerprintsStore.read();
    return data.agents[agentId] ?? null;
  });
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

  const meta = extractAgentEngineerMetadata({ labels: agent.labels, metadata: agent.metadata });
  if (!meta) return { engineerSlug: null, stale: false };

  const recorded = await getRecordedAgentContextFingerprint(input.agentId);
  const baselineFingerprint = recorded?.fingerprint ?? meta.contextFingerprint ?? null;
  if (!baselineFingerprint) {
    return { engineerSlug: meta.engineerSlug, stale: false };
  }

  const [bound, allEngineers] = await Promise.all([
    resolveBoundWorkspace(paseo, input.workspaceId).catch(() => null),
    listEngineers(),
  ]);
  const teamRead = bound ? await readProjectTeam(bound.projectPath, bound.projectRootPath) : null;

  const assignedMap = teamRead && !teamRead.parseError ? teamRead.config.engineers : {};
  const assigned: WorkspaceEngineerEntry[] = [];
  for (const eng of allEngineers) {
    if (!Object.hasOwn(assignedMap, eng.slug)) continue;
    const asgn = assignedMap[eng.slug];
    if (!asgn) continue;
    assigned.push({ engineer: eng, isDefault: asgn.default === true, activeInstances: [] });
  }

  const assignment = Object.hasOwn(assignedMap, meta.engineerSlug)
    ? assignedMap[meta.engineerSlug]
    : null;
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
