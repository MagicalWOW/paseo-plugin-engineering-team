import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DreamConfigSchema,
  formatProviderModelSpec,
  isGlobalMemoryIncluded,
  type DreamConfig,
  type DreamState,
  type EngineerConfig,
  type KnowledgeTarget,
} from "../shared/types";
import {
  assertRevisionMatches,
  commitKnowledgeBatchLocked,
  ensureJournalRecovered,
  withTargetLock,
  type PostTurnMemoryTexts,
  type StoredJournalChange,
} from "./journal";
import {
  DREAM_METADATA_KEY,
  MAX_MEMORY_FILE_BYTES,
  createCachedJsonStore,
  getPluginDataDir,
  isEnoent,
  knowledgeError,
  measureActiveFile,
  mergeProfileOptions,
  readMemoryCoreFiles,
  resolveAgentProfile,
  resolveAssignedAgentById,
  resolveKnowledgeTarget,
  sha256Text,
  validateTopicId,
  writeOperationalFileAtomic,
  type ResolvedKnowledgeTarget,
} from "./knowledge";
import { emitTeamChange } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentConfig = Parameters<PaseoApi["agents"]["create"]>[0]["config"];

const DREAM_SETTINGS_LOCK_KEY = "__dream_settings__";
const DREAM_STATE_LOCK_KEY = "__dream_state__";
const DREAM_COOLDOWN_MS = 10 * 60 * 1000;
const DREAM_RUN_TIMEOUT_MS = 180_000;
const DEFAULT_DREAM_CONFIG: DreamConfig = { mode: "inherit" };

const VALID_DREAM_STATUSES = new Set<DreamState["status"]>([
  "idle",
  "queued",
  "running",
  "completed",
  "failed",
  "canceled",
]);

const DreamOutputSchema = z
  .object({
    memory: z.string(),
    decisions: z.string(),
    topics: z.array(z.object({ id: z.string().min(1), text: z.string() }).strict()),
    archiveAppend: z.string(),
  })
  .strict();

interface StoredDreamTargetState {
  generation: number;
  status: DreamState["status"];
  jobId: string | null;
  error: string | null;
  helperAgentId: string | null;
  sourceProjectPath: string | null;
  lastInputDigest: string | null;
  lastOutputDigest: string | null;
  lastDreamAt: number | null;
}

interface DreamStateFile {
  version: 1;
  targets: Record<string, StoredDreamTargetState>;
}

const activeHelperHandles = new Map<string, { agentId: string; archive: () => Promise<void> }>();
const pendingAbandonedHelperIds = new Set<string>();
const dreamRecoveryByDataDir = new Map<string, Promise<void>>();

// ============================================================================
// Dream settings persistence (operational settings.json, NO defineSettings)
// ============================================================================

function getDreamSettingsPath(): string {
  return path.join(getPluginDataDir(), "settings.json");
}

export async function getDreamSettings(): Promise<{
  config: DreamConfig;
  revision: string | null;
}> {
  try {
    const raw = await fs.readFile(getDreamSettingsPath(), "utf8");
    return { config: DreamConfigSchema.parse(JSON.parse(raw)), revision: sha256Text(raw) };
  } catch (error) {
    if (isEnoent(error)) return { config: { ...DEFAULT_DREAM_CONFIG }, revision: null };
    throw knowledgeError(
      "UNAVAILABLE",
      `Failed to read dream settings: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizeDreamConfig(config: DreamConfig): DreamConfig {
  if (config.mode === "inherit") return { mode: "inherit" };
  if (config.mode === "profile") {
    const profileId = config.profileId.trim();
    if (!profileId) throw knowledgeError("INVALID", "Dream profileId must be a non-empty string.");
    return { mode: "profile", profileId };
  }
  const provider = config.provider.trim();
  if (!provider) throw knowledgeError("INVALID", "Dream custom provider must be a non-empty string.");
  return { mode: "custom", provider, model: config.model.trim() };
}

export async function saveDreamSettings(input: {
  config: DreamConfig;
  expectedRevision: string | null;
}): Promise<{ config: DreamConfig; revision: string | null }> {
  const normalized = normalizeDreamConfig(DreamConfigSchema.parse(input.config));
  const filePath = getDreamSettingsPath();

  return withTargetLock(DREAM_SETTINGS_LOCK_KEY, async () => {
    let currentRevision: string | null = null;
    try {
      currentRevision = sha256Text(await fs.readFile(filePath, "utf8"));
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }

    assertRevisionMatches(input.expectedRevision, currentRevision, "dream settings");
    const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
    await writeOperationalFileAtomic(filePath, serialized);
    emitTeamChange("settings");
    return { config: normalized, revision: sha256Text(serialized) };
  });
}

// ============================================================================
// Operational dream state persistence (dream-state.json)
// ============================================================================

function emptyStoredDreamState(): StoredDreamTargetState {
  return {
    generation: 0,
    status: "idle",
    jobId: null,
    error: null,
    helperAgentId: null,
    sourceProjectPath: null,
    lastInputDigest: null,
    lastOutputDigest: null,
    lastDreamAt: null,
  };
}

function toWireDreamState(stored: StoredDreamTargetState | null | undefined): DreamState {
  return stored
    ? { status: stored.status, jobId: stored.jobId, error: stored.error }
    : { status: "idle", jobId: null, error: null };
}

function isActiveDreamStatus(status: DreamState["status"]): boolean {
  return status === "queued" || status === "running";
}

const dreamStateStore = createCachedJsonStore<DreamStateFile>(
  () => path.join(getPluginDataDir(), "dream-state.json"),
  () => ({ version: 1, targets: {} }),
  (raw) => {
    const parsed = raw as Partial<DreamStateFile>;
    const targets: Record<string, StoredDreamTargetState> = {};
    if (parsed && typeof parsed.targets === "object" && parsed.targets !== null) {
      for (const [key, val] of Object.entries(parsed.targets)) {
        if (!val || typeof val !== "object") continue;
        targets[key] = {
          generation: typeof val.generation === "number" ? val.generation : 0,
          status: VALID_DREAM_STATUSES.has(val.status) ? val.status : "idle",
          jobId: typeof val.jobId === "string" ? val.jobId : null,
          error: typeof val.error === "string" ? val.error : null,
          helperAgentId: typeof val.helperAgentId === "string" ? val.helperAgentId : null,
          sourceProjectPath: typeof val.sourceProjectPath === "string" ? val.sourceProjectPath : null,
          lastInputDigest: typeof val.lastInputDigest === "string" ? val.lastInputDigest : null,
          lastOutputDigest: typeof val.lastOutputDigest === "string" ? val.lastOutputDigest : null,
          lastDreamAt: typeof val.lastDreamAt === "number" ? val.lastDreamAt : null,
        };
      }
    }
    return { version: 1, targets };
  },
);

export async function getDreamStateForTarget(
  _target: KnowledgeTarget,
  targetKey: string,
): Promise<DreamState> {
  await ensureDreamRecovered();
  const data = await dreamStateStore.read();
  return toWireDreamState(data.targets[targetKey]);
}

async function cancelMatchingDreams(
  predicate: (targetKey: string, state: StoredDreamTargetState) => boolean,
): Promise<void> {
  const helpersToArchive: Array<() => Promise<void>> = [];
  let emitted = false;

  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await dreamStateStore.read();
    let changed = false;
    for (const [targetKey, existing] of Object.entries(data.targets)) {
      if (!predicate(targetKey, existing)) continue;
      const wasActive = isActiveDreamStatus(existing.status);
      existing.generation += 1;
      existing.lastInputDigest = null;
      existing.sourceProjectPath = null;
      if (wasActive) {
        existing.status = "canceled";
        existing.error = null;
        existing.helperAgentId = null;
        emitted = true;
      }
      const handle = activeHelperHandles.get(targetKey);
      if (handle) {
        helpersToArchive.push(handle.archive);
        activeHelperHandles.delete(targetKey);
      }
      changed = true;
    }
    if (changed) await dreamStateStore.write(data);
  });

  if (helpersToArchive.length > 0) {
    await Promise.all(helpersToArchive.map((archive) => archive()));
  }
  if (emitted) emitTeamChange("dream");
}

export async function cancelDreamsForTarget(targetKey: string): Promise<void> {
  await ensureDreamRecovered();
  await cancelMatchingDreams((key) => key === targetKey);
}

export async function cancelDreamsForEngineer(slug: string): Promise<void> {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return;
  await ensureDreamRecovered();
  const globalKey = `global:${normalized}`;
  const projectSuffix = `:${normalized}`;
  await cancelMatchingDreams(
    (key) => key === globalKey || (key.startsWith("project:") && key.endsWith(projectSuffix)),
  );
}

export async function cancelGlobalDreamsForMutedProject(
  projectPath: string,
  slug: string,
): Promise<void> {
  const normalizedSlug = slug.trim().toLowerCase();
  if (!normalizedSlug) return;
  const canonicalProject = path.resolve(projectPath);
  await ensureDreamRecovered();
  const globalKey = `global:${normalizedSlug}`;
  await cancelMatchingDreams(
    (key, state) =>
      key === globalKey &&
      isActiveDreamStatus(state.status) &&
      state.sourceProjectPath !== null &&
      path.resolve(state.sourceProjectPath) === canonicalProject,
  );
}

export async function cancelAllActiveDreams(): Promise<void> {
  await cancelMatchingDreams((_key, state) => isActiveDreamStatus(state.status));
}

async function runRecoverAbandonedDreamJobs(paseo?: PaseoApi | null): Promise<void> {
  dreamStateStore.invalidate();
  const abandonedAgentIds: string[] = [];
  const abandonedJobIds = new Set<string>();
  let changed = false;

  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await dreamStateStore.read();
    for (const [targetKey, state] of Object.entries(data.targets)) {
      if (isActiveDreamStatus(state.status)) {
        state.generation += 1;
        state.status = "canceled";
        state.error = "Interrupted by plugin reload or daemon restart.";
        state.lastInputDigest = null;
        state.sourceProjectPath = null;
        if (state.jobId) abandonedJobIds.add(state.jobId);
        if (state.helperAgentId) {
          abandonedAgentIds.push(state.helperAgentId);
          state.helperAgentId = null;
        }
        activeHelperHandles.delete(targetKey);
        changed = true;
      } else if (state.helperAgentId) {
        abandonedAgentIds.push(state.helperAgentId);
        state.helperAgentId = null;
        changed = true;
      }
    }
    if (changed) await dreamStateStore.write(data);
  });

  const scratchRoot = path.join(getPluginDataDir(), "dream-scratch");
  await Promise.all(
    Array.from(abandonedJobIds, (jobId) =>
      fs.rm(path.join(scratchRoot, jobId), { recursive: true, force: true }).catch(() => {}),
    ),
  );
  try {
    const [activeEntries, latestState] = await Promise.all([
      fs.readdir(scratchRoot),
      dreamStateStore.read(),
    ]);
    const activeJobIds = new Set<string>();
    for (const st of Object.values(latestState.targets)) {
      if (isActiveDreamStatus(st.status) && st.jobId) activeJobIds.add(st.jobId);
    }
    await Promise.all(
      activeEntries
        .filter((name) => !activeJobIds.has(name))
        .map((name) => fs.rm(path.join(scratchRoot, name), { recursive: true, force: true }).catch(() => {})),
    );
  } catch {
    // Scratch root may not exist yet.
  }

  if (paseo) {
    await Promise.all(
      abandonedAgentIds.map((agentId) => paseo.agents.ref(agentId).archive().catch(() => {})),
    );
  } else {
    for (const agentId of abandonedAgentIds) pendingAbandonedHelperIds.add(agentId);
  }
  if (changed) emitTeamChange("dream");
}

export async function recoverAbandonedDreamJobs(paseo?: PaseoApi | null): Promise<void> {
  const dataDir = getPluginDataDir();
  const promise = runRecoverAbandonedDreamJobs(paseo);
  dreamRecoveryByDataDir.set(dataDir, promise);
  await promise;
}

export async function ensureDreamRecovered(): Promise<void> {
  const dataDir = getPluginDataDir();
  let promise = dreamRecoveryByDataDir.get(dataDir);
  if (!promise) {
    promise = runRecoverAbandonedDreamJobs(null);
    dreamRecoveryByDataDir.set(dataDir, promise);
  }
  await promise;
}

export async function flushAbandonedDreamHelpers(paseo: PaseoApi): Promise<void> {
  if (pendingAbandonedHelperIds.size === 0) return;
  const ids = Array.from(pendingAbandonedHelperIds);
  pendingAbandonedHelperIds.clear();
  await Promise.all(ids.map((agentId) => paseo.agents.ref(agentId).archive().catch(() => {})));
}

// ============================================================================
// Model resolution for dream helper agent
// ============================================================================

async function resolveProfileToAgentConfig(
  paseo: PaseoApi,
  profileId: string,
  contextLabel: string,
): Promise<PaseoAgentConfig> {
  const profile = await resolveAgentProfile(paseo, profileId);
  if (!profile) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Agent profile "${profileId}" (${contextLabel}) was not found in Paseo config.`,
    );
  }
  const provider = profile.provider.trim();
  if (!provider) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Agent profile "${profile.name || profileId}" (${contextLabel}) has no provider configured.`,
    );
  }
  const mergedOptions = mergeProfileOptions(profile);
  return {
    provider: formatProviderModelSpec(provider, profile.model),
    ...(profile.modeId ? { modeId: profile.modeId } : {}),
    ...(profile.thinkingOptionId ? { thinkingOptionId: profile.thinkingOptionId } : {}),
    ...(Object.keys(mergedOptions).length > 0 ? { options: mergedOptions } : {}),
  };
}

export async function resolveDreamAgentConfig(
  paseo: PaseoApi,
  engineer: EngineerConfig | null,
  dreamSettings: DreamConfig,
): Promise<PaseoAgentConfig> {
  if (dreamSettings.mode === "profile") {
    return resolveProfileToAgentConfig(paseo, dreamSettings.profileId, "dream settings");
  }
  if (dreamSettings.mode === "custom") {
    const provider = dreamSettings.provider.trim();
    if (!provider) throw knowledgeError("UNAVAILABLE", "Dream settings custom provider is empty.");
    return { provider: formatProviderModelSpec(provider, dreamSettings.model) };
  }

  if (engineer) {
    if (engineer.modelConfigMode === "profile" && engineer.agentProfileId.trim()) {
      return resolveProfileToAgentConfig(
        paseo,
        engineer.agentProfileId.trim(),
        `engineer @${engineer.slug}`,
      );
    }
    if (engineer.provider.trim()) {
      return {
        provider: formatProviderModelSpec(engineer.provider, engineer.model),
        ...(engineer.modeId.trim() ? { modeId: engineer.modeId.trim() } : {}),
        ...(engineer.thinkingOptionId.trim()
          ? { thinkingOptionId: engineer.thinkingOptionId.trim() }
          : {}),
        ...(Object.keys(engineer.providerOptions).length > 0
          ? { options: { ...engineer.providerOptions } }
          : {}),
      };
    }
  }

  const snapshot = await paseo.providers.snapshot();
  const readyEntry = snapshot.entries.find(
    (entry) => entry.enabled === true && entry.status === "ready",
  );
  if (!readyEntry) {
    throw knowledgeError(
      "UNAVAILABLE",
      "No enabled ready provider is available to run Engineer dreaming.",
    );
  }
  const defaultModel = readyEntry.models?.find(
    (m) => m.isDefault === true && m.isSelectable !== false,
  );
  return {
    provider: defaultModel
      ? formatProviderModelSpec(readyEntry.provider, defaultModel.id)
      : formatProviderModelSpec(readyEntry.provider),
  };
}

// ============================================================================
// Dream prompt construction & strict output validation
// ============================================================================

function buildDreamPrompt(input: {
  scope: "project" | "global";
  engineerSlug: string;
  engineerName: string;
  referenceDate: string;
  memoryText: string;
  decisionsText: string;
  existingTopicIds: readonly string[];
}): string {
  const existingTopicsText =
    input.existingTopicIds.length > 0 ? input.existingTopicIds.join(", ") : "(none)";

  return [
    "You are performing an offline memory and decision consolidation pass (dreaming) for an Engineer.",
    "Do NOT run tools, do NOT edit files, and do NOT output any prose outside the JSON object.",
    "",
    `Reference date: ${input.referenceDate}`,
    `Engineer: ${input.engineerName} (@${input.engineerSlug})`,
    `Scope: ${input.scope}`,
    `Existing topic IDs (do NOT reuse these IDs; create NEW topic IDs only): ${existingTopicsText}`,
    "",
    "Rules for `memory` (memory.md):",
    "- Merge duplicate entries and drop stale or superseded observations.",
    "- Normalize relative dates (e.g. 'yesterday', 'next week') to absolute ISO dates using the reference date.",
    "- Split long reference blocks or detailed checklists into NEW topic files in `topics` (each with a lowercase slug `id` matching `[a-z0-9][a-z0-9_-]*` and full markdown `text`), and leave a concise summary + pointer to `memory/<id>.md` in `memory`.",
    "- Target 120-140 lines and <= 16,800 UTF-8 bytes (hard limit is 200 lines / 24,000 bytes).",
    "",
    "Rules for `decisions` (decisions.md) and `archiveAppend` (decisions-archive.md):",
    "- Merge duplicate entries.",
    "- Mark outdated decisions as `Superseded by ...` while preserving rationale.",
    "- Move ONLY already-superseded old entries into `archiveAppend` (append-only text to append to `decisions-archive.md`). Keep active decisions and their rationale in `decisions`.",
    "- Never silently erase decision rationale.",
    '- Leave `archiveAppend` as an empty string "" if nothing should be archived.',
    "",
    "Respond with ONLY a single strict JSON object matching this exact shape:",
    '{ "memory": string, "decisions": string, "topics": [{ "id": string, "text": string }], "archiveAppend": string }',
    "",
    "=== CURRENT memory.md ===",
    input.memoryText || "(empty)",
    "=== END memory.md ===",
    "",
    "=== CURRENT decisions.md ===",
    input.decisionsText || "(empty)",
    "=== END decisions.md ===",
  ].join("\n");
}

function parseStrictDreamJson(rawMessage: string): z.infer<typeof DreamOutputSchema> {
  const trimmed = rawMessage.trim();
  if (!trimmed) throw knowledgeError("INVALID", "Dream agent returned an empty response.");

  const fencedMatch = trimmed.match(/^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/);
  const jsonCandidate = fencedMatch ? fencedMatch[1]!.trim() : trimmed;

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(jsonCandidate);
  } catch (error) {
    throw knowledgeError(
      "INVALID",
      `Dream agent returned malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsed = DreamOutputSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw knowledgeError(
      "INVALID",
      `Dream agent JSON failed schema validation: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  return parsed.data;
}

function normalizeTrailingNewline(text: string): string {
  return text.length > 0 && !text.endsWith("\n") ? `${text}\n` : text;
}

function appendArchiveContent(existing: string | null, addition: string): string {
  const cleanAddition = addition.trim();
  if (!cleanAddition) return existing ?? "";
  if (!existing || existing.trim().length === 0) return `${cleanAddition}\n`;
  return `${normalizeTrailingNewline(existing)}\n${cleanAddition}\n`;
}

function validateDreamOutputSafety(input: {
  output: z.infer<typeof DreamOutputSchema>;
  beforeMemory: string | null;
  beforeDecisions: string | null;
  beforeArchive: string | null;
  existingTopicIds: ReadonlySet<string>;
}): void {
  const { output, beforeMemory, beforeDecisions, beforeArchive, existingTopicIds } = input;

  if (beforeMemory?.trim() && output.memory.trim().length === 0) {
    throw knowledgeError("INVALID", "Dream output blanked non-empty memory.md; rejecting destructive result.");
  }
  if (beforeDecisions?.trim() && output.decisions.trim().length === 0) {
    throw knowledgeError("INVALID", "Dream output blanked non-empty decisions.md; rejecting destructive result.");
  }

  const assertMax = (text: string, label: string) => {
    if (Buffer.byteLength(text, "utf8") > MAX_MEMORY_FILE_BYTES) {
      throw knowledgeError("INVALID", `Dream output ${label} exceeds maximum file size.`);
    }
  };
  assertMax(normalizeTrailingNewline(output.memory), "memory.md");
  assertMax(normalizeTrailingNewline(output.decisions), "decisions.md");
  assertMax(output.archiveAppend, "archiveAppend");
  if (Buffer.byteLength(appendArchiveContent(beforeArchive, output.archiveAppend), "utf8") > MAX_MEMORY_FILE_BYTES) {
    throw knowledgeError("INVALID", "Dream output would make decisions-archive.md exceed maximum size.");
  }

  const seenTopics = new Set<string>();
  for (const topic of output.topics) {
    const id = validateTopicId(topic.id);
    if (seenTopics.has(id)) {
      throw knowledgeError("INVALID", `Dream output contained duplicate topic id "${id}".`);
    }
    seenTopics.add(id);
    if (existingTopicIds.has(id)) {
      throw knowledgeError(
        "INVALID",
        `Dream output attempted to overwrite existing topic "${id}"; only new topic files may be created.`,
      );
    }
    if (topic.text.trim().length === 0) {
      throw knowledgeError("INVALID", `Dream output created empty topic "${id}".`);
    }
    assertMax(normalizeTrailingNewline(topic.text), `topic "${id}"`);
  }
}

function computeDreamDigest(memoryText: string | null, decisionsText: string | null): string {
  return sha256Text(
    JSON.stringify({
      memory: memoryText === null ? null : sha256Text(memoryText),
      decisions: decisionsText === null ? null : sha256Text(decisionsText),
    }),
  );
}

// ============================================================================
// Dream execution engine
// ============================================================================

async function isGenerationCurrent(targetKey: string, generation: number): Promise<boolean> {
  const data = await dreamStateStore.read();
  return (data.targets[targetKey]?.generation ?? 0) === generation;
}

async function updateDreamStateIfGeneration(
  targetKey: string,
  generation: number,
  updater: (state: StoredDreamTargetState) => void,
): Promise<boolean> {
  let updated = false;
  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await dreamStateStore.read();
    const state = data.targets[targetKey];
    if (!state || state.generation !== generation) return;
    updater(state);
    await dreamStateStore.write(data);
    updated = true;
  });
  if (updated) emitTeamChange("dream");
  return updated;
}

async function revalidateTargetForDreamCommit(
  paseo: PaseoApi,
  target: KnowledgeTarget,
  sourceProjectPath?: string | null,
): Promise<ResolvedKnowledgeTarget> {
  const resolved = await resolveKnowledgeTarget(paseo, target);
  if (target.scope === "project") {
    if (resolved.parseError) {
      throw knowledgeError("UNAVAILABLE", `Project team configuration is malformed: ${resolved.parseError}`);
    }
    if (!resolved.engineer || !resolved.assigned) {
      throw knowledgeError("UNASSIGNED", `Engineer @${target.engineerSlug} is no longer assigned.`);
    }
    if (!resolved.memoryEnabled) {
      throw knowledgeError("DISABLED", `Project memory is disabled for @${target.engineerSlug}.`);
    }
    return resolved;
  }

  if (!resolved.engineer) {
    throw knowledgeError("UNASSIGNED", `Global engineer @${target.engineerSlug} no longer exists.`);
  }
  if (!resolved.memoryEnabled) {
    throw knowledgeError("DISABLED", `Global memory is disabled for @${target.engineerSlug}.`);
  }

  if (sourceProjectPath) {
    const projectResolved = await resolveKnowledgeTarget(paseo, {
      scope: "project",
      projectPath: sourceProjectPath,
      engineerSlug: target.engineerSlug,
    });
    if (projectResolved.parseError) {
      throw knowledgeError("UNAVAILABLE", `Project team configuration is malformed: ${projectResolved.parseError}`);
    }
    if (!projectResolved.assigned) {
      throw knowledgeError(
        "UNASSIGNED",
        `Engineer @${target.engineerSlug} is no longer assigned to project "${sourceProjectPath}".`,
      );
    }
    if (projectResolved.muteGlobalMemory) {
      throw knowledgeError("DISABLED", `Global memory is muted for @${target.engineerSlug} in this project.`);
    }
  }

  return resolved;
}

async function executeDreamJob(input: {
  paseo: PaseoApi;
  target: KnowledgeTarget;
  targetKey: string;
  jobId: string;
  generation: number;
  sourceProjectPath?: string | null;
}): Promise<void> {
  const { paseo, target, targetKey, jobId, generation, sourceProjectPath } = input;
  const scratchDir = path.join(getPluginDataDir(), "dream-scratch", jobId);
  let helperAgentId: string | null = null;
  let archiveThisHelper: (() => Promise<void>) | null = null;

  try {
    const stillRunning = await updateDreamStateIfGeneration(targetKey, generation, (state) => {
      state.status = "running";
      state.error = null;
    });
    if (!stillRunning) return;

    const snapshot = await withTargetLock(targetKey, async () => {
      const resolved = await revalidateTargetForDreamCommit(paseo, target, sourceProjectPath);
      const core = await readMemoryCoreFiles(resolved.rootDir, resolved.target, {
        includeArchive: true,
        includeTopics: true,
      });
      return {
        resolved,
        memoryText: core.memory,
        decisionsText: core.decisions,
        archiveText: core.archive,
        memoryRev: core.memory === null ? null : sha256Text(core.memory),
        decisionsRev: core.decisions === null ? null : sha256Text(core.decisions),
        archiveRev: core.archive === null ? null : sha256Text(core.archive),
        existingTopicIds: core.topicIds,
      };
    });

    if (!(await isGenerationCurrent(targetKey, generation))) return;

    const { config: dreamSettings } = await getDreamSettings();
    const agentConfig = await resolveDreamAgentConfig(
      paseo,
      snapshot.resolved.engineer,
      dreamSettings,
    );
    if (!(await isGenerationCurrent(targetKey, generation))) return;

    await fs.mkdir(scratchDir, { recursive: true });
    const handle = await paseo.agents.create({
      cwd: scratchDir,
      background: true,
      config: agentConfig,
      metadata: { [DREAM_METADATA_KEY]: jobId },
      title: "Engineer dream",
    });
    helperAgentId = handle.id;
    let helperArchived = false;
    archiveThisHelper = async () => {
      if (helperArchived) return;
      helperArchived = true;
      await paseo.agents.ref(handle.id).archive().catch(() => {});
    };

    const persistedHelper = await updateDreamStateIfGeneration(targetKey, generation, (state) => {
      state.helperAgentId = handle.id;
      activeHelperHandles.set(targetKey, { agentId: handle.id, archive: archiveThisHelper! });
    });
    if (!persistedHelper) return;

    const prompt = buildDreamPrompt({
      scope: target.scope,
      engineerSlug: target.engineerSlug,
      engineerName: snapshot.resolved.engineer?.name ?? target.engineerSlug,
      referenceDate: new Date().toISOString().slice(0, 10),
      memoryText: snapshot.memoryText ?? "",
      decisionsText: snapshot.decisionsText ?? "",
      existingTopicIds: snapshot.existingTopicIds,
    });

    const runResult = await handle.run(prompt, { timeoutMs: DREAM_RUN_TIMEOUT_MS });
    if (!(await isGenerationCurrent(targetKey, generation))) return;

    if (runResult.status !== "idle") {
      throw knowledgeError(
        "UNAVAILABLE",
        `Dream agent did not complete cleanly (status=${runResult.status}${runResult.error ? `: ${runResult.error}` : ""}).`,
      );
    }

    const parsedOutput = parseStrictDreamJson(runResult.lastMessage ?? "");
    validateDreamOutputSafety({
      output: parsedOutput,
      beforeMemory: snapshot.memoryText,
      beforeDecisions: snapshot.decisionsText,
      beforeArchive: snapshot.archiveText,
      existingTopicIds: new Set(snapshot.existingTopicIds),
    });

    const commitResult = await withTargetLock(targetKey, async () => {
      if (!(await isGenerationCurrent(targetKey, generation))) return { aborted: true as const };

      const freshResolved = await revalidateTargetForDreamCommit(paseo, target, sourceProjectPath);
      const cur = await readMemoryCoreFiles(freshResolved.rootDir, freshResolved.target, {
        includeArchive: true,
        includeTopics: true,
      });

      if (
        (cur.memory === null ? null : sha256Text(cur.memory)) !== snapshot.memoryRev ||
        (cur.decisions === null ? null : sha256Text(cur.decisions)) !== snapshot.decisionsRev ||
        (cur.archive === null ? null : sha256Text(cur.archive)) !== snapshot.archiveRev
      ) {
        throw knowledgeError(
          "CONFLICT",
          "Target memory/decisions files changed while dreaming; discarded stale consolidation output.",
        );
      }

      const curTopicSet = new Set(cur.topicIds);
      for (const topic of parsedOutput.topics) {
        if (curTopicSet.has(topic.id)) {
          throw knowledgeError(
            "CONFLICT",
            `Topic "${topic.id}" was created concurrently while dreaming; discarded stale consolidation output.`,
          );
        }
      }

      const changes: StoredJournalChange[] = [];
      const nextMemory = normalizeTrailingNewline(parsedOutput.memory);
      const nextDecisions = normalizeTrailingNewline(parsedOutput.decisions);

      if (nextMemory !== (cur.memory ?? "") && (cur.memory !== null || nextMemory.trim().length > 0)) {
        changes.push({ file: { kind: "memory" }, before: cur.memory, after: nextMemory });
      }
      if (
        nextDecisions !== (cur.decisions ?? "") &&
        (cur.decisions !== null || nextDecisions.trim().length > 0)
      ) {
        changes.push({ file: { kind: "decisions" }, before: cur.decisions, after: nextDecisions });
      }
      for (const topic of parsedOutput.topics) {
        changes.push({
          file: { kind: "topic", id: topic.id },
          before: null,
          after: normalizeTrailingNewline(topic.text),
        });
      }
      if (parsedOutput.archiveAppend.trim().length > 0) {
        const nextArchive = appendArchiveContent(cur.archive, parsedOutput.archiveAppend);
        if (nextArchive !== (cur.archive ?? "")) {
          changes.push({ file: { kind: "archive" }, before: cur.archive, after: nextArchive });
        }
      }

      if (changes.length > 0) {
        await commitKnowledgeBatchLocked({
          resolved: freshResolved,
          changes,
          source: "dream",
          agentId: null,
          recordJournal: true,
        });
      }

      const finalMemory = changes.find((c) => c.file.kind === "memory")?.after ?? cur.memory;
      const finalDecisions =
        changes.find((c) => c.file.kind === "decisions")?.after ?? cur.decisions;

      return {
        aborted: false as const,
        outputDigest: computeDreamDigest(finalMemory, finalDecisions),
      };
    });

    if (commitResult.aborted) return;

    await updateDreamStateIfGeneration(targetKey, generation, (state) => {
      state.status = "completed";
      state.error = null;
      state.helperAgentId = null;
      state.sourceProjectPath = null;
      state.lastOutputDigest = commitResult.outputDigest;
      state.lastDreamAt = Date.now();
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateDreamStateIfGeneration(targetKey, generation, (state) => {
      state.status = "failed";
      state.error = message;
      state.helperAgentId = null;
      state.sourceProjectPath = null;
      state.lastDreamAt = Date.now();
    });
  } finally {
    if (helperAgentId) {
      if (activeHelperHandles.get(targetKey)?.agentId === helperAgentId) {
        activeHelperHandles.delete(targetKey);
      }
      if (archiveThisHelper) {
        await archiveThisHelper();
      } else {
        await paseo.agents.ref(helperAgentId).archive().catch(() => {});
      }
    }
    await fs.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ============================================================================
// Public entrypoints: manual dreamStartRpc & automatic threshold trigger
// ============================================================================

export async function startManualDream(
  paseo: PaseoApi,
  input:
    | { target: KnowledgeTarget }
    | { workspaceId: string; agentId: string; scope: "project" | "global" },
): Promise<{ dream: DreamState }> {
  await Promise.all([ensureDreamRecovered(), ensureJournalRecovered()]);
  let target: KnowledgeTarget;
  let sourceProjectPath: string | null = null;

  if ("target" in input) {
    target = input.target;
  } else {
    const { engineer, assignment, bound } = await resolveAssignedAgentById(
      paseo,
      input.workspaceId,
      input.agentId,
      "Cannot start dreaming from a background or dream agent.",
    );
    sourceProjectPath = bound.projectPath;
    if (input.scope === "global" && !isGlobalMemoryIncluded(assignment)) {
      throw knowledgeError(
        "DISABLED",
        `Global memory is muted for @${engineer.slug} in project "${bound.projectName ?? bound.projectPath}".`,
      );
    }
    target =
      input.scope === "project"
        ? { scope: "project", projectPath: bound.projectPath, engineerSlug: engineer.slug }
        : { scope: "global", engineerSlug: engineer.slug };
  }

  const resolved = await revalidateTargetForDreamCommit(paseo, target, sourceProjectPath);
  const canonicalTarget = resolved.target;
  const core = await readMemoryCoreFiles(resolved.rootDir, canonicalTarget);
  const inputDigest = computeDreamDigest(core.memory, core.decisions);

  const jobId = `dream-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  let generation = 0;

  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await dreamStateStore.read();
    const existing = data.targets[resolved.targetKey] ?? emptyStoredDreamState();
    if (isActiveDreamStatus(existing.status)) {
      throw knowledgeError(
        "BUSY",
        `A dream job (${existing.jobId}) is already ${existing.status} for this target.`,
      );
    }
    generation = existing.generation + 1;
    data.targets[resolved.targetKey] = {
      ...existing,
      generation,
      status: "queued",
      jobId,
      error: null,
      helperAgentId: null,
      sourceProjectPath: canonicalTarget.scope === "global" ? sourceProjectPath : null,
      lastInputDigest: inputDigest,
    };
    await dreamStateStore.write(data);
  });

  emitTeamChange("dream");
  setImmediate(() => {
    void executeDreamJob({
      paseo,
      target: canonicalTarget,
      targetKey: resolved.targetKey,
      jobId,
      generation,
      sourceProjectPath,
    });
  });

  return { dream: { status: "queued", jobId, error: null } };
}

/**
 * Check enabled memory targets after `agent.turn.after` (and AFTER direct disk
 * edits have been recorded). Queues automatic dreaming via `setImmediate` ONLY
 * when `memory.md` or `decisions.md` strictly exceeds 200 lines OR 24,000 bytes,
 * respecting unchanged-digest suppression and 10-minute cooldown.
 */
export async function maybeQueueAutomaticDreamsAfterTurn(
  paseo: PaseoApi,
  targets: readonly ResolvedKnowledgeTarget[],
  sourceProjectPath?: string | null,
  prefetchedTexts?: ReadonlyMap<string, PostTurnMemoryTexts>,
): Promise<void> {
  await Promise.all([ensureDreamRecovered(), ensureJournalRecovered()]);

  for (const resolved of targets) {
    if (!resolved.memoryEnabled) continue;
    const target = resolved.target;

    let memoryText: string | null = null;
    let decisionsText: string | null = null;
    const prefetched = prefetchedTexts?.get(resolved.targetKey);
    if (prefetched) {
      memoryText = prefetched.memoryText;
      decisionsText = prefetched.decisionsText;
    } else {
      try {
        const core = await readMemoryCoreFiles(resolved.rootDir, target);
        memoryText = core.memory;
        decisionsText = core.decisions;
      } catch {
        continue;
      }
    }

    if (
      !measureActiveFile(memoryText ?? "").exceedsLimit &&
      !measureActiveFile(decisionsText ?? "").exceedsLimit
    ) {
      continue;
    }

    const inputDigest = computeDreamDigest(memoryText, decisionsText);
    const now = Date.now();
    let scheduledJob: { jobId: string; generation: number } | null = null;

    await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
      const data = await dreamStateStore.read();
      const existing = data.targets[resolved.targetKey] ?? emptyStoredDreamState();
      if (
        isActiveDreamStatus(existing.status) ||
        existing.lastInputDigest === inputDigest ||
        existing.lastOutputDigest === inputDigest ||
        (existing.lastDreamAt !== null && now - existing.lastDreamAt < DREAM_COOLDOWN_MS)
      ) {
        return;
      }

      const generation = existing.generation + 1;
      const jobId = `dream-${now}-${crypto.randomBytes(4).toString("hex")}`;
      data.targets[resolved.targetKey] = {
        ...existing,
        generation,
        status: "queued",
        jobId,
        error: null,
        helperAgentId: null,
        sourceProjectPath: target.scope === "global" ? (sourceProjectPath ?? null) : null,
        lastInputDigest: inputDigest,
        lastDreamAt: now,
      };
      await dreamStateStore.write(data);
      scheduledJob = { jobId, generation };
    });

    if (scheduledJob) {
      const { jobId, generation } = scheduledJob;
      emitTeamChange("dream");
      setImmediate(() => {
        void executeDreamJob({
          paseo,
          target,
          targetKey: resolved.targetKey,
          jobId,
          generation,
          sourceProjectPath: target.scope === "global" ? sourceProjectPath : null,
        });
      });
    }
  }
}
