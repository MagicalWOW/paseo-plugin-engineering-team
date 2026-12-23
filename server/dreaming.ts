import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DreamConfigSchema,
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  formatProviderModelSpec,
  isGlobalMemoryIncluded,
  slugify,
  type DreamConfig,
  type DreamState,
  type EngineerConfig,
  type KnowledgeTarget,
  type MemoryTarget,
} from "../shared/types";
import {
  commitKnowledgeBatchLocked,
  ensureJournalRecovered,
  withTargetLock,
  type PostTurnMemoryTexts,
  type StoredJournalChange,
} from "./journal";
import {
  ACTIVE_FILE_MAX_BYTES,
  ACTIVE_FILE_MAX_LINES,
  DREAM_METADATA_KEY,
  MAX_MEMORY_FILE_BYTES,
  buildBoundKnowledgeTarget,
  getKnowledgeFileSegments,
  getPluginDataDir,
  isDreamAgent,
  isEnoent,
  knowledgeError,
  listTopicIdsInScope,
  measureActiveFile,
  readSafeTextFile,
  resolveKnowledgeTarget,
  sha256Text,
  validateTopicId,
  writeOperationalFileAtomic,
  type ResolvedKnowledgeTarget,
} from "./knowledge";
import { resolveBoundWorkspace } from "./project-binding";
import { emitTeamChange, getEngineer, readProjectTeam } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgentConfig = Parameters<PaseoApi["agents"]["create"]>[0]["config"];

const DREAM_SETTINGS_LOCK_KEY = "__dream_settings__";
const DREAM_STATE_LOCK_KEY = "__dream_state__";
const DREAM_COOLDOWN_MS = 10 * 60 * 1000;
const DREAM_RUN_TIMEOUT_MS = 180_000;

const DEFAULT_DREAM_CONFIG: DreamConfig = { mode: "inherit" };

const DreamOutputSchema = z
  .object({
    memory: z.string(),
    decisions: z.string(),
    topics: z.array(
      z
        .object({
          id: z.string().min(1),
          text: z.string(),
        })
        .strict(),
    ),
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

// Track active helper archive callbacks per targetKey so cancellation & finally never double-archive.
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
  const filePath = getDreamSettingsPath();
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = DreamConfigSchema.parse(JSON.parse(raw));
    return {
      config: parsed,
      revision: sha256Text(raw),
    };
  } catch (error) {
    if (isEnoent(error)) {
      return {
        config: { ...DEFAULT_DREAM_CONFIG },
        revision: null,
      };
    }
    throw knowledgeError(
      "UNAVAILABLE",
      `Failed to read dream settings: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function normalizeDreamConfig(config: DreamConfig): DreamConfig {
  if (config.mode === "inherit") {
    return { mode: "inherit" };
  }
  if (config.mode === "profile") {
    const profileId = config.profileId.trim();
    if (!profileId) {
      throw knowledgeError("INVALID", "Dream profileId must be a non-empty string.");
    }
    return { mode: "profile", profileId };
  }
  const provider = config.provider.trim();
  const model = config.model.trim();
  if (!provider) {
    throw knowledgeError("INVALID", "Dream custom provider must be a non-empty string.");
  }
  return { mode: "custom", provider, model };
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
      const existingRaw = await fs.readFile(filePath, "utf8");
      currentRevision = sha256Text(existingRaw);
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }

    if (input.expectedRevision !== currentRevision) {
      throw knowledgeError(
        "CONFLICT",
        `Dream settings revision mismatch: expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
      );
    }

    const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
    await writeOperationalFileAtomic(filePath, serialized);
    emitTeamChange("settings");
    return {
      config: normalized,
      revision: sha256Text(serialized),
    };
  });
}

// ============================================================================
// Operational dream state persistence (dream-state.json)
// ============================================================================

function getDreamStatePath(): string {
  return path.join(getPluginDataDir(), "dream-state.json");
}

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
  if (!stored) {
    return { status: "idle", jobId: null, error: null };
  }
  return {
    status: stored.status,
    jobId: stored.jobId,
    error: stored.error,
  };
}

async function readDreamStateFile(): Promise<DreamStateFile> {
  const filePath = getDreamStatePath();
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DreamStateFile>;
    const targets: Record<string, StoredDreamTargetState> = {};
    if (parsed && typeof parsed.targets === "object" && parsed.targets !== null) {
      for (const [key, val] of Object.entries(parsed.targets)) {
        if (!val || typeof val !== "object") continue;
        targets[key] = {
          generation: typeof val.generation === "number" ? val.generation : 0,
          status:
            val.status === "idle" ||
            val.status === "queued" ||
            val.status === "running" ||
            val.status === "completed" ||
            val.status === "failed" ||
            val.status === "canceled"
              ? val.status
              : "idle",
          jobId: typeof val.jobId === "string" ? val.jobId : null,
          error: typeof val.error === "string" ? val.error : null,
          helperAgentId: typeof val.helperAgentId === "string" ? val.helperAgentId : null,
          sourceProjectPath:
            typeof val.sourceProjectPath === "string" ? val.sourceProjectPath : null,
          lastInputDigest: typeof val.lastInputDigest === "string" ? val.lastInputDigest : null,
          lastOutputDigest: typeof val.lastOutputDigest === "string" ? val.lastOutputDigest : null,
          lastDreamAt: typeof val.lastDreamAt === "number" ? val.lastDreamAt : null,
        };
      }
    }
    return { version: 1, targets };
  } catch (error) {
    if (isEnoent(error)) {
      return { version: 1, targets: {} };
    }
    console.error(`[paseo-engineers] Failed to read "${filePath}":`, error);
    return { version: 1, targets: {} };
  }
}

async function writeDreamStateFile(data: DreamStateFile): Promise<void> {
  await writeOperationalFileAtomic(getDreamStatePath(), `${JSON.stringify(data, null, 2)}\n`);
}

export async function getDreamStateForTarget(
  target: KnowledgeTarget,
  targetKey: string,
): Promise<DreamState | null> {
  if (target.scope === "shared") {
    return null;
  }
  await ensureDreamRecovered();
  const data = await readDreamStateFile();
  return toWireDreamState(data.targets[targetKey]);
}

async function cancelMatchingDreams(
  predicate: (targetKey: string, state: StoredDreamTargetState) => boolean,
): Promise<void> {
  const helpersToArchive: Array<() => Promise<void>> = [];
  let emitted = false;

  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await readDreamStateFile();
    let changed = false;
    for (const [targetKey, existing] of Object.entries(data.targets)) {
      if (!predicate(targetKey, existing)) continue;
      const wasActive = existing.status === "queued" || existing.status === "running";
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
    if (changed) {
      await writeDreamStateFile(data);
    }
  });

  for (const archive of helpersToArchive) {
    await archive();
  }
  if (emitted) {
    emitTeamChange("dream");
  }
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
  const canonicalProject = path.resolve(projectPath);
  if (!normalizedSlug) return;
  await ensureDreamRecovered();
  const globalKey = `global:${normalizedSlug}`;
  await cancelMatchingDreams(
    (key, state) =>
      key === globalKey &&
      (state.status === "queued" || state.status === "running") &&
      state.sourceProjectPath !== null &&
      path.resolve(state.sourceProjectPath) === canonicalProject,
  );
}

export async function cancelAllActiveDreams(): Promise<void> {
  await cancelMatchingDreams(
    (_key, state) => state.status === "queued" || state.status === "running",
  );
}

async function runRecoverAbandonedDreamJobs(paseo?: PaseoApi | null): Promise<void> {
  const abandonedAgentIds: string[] = [];
  const abandonedJobIds = new Set<string>();
  let changed = false;

  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await readDreamStateFile();
    for (const [targetKey, state] of Object.entries(data.targets)) {
      if (state.status === "queued" || state.status === "running") {
        state.generation += 1;
        state.status = "canceled";
        state.error = "Interrupted by plugin reload or daemon restart.";
        state.lastInputDigest = null;
        state.sourceProjectPath = null;
        if (state.jobId) {
          abandonedJobIds.add(state.jobId);
        }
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
    if (changed) {
      await writeDreamStateFile(data);
    }
  });

  // Remove abandoned scratch directories (both named abandoned jobs and any stale orphan scratch dirs).
  const scratchRoot = path.join(getPluginDataDir(), "dream-scratch");
  for (const jobId of abandonedJobIds) {
    await fs.rm(path.join(scratchRoot, jobId), { recursive: true, force: true }).catch(() => {});
  }
  try {
    const activeEntries = await fs.readdir(scratchRoot);
    const activeJobIds = new Set<string>();
    const latestState = await readDreamStateFile();
    for (const st of Object.values(latestState.targets)) {
      if ((st.status === "queued" || st.status === "running") && st.jobId) {
        activeJobIds.add(st.jobId);
      }
    }
    for (const name of activeEntries) {
      if (!activeJobIds.has(name)) {
        await fs.rm(path.join(scratchRoot, name), { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    // Scratch root may not exist yet.
  }

  if (paseo) {
    for (const agentId of abandonedAgentIds) {
      await paseo.agents.ref(agentId).archive().catch(() => {});
    }
  } else {
    for (const agentId of abandonedAgentIds) {
      pendingAbandonedHelperIds.add(agentId);
    }
  }
  if (changed) {
    emitTeamChange("dream");
  }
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
  for (const agentId of ids) {
    await paseo.agents.ref(agentId).archive().catch(() => {});
  }
}

// ============================================================================
// Model resolution for dream helper agent
// ============================================================================

async function resolveProfileToAgentConfig(
  paseo: PaseoApi,
  profileId: string,
  contextLabel: string,
): Promise<PaseoAgentConfig> {
  const { config: daemonConfig } = await paseo.config.get();
  const profile = daemonConfig.agentProfiles?.find((item) => item.id === profileId);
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
  const mergedOptions: Record<string, unknown> = {
    ...(profile.featureValues ?? {}),
    ...(profile.options ?? {}),
  };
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
  // 1. Explicit dream settings override.
  if (dreamSettings.mode === "profile") {
    return resolveProfileToAgentConfig(paseo, dreamSettings.profileId, "dream settings");
  }
  if (dreamSettings.mode === "custom") {
    const provider = dreamSettings.provider.trim();
    if (!provider) {
      throw knowledgeError("UNAVAILABLE", "Dream settings custom provider is empty.");
    }
    return {
      provider: formatProviderModelSpec(provider, dreamSettings.model),
    };
  }

  // 2. Engineer's own configured profile or provider/model.
  if (engineer) {
    if (engineer.modelConfigMode === "profile" && engineer.agentProfileId.trim()) {
      return resolveProfileToAgentConfig(
        paseo,
        engineer.agentProfileId.trim(),
        `engineer @${engineer.slug}`,
      );
    }
    if (engineer.provider.trim()) {
      const hasOptions = Object.keys(engineer.providerOptions).length > 0;
      return {
        provider: formatProviderModelSpec(engineer.provider, engineer.model),
        ...(engineer.modeId.trim() ? { modeId: engineer.modeId.trim() } : {}),
        ...(engineer.thinkingOptionId.trim()
          ? { thinkingOptionId: engineer.thinkingOptionId.trim() }
          : {}),
        ...(hasOptions ? { options: { ...engineer.providerOptions } } : {}),
      };
    }
  }

  // 3. Fallback: first enabled ready provider from snapshot.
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
    "- Leave `archiveAppend` as an empty string \"\" if nothing should be archived.",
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
  if (!trimmed) {
    throw knowledgeError("INVALID", "Dream agent returned an empty response.");
  }

  let jsonCandidate = trimmed;
  const fencedMatch = trimmed.match(/^```(?:json)?[ \t]*\n([\s\S]*?)\n```$/);
  if (fencedMatch) {
    jsonCandidate = fencedMatch[1]!.trim();
  }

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

function validateDreamOutputSafety(input: {
  output: z.infer<typeof DreamOutputSchema>;
  beforeMemory: string | null;
  beforeDecisions: string | null;
  beforeArchive: string | null;
  existingTopicIds: ReadonlySet<string>;
}): void {
  const { output, beforeMemory, beforeDecisions, beforeArchive, existingTopicIds } = input;

  // Reject blank-destructive wipes.
  if (beforeMemory && beforeMemory.trim().length > 0 && output.memory.trim().length === 0) {
    throw knowledgeError(
      "INVALID",
      "Dream output blanked non-empty memory.md; rejecting destructive result.",
    );
  }
  if (
    beforeDecisions &&
    beforeDecisions.trim().length > 0 &&
    output.decisions.trim().length === 0
  ) {
    throw knowledgeError(
      "INVALID",
      "Dream output blanked non-empty decisions.md; rejecting destructive result.",
    );
  }

  // Reject oversized outputs AFTER adding trailing newline.
  const finalMemory = normalizeTrailingNewline(output.memory);
  const finalDecisions = normalizeTrailingNewline(output.decisions);
  if (Buffer.byteLength(finalMemory, "utf8") > MAX_MEMORY_FILE_BYTES) {
    throw knowledgeError("INVALID", "Dream output memory.md exceeds maximum file size.");
  }
  if (Buffer.byteLength(finalDecisions, "utf8") > MAX_MEMORY_FILE_BYTES) {
    throw knowledgeError("INVALID", "Dream output decisions.md exceeds maximum file size.");
  }
  if (Buffer.byteLength(output.archiveAppend, "utf8") > MAX_MEMORY_FILE_BYTES) {
    throw knowledgeError("INVALID", "Dream output archiveAppend exceeds maximum file size.");
  }

  const finalArchive = appendArchiveContent(beforeArchive, output.archiveAppend);
  if (Buffer.byteLength(finalArchive, "utf8") > MAX_MEMORY_FILE_BYTES) {
    throw knowledgeError("INVALID", "Dream output would make decisions-archive.md exceed maximum size.");
  }

  // Validate new topic IDs & content (checking size AFTER trailing newline).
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
    const finalTopicText = normalizeTrailingNewline(topic.text);
    if (Buffer.byteLength(finalTopicText, "utf8") > MAX_MEMORY_FILE_BYTES) {
      throw knowledgeError("INVALID", `Dream output topic "${id}" exceeds maximum file size.`);
    }
  }
}

function appendArchiveContent(existing: string | null, addition: string): string {
  const cleanAddition = addition.trim();
  if (!cleanAddition) {
    return existing ?? "";
  }
  if (!existing || existing.trim().length === 0) {
    return `${cleanAddition}\n`;
  }
  const base = existing.endsWith("\n") ? existing : `${existing}\n`;
  return `${base}\n${cleanAddition}\n`;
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
  const data = await readDreamStateFile();
  return (data.targets[targetKey]?.generation ?? 0) === generation;
}

async function updateDreamStateIfGeneration(
  targetKey: string,
  generation: number,
  updater: (state: StoredDreamTargetState) => void,
): Promise<boolean> {
  let updated = false;
  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await readDreamStateFile();
    const state = data.targets[targetKey];
    if (!state || state.generation !== generation) {
      return;
    }
    updater(state);
    await writeDreamStateFile(data);
    updated = true;
  });
  if (updated) {
    emitTeamChange("dream");
  }
  return updated;
}

async function revalidateTargetForDreamCommit(
  paseo: PaseoApi,
  target: MemoryTarget,
  sourceProjectPath?: string | null,
): Promise<ResolvedKnowledgeTarget> {
  const resolved = await resolveKnowledgeTarget(paseo, target);
  if (target.scope === "project") {
    if (resolved.parseError) {
      throw knowledgeError(
        "UNAVAILABLE",
        `Project team configuration is malformed: ${resolved.parseError}`,
      );
    }
    if (!resolved.engineer || !resolved.assigned) {
      throw knowledgeError("UNASSIGNED", `Engineer @${target.engineerSlug} is no longer assigned.`);
    }
    if (!resolved.memoryEnabled) {
      throw knowledgeError(
        "DISABLED",
        `Project memory is disabled for @${target.engineerSlug}.`,
      );
    }
    return resolved;
  }

  if (!resolved.engineer) {
    throw knowledgeError("UNASSIGNED", `Global engineer @${target.engineerSlug} no longer exists.`);
  }
  if (!resolved.memoryEnabled) {
    throw knowledgeError("DISABLED", `Global memory is disabled for @${target.engineerSlug}.`);
  }

  // If triggered from a project context, strictly re-validate assignment & muteGlobalMemory (never fail open).
  if (sourceProjectPath) {
    const projectResolved = await resolveKnowledgeTarget(paseo, {
      scope: "project",
      projectPath: sourceProjectPath,
      engineerSlug: target.engineerSlug,
    });
    if (projectResolved.parseError) {
      throw knowledgeError(
        "UNAVAILABLE",
        `Project team configuration is malformed: ${projectResolved.parseError}`,
      );
    }
    if (!projectResolved.assigned) {
      throw knowledgeError(
        "UNASSIGNED",
        `Engineer @${target.engineerSlug} is no longer assigned to project "${sourceProjectPath}".`,
      );
    }
    if (projectResolved.muteGlobalMemory) {
      throw knowledgeError(
        "DISABLED",
        `Global memory is muted for @${target.engineerSlug} in this project.`,
      );
    }
  }

  return resolved;
}

async function executeDreamJob(input: {
  paseo: PaseoApi;
  target: MemoryTarget;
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

    // Step 1: Snapshot base state under target lock.
    const snapshot = await withTargetLock(targetKey, async () => {
      const resolved = await revalidateTargetForDreamCommit(paseo, target, sourceProjectPath);
      const [memoryText, decisionsText, archiveText, existingTopicIds] = await Promise.all([
        readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, { kind: "memory" }),
          MAX_MEMORY_FILE_BYTES,
        ),
        readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, { kind: "decisions" }),
          MAX_MEMORY_FILE_BYTES,
        ),
        readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, { kind: "archive" }),
          MAX_MEMORY_FILE_BYTES,
        ),
        listTopicIdsInScope(resolved.rootDir, resolved.target),
      ]);
      return {
        resolved,
        memoryText,
        decisionsText,
        archiveText,
        memoryRev: memoryText === null ? null : sha256Text(memoryText),
        decisionsRev: decisionsText === null ? null : sha256Text(decisionsText),
        archiveRev: archiveText === null ? null : sha256Text(archiveText),
        existingTopicIds,
      };
    });

    if (!(await isGenerationCurrent(targetKey, generation))) {
      return;
    }

    // Step 2: Resolve dream model config.
    const { config: dreamSettings } = await getDreamSettings();
    const agentConfig = await resolveDreamAgentConfig(
      paseo,
      snapshot.resolved.engineer,
      dreamSettings,
    );

    if (!(await isGenerationCurrent(targetKey, generation))) {
      return;
    }

    // Step 3: Create isolated background helper agent in private scratch dir.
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

    // Register helper handle inside DREAM_STATE_LOCK_KEY only if generation is still current.
    const persistedHelper = await updateDreamStateIfGeneration(targetKey, generation, (state) => {
      state.helperAgentId = handle.id;
      activeHelperHandles.set(targetKey, { agentId: handle.id, archive: archiveThisHelper! });
    });
    if (!persistedHelper) {
      return;
    }

    // Step 4: Run consolidation prompt.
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
    if (!(await isGenerationCurrent(targetKey, generation))) {
      return;
    }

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

    // Step 5: Re-acquire target lock, revalidate generation + flags + assignment/mute + base revisions, commit atomically.
    const commitResult = await withTargetLock(targetKey, async () => {
      if (!(await isGenerationCurrent(targetKey, generation))) {
        return { aborted: true as const };
      }

      const freshResolved = await revalidateTargetForDreamCommit(
        paseo,
        target,
        sourceProjectPath,
      );
      const [curMemory, curDecisions, curArchive, curTopicIds] = await Promise.all([
        readSafeTextFile(
          freshResolved.rootDir,
          getKnowledgeFileSegments(freshResolved.target, { kind: "memory" }),
          MAX_MEMORY_FILE_BYTES,
        ),
        readSafeTextFile(
          freshResolved.rootDir,
          getKnowledgeFileSegments(freshResolved.target, { kind: "decisions" }),
          MAX_MEMORY_FILE_BYTES,
        ),
        readSafeTextFile(
          freshResolved.rootDir,
          getKnowledgeFileSegments(freshResolved.target, { kind: "archive" }),
          MAX_MEMORY_FILE_BYTES,
        ),
        listTopicIdsInScope(freshResolved.rootDir, freshResolved.target),
      ]);

      const curMemRev = curMemory === null ? null : sha256Text(curMemory);
      const curDecRev = curDecisions === null ? null : sha256Text(curDecisions);
      const curArchRev = curArchive === null ? null : sha256Text(curArchive);

      if (
        curMemRev !== snapshot.memoryRev ||
        curDecRev !== snapshot.decisionsRev ||
        curArchRev !== snapshot.archiveRev
      ) {
        throw knowledgeError(
          "CONFLICT",
          "Target memory/decisions files changed while dreaming; discarded stale consolidation output.",
        );
      }

      const curTopicSet = new Set(curTopicIds);
      for (const topic of parsedOutput.topics) {
        if (curTopicSet.has(topic.id)) {
          throw knowledgeError(
            "CONFLICT",
            `Topic "${topic.id}" was created concurrently while dreaming; discarded stale consolidation output.`,
          );
        }
      }

      const changes: StoredJournalChange[] = [];

      const nextMemory =
        parsedOutput.memory.length > 0 && !parsedOutput.memory.endsWith("\n")
          ? `${parsedOutput.memory}\n`
          : parsedOutput.memory;
      const nextDecisions =
        parsedOutput.decisions.length > 0 && !parsedOutput.decisions.endsWith("\n")
          ? `${parsedOutput.decisions}\n`
          : parsedOutput.decisions;

      if (nextMemory !== (curMemory ?? "") && (curMemory !== null || nextMemory.trim().length > 0)) {
        changes.push({
          file: { kind: "memory" },
          before: curMemory,
          after: nextMemory,
        });
      }

      if (
        nextDecisions !== (curDecisions ?? "") &&
        (curDecisions !== null || nextDecisions.trim().length > 0)
      ) {
        changes.push({
          file: { kind: "decisions" },
          before: curDecisions,
          after: nextDecisions,
        });
      }

      for (const topic of parsedOutput.topics) {
        const topicText = topic.text.endsWith("\n") ? topic.text : `${topic.text}\n`;
        changes.push({
          file: { kind: "topic", id: topic.id },
          before: null,
          after: topicText,
        });
      }

      if (parsedOutput.archiveAppend.trim().length > 0) {
        const nextArchive = appendArchiveContent(curArchive, parsedOutput.archiveAppend);
        if (nextArchive !== (curArchive ?? "")) {
          changes.push({
            file: { kind: "archive" },
            before: curArchive,
            after: nextArchive,
          });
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

      const finalMemory = changes.find((c) => c.file.kind === "memory")?.after ?? curMemory;
      const finalDecisions =
        changes.find((c) => c.file.kind === "decisions")?.after ?? curDecisions;

      return {
        aborted: false as const,
        outputDigest: computeDreamDigest(finalMemory, finalDecisions),
      };
    });

    if (commitResult.aborted) {
      return;
    }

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
      const currentHandle = activeHelperHandles.get(targetKey);
      if (currentHandle?.agentId === helperAgentId) {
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

function extractEngineerSlugFromAgent(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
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

export async function startManualDream(
  paseo: PaseoApi,
  input:
    | { target: MemoryTarget }
    | { workspaceId: string; agentId: string; scope: "project" | "global" },
): Promise<{ dream: DreamState }> {
  await Promise.all([ensureDreamRecovered(), ensureJournalRecovered()]);
  let memoryTarget: MemoryTarget;
  let sourceProjectPath: string | null = null;

  if ("target" in input) {
    memoryTarget = input.target;
  } else {
    let bound: Awaited<ReturnType<typeof resolveBoundWorkspace>>;
    try {
      bound = await resolveBoundWorkspace(paseo, input.workspaceId);
    } catch (error) {
      throw knowledgeError(
        "UNASSIGNED",
        error instanceof Error ? error.message : String(error),
      );
    }

    const refreshed = await paseo.agents.ref(input.agentId).refresh().catch(() => null);
    const agent = refreshed?.agent ?? null;
    if (!agent || agent.archivedAt) {
      throw knowledgeError("UNAVAILABLE", `Agent "${input.agentId}" is not available.`);
    }
    if (agent.background || isDreamAgent(agent)) {
      throw knowledgeError("DISABLED", "Cannot start dreaming from a background or dream agent.");
    }
    if (!agent.workspaceId || agent.workspaceId !== input.workspaceId) {
      throw knowledgeError(
        "INVALID",
        `Agent "${input.agentId}" does not belong to workspace "${input.workspaceId}".`,
      );
    }

    const slug = extractEngineerSlugFromAgent({
      labels: agent.labels,
      metadata: agent.metadata,
    });
    if (!slug) {
      throw knowledgeError(
        "UNASSIGNED",
        `Agent "${input.agentId}" is not running as an assigned Engineer.`,
      );
    }

    const [engineer, teamRead] = await Promise.all([
      getEngineer(slug).catch(() => null),
      readProjectTeam(bound.projectPath, bound.projectRootPath),
    ]);
    if (teamRead.parseError) {
      throw knowledgeError("UNAVAILABLE", `Malformed project team config: ${teamRead.parseError}`);
    }
    const assignment = teamRead.config.engineers[slug];
    if (!engineer || !assignment) {
      throw knowledgeError(
        "UNASSIGNED",
        `Engineer "@${slug}" is not assigned to project "${bound.projectName ?? bound.projectPath}".`,
      );
    }

    sourceProjectPath = bound.projectPath;
    if (input.scope === "global" && !isGlobalMemoryIncluded(assignment)) {
      throw knowledgeError(
        "DISABLED",
        `Global memory is muted for @${slug} in project "${bound.projectName ?? bound.projectPath}".`,
      );
    }

    memoryTarget =
      input.scope === "project"
        ? { scope: "project", projectPath: bound.projectPath, engineerSlug: slug }
        : { scope: "global", engineerSlug: slug };
  }

  const resolved = await revalidateTargetForDreamCommit(paseo, memoryTarget, sourceProjectPath);
  const canonicalTarget = resolved.target as MemoryTarget;

  const [memoryText, decisionsText] = await Promise.all([
    readSafeTextFile(
      resolved.rootDir,
      getKnowledgeFileSegments(canonicalTarget, { kind: "memory" }),
      MAX_MEMORY_FILE_BYTES,
    ),
    readSafeTextFile(
      resolved.rootDir,
      getKnowledgeFileSegments(canonicalTarget, { kind: "decisions" }),
      MAX_MEMORY_FILE_BYTES,
    ),
  ]);
  const inputDigest = computeDreamDigest(memoryText, decisionsText);

  const jobId = `dream-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  let generation = 0;

  await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
    const data = await readDreamStateFile();
    const existing = data.targets[resolved.targetKey] ?? emptyStoredDreamState();
    if (existing.status === "queued" || existing.status === "running") {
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
    await writeDreamStateFile(data);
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

  return {
    dream: {
      status: "queued",
      jobId,
      error: null,
    },
  };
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
    if (!resolved.memoryEnabled || resolved.target.scope === "shared") continue;
    const memoryTarget = resolved.target as MemoryTarget;

    let memoryText: string | null = null;
    let decisionsText: string | null = null;
    const prefetched = prefetchedTexts?.get(resolved.targetKey);
    if (prefetched) {
      memoryText = prefetched.memoryText;
      decisionsText = prefetched.decisionsText;
    } else {
      try {
        [memoryText, decisionsText] = await Promise.all([
          readSafeTextFile(
            resolved.rootDir,
            getKnowledgeFileSegments(memoryTarget, { kind: "memory" }),
            MAX_MEMORY_FILE_BYTES,
          ),
          readSafeTextFile(
            resolved.rootDir,
            getKnowledgeFileSegments(memoryTarget, { kind: "decisions" }),
            MAX_MEMORY_FILE_BYTES,
          ),
        ]);
      } catch {
        continue;
      }
    }

    const memMetrics = measureActiveFile(memoryText ?? "");
    const decMetrics = measureActiveFile(decisionsText ?? "");
    if (!memMetrics.exceedsLimit && !decMetrics.exceedsLimit) {
      continue;
    }

    const inputDigest = computeDreamDigest(memoryText, decisionsText);
    const now = Date.now();
    let scheduledJob: { jobId: string; generation: number } | null = null;

    await withTargetLock(DREAM_STATE_LOCK_KEY, async () => {
      const data = await readDreamStateFile();
      const existing = data.targets[resolved.targetKey] ?? emptyStoredDreamState();

      if (existing.status === "queued" || existing.status === "running") {
        return;
      }
      // Suppress repeated automatic dreams on unchanged oversize content (including failed attempts or dream's own output).
      if (
        existing.lastInputDigest === inputDigest ||
        existing.lastOutputDigest === inputDigest
      ) {
        return;
      }
      // 10-minute cooldown applies ONLY to subsequent changed over-limit automatic turns.
      if (existing.lastDreamAt !== null && now - existing.lastDreamAt < DREAM_COOLDOWN_MS) {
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
        sourceProjectPath: memoryTarget.scope === "global" ? (sourceProjectPath ?? null) : null,
        lastInputDigest: inputDigest,
        lastDreamAt: now,
      };
      await writeDreamStateFile(data);
      scheduledJob = { jobId, generation };
    });

    if (scheduledJob) {
      const { jobId, generation } = scheduledJob;
      emitTeamChange("dream");
      setImmediate(() => {
        void executeDreamJob({
          paseo,
          target: memoryTarget,
          targetKey: resolved.targetKey,
          jobId,
          generation,
          sourceProjectPath: memoryTarget.scope === "global" ? sourceProjectPath : null,
        });
      });
    }
  }
}

export { ACTIVE_FILE_MAX_BYTES, ACTIVE_FILE_MAX_LINES, buildBoundKnowledgeTarget };
