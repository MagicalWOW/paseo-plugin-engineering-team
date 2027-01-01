import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  JournalChangeSchema,
  KnowledgeTargetSchema,
  type JournalChange,
  type JournalEntry,
  type KnowledgeFile,
  type KnowledgeTarget,
} from "../shared/types";
import {
  MAX_MEMORY_FILE_BYTES,
  SKILL_ROOT_FILENAME,
  assertSafeWalk,
  buildSkillDeleteChanges,
  cleanupSkillDirAfterDelete,
  compareCodeUnits,
  computeSkillRootRevision,
  deleteSafeTextFile,
  getKnowledgeBaseSegments,
  getKnowledgeFileSegments,
  getPluginDataDir,
  hashTargetKey,
  isEnoent,
  isSkillRootFile,
  knowledgeError,
  knowledgeFileKey,
  listTopicIdsInScope,
  maxBytesForKnowledgeFile,
  readSafeTextFile,
  readSkillTreeFiles,
  readVerifiedLeafTextFile,
  resolveKnowledgeTarget,
  sha256Text,
  validateKnowledgeFile,
  writeOperationalFileAtomic,
  writeSafeTextFileAtomic,
  type ResolvedKnowledgeTarget,
} from "./knowledge";
import { emitTeamChange } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];

const MAX_JOURNAL_ENTRIES_PER_TARGET = 200;
const JOURNAL_PAGE_SIZE = 50;
const MAX_TURN_OBSERVATIONS = 64;

export interface StoredJournalChange {
  file: KnowledgeFile;
  before: string | null;
  after: string | null;
}

interface StoredJournalEntry {
  version: 1;
  id: string;
  at: number;
  source: JournalEntry["source"];
  agentId: string | null;
  targetKey: string;
  changes: StoredJournalChange[];
}

interface PendingBatchRecord {
  version: 1;
  batchId: string;
  targetKey: string;
  rootDir: string;
  target: KnowledgeTarget;
  entryId: string | null;
  at: number;
  source: JournalEntry["source"];
  agentId: string | null;
  recordJournal: boolean;
  changes: StoredJournalChange[];
}

const targetLocks = new Map<string, Promise<void>>();
const journalRecoveryByDataDir = new Map<string, Promise<void>>();
const dirtyPendingTargets = new Set<string>();
const journalEntryCountByDir = new Map<string, number>();
let entryCounter = 0;

export async function withTargetLock<T>(
  targetKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = targetLocks.get(targetKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  targetLocks.set(targetKey, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (targetLocks.get(targetKey) === chained) {
      targetLocks.delete(targetKey);
    }
  }
}

export function assertRevisionMatches(
  expected: string | null | undefined,
  current: string | null,
  subject = "",
): void {
  if (expected !== undefined && expected !== current) {
    const label = subject ? ` for ${subject}` : "";
    throw knowledgeError(
      "CONFLICT",
      `Revision mismatch${label}: expected ${expected ?? "null"}, found ${current ?? "null"}.`,
    );
  }
}

function getJournalEntriesDir(targetKey: string): string {
  return path.join(getPluginDataDir(), "journals", hashTargetKey(targetKey), "entries");
}

function getPendingDir(): string {
  return path.join(getPluginDataDir(), "pending");
}

function getPendingBatchPath(targetKey: string, batchId: string): string {
  return path.join(getPendingDir(), `${hashTargetKey(targetKey)}-${batchId}.json`);
}

function nextJournalId(at: number): string {
  entryCounter = (entryCounter + 1) % 1_000_000;
  return `${String(at).padStart(15, "0")}-${String(entryCounter).padStart(6, "0")}-${crypto.randomBytes(4).toString("hex")}`;
}

function isObservedMemoryFile(file: KnowledgeFile): boolean {
  return file.kind !== "skill";
}

function assertWritableResolvedTarget(resolved: ResolvedKnowledgeTarget): void {
  if (resolved.parseError) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Project team configuration is malformed: ${resolved.parseError}`,
    );
  }
  if (!resolved.assigned) {
    const detail =
      resolved.target.scope === "project"
        ? `Engineer "@${resolved.target.engineerSlug}" is not assigned to this project.`
        : `Engineer "@${resolved.target.engineerSlug}" does not exist.`;
    throw knowledgeError("UNASSIGNED", detail);
  }
}

// ============================================================================
// Turn observation & direct disk edit tracking
// ============================================================================

interface ObservedFileSnapshot {
  file: KnowledgeFile;
  text: string;
  revision: string;
}

interface TurnObservationState {
  baseline: Map<string, ObservedFileSnapshot>;
  activeTurns: Map<string, { agentId: string; turnId: string | null }>;
  overlappedTurns: Set<string>;
}

const turnObservations = new Map<string, TurnObservationState>();

function evictIdleTurnObservations(): void {
  if (turnObservations.size <= MAX_TURN_OBSERVATIONS) return;
  for (const [key, state] of turnObservations.entries()) {
    if (turnObservations.size <= MAX_TURN_OBSERVATIONS) break;
    if (state.activeTurns.size === 0) turnObservations.delete(key);
  }
}

function touchTurnObservation(targetKey: string, state: TurnObservationState): void {
  turnObservations.delete(targetKey);
  turnObservations.set(targetKey, state);
  evictIdleTurnObservations();
}

export function dropTargetBaseline(targetKey: string): void {
  turnObservations.delete(targetKey);
}

export function dropTargetBaselinesForEngineer(slug: string): void {
  const normalized = slug.trim().toLowerCase();
  if (!normalized) return;
  const globalKey = `global:${normalized}`;
  const projectSuffix = `:${normalized}`;
  for (const key of Array.from(turnObservations.keys())) {
    if (key === globalKey || (key.startsWith("project:") && key.endsWith(projectSuffix))) {
      turnObservations.delete(key);
    }
  }
}

export function clearAllTurnBaselines(): void {
  turnObservations.clear();
}

export async function pruneAgentTurns(agentId: string): Promise<void> {
  if (!agentId) return;
  const candidateKeys: string[] = [];
  for (const [targetKey, state] of turnObservations.entries()) {
    for (const info of state.activeTurns.values()) {
      if (info.agentId === agentId) {
        candidateKeys.push(targetKey);
        break;
      }
    }
  }

  await Promise.all(
    candidateKeys.map((targetKey) =>
      withTargetLock(targetKey, async () => {
        const state = turnObservations.get(targetKey);
        if (!state) return;
        for (const [turnKey, info] of Array.from(state.activeTurns.entries())) {
          if (info.agentId === agentId) {
            state.activeTurns.delete(turnKey);
            state.overlappedTurns.delete(turnKey);
          }
        }
        evictIdleTurnObservations();
      }),
    ),
  );
}

function advanceTargetBaselineLocked(
  targetKey: string,
  changes: readonly StoredJournalChange[],
): void {
  const state = turnObservations.get(targetKey);
  if (!state) return;

  for (const change of changes) {
    if (!isObservedMemoryFile(change.file)) continue;
    const key = knowledgeFileKey(change.file);
    if (change.after === null) {
      state.baseline.delete(key);
    } else {
      state.baseline.set(key, {
        file: change.file,
        text: change.after,
        revision: sha256Text(change.after),
      });
    }
  }
}

const CORE_MEMORY_SPECS = [
  { kind: "memory", filename: "memory.md" },
  { kind: "decisions", filename: "decisions.md" },
  { kind: "archive", filename: "decisions-archive.md" },
] as const;

async function snapshotObservedMemoryFiles(
  resolved: ResolvedKnowledgeTarget,
  previousBaseline?: ReadonlyMap<string, ObservedFileSnapshot>,
): Promise<Map<string, ObservedFileSnapshot>> {
  const snapshot = new Map<string, ObservedFileSnapshot>();

  let baseWalk: Awaited<ReturnType<typeof assertSafeWalk>>;
  try {
    baseWalk = await assertSafeWalk(
      resolved.rootDir,
      getKnowledgeBaseSegments(resolved.target, "memory"),
      "read",
      "dir",
    );
  } catch (error) {
    console.error(`[paseo-engineers] Failed to inspect memory dir for "${resolved.targetKey}":`, error);
    return previousBaseline ? new Map(previousBaseline) : snapshot;
  }

  if (!baseWalk.exists) {
    return snapshot;
  }

  const [coreResults, topicIds] = await Promise.all([
    Promise.all(
      CORE_MEMORY_SPECS.map(async ({ kind, filename }) => {
        const file: KnowledgeFile = { kind };
        try {
          const text = await readVerifiedLeafTextFile(baseWalk.fullPath, filename, MAX_MEMORY_FILE_BYTES);
          return text !== null ? { key: kind, entry: { file, text, revision: sha256Text(text) } } : null;
        } catch (error) {
          console.error(`[paseo-engineers] Failed to snapshot ${kind} for "${resolved.targetKey}":`, error);
          const prev = previousBaseline?.get(kind);
          return prev ? { key: kind, entry: prev } : null;
        }
      }),
    ),
    listTopicIdsInScope(resolved.rootDir, resolved.target).catch((error) => {
      console.error(`[paseo-engineers] Failed to list topics for "${resolved.targetKey}":`, error);
      return null;
    }),
  ]);

  for (const res of coreResults) {
    if (res) snapshot.set(res.key, res.entry);
  }

  if (topicIds === null) {
    if (previousBaseline) {
      for (const [key, entry] of previousBaseline.entries()) {
        if (entry.file.kind === "topic") snapshot.set(key, entry);
      }
    }
    return snapshot;
  }

  if (topicIds.length > 0) {
    const topicsDir = path.join(baseWalk.fullPath, "memory");
    const topicResults = await Promise.all(
      topicIds.map(async (id) => {
        const file: KnowledgeFile = { kind: "topic", id };
        const key = knowledgeFileKey(file);
        try {
          const text = await readVerifiedLeafTextFile(topicsDir, `${id}.md`, MAX_MEMORY_FILE_BYTES);
          return text !== null ? { key, entry: { file, text, revision: sha256Text(text) } } : null;
        } catch (error) {
          console.error(`[paseo-engineers] Failed to snapshot topic "${id}" for "${resolved.targetKey}":`, error);
          const prev = previousBaseline?.get(key);
          return prev ? { key, entry: prev } : null;
        }
      }),
    );
    for (const res of topicResults) {
      if (res) snapshot.set(res.key, res.entry);
    }
  }

  return snapshot;
}

function diffObservedSnapshots(
  beforeMap: ReadonlyMap<string, ObservedFileSnapshot>,
  afterMap: ReadonlyMap<string, ObservedFileSnapshot>,
): StoredJournalChange[] {
  const sortedKeys = Array.from(new Set([...beforeMap.keys(), ...afterMap.keys()])).sort(compareCodeUnits);
  const changes: StoredJournalChange[] = [];

  for (const key of sortedKeys) {
    const prev = beforeMap.get(key);
    const next = afterMap.get(key);
    if (prev && next && prev.revision === next.revision) continue;
    changes.push({
      file: (next ?? prev)!.file,
      before: prev ? prev.text : null,
      after: next ? next.text : null,
    });
  }
  return changes;
}

export async function observeTurnBeforeForTargets(
  targets: readonly ResolvedKnowledgeTarget[],
  agentId: string,
  turnId: string | null,
): Promise<void> {
  await ensureJournalRecovered();
  const turnKey = `${agentId}:${turnId ?? "no-turn"}`;

  await Promise.all(
    targets
      .filter((resolved) => resolved.memoryEnabled)
      .map((resolved) =>
        withTargetLock(resolved.targetKey, async () => {
          let state = turnObservations.get(resolved.targetKey);
          const current = await snapshotObservedMemoryFiles(resolved, state?.baseline);

          if (!state) {
            state = {
              baseline: current,
              activeTurns: new Map(),
              overlappedTurns: new Set(),
            };
          } else {
            const externalDiffs = diffObservedSnapshots(state.baseline, current);
            if (externalDiffs.length > 0) {
              await commitKnowledgeBatchLocked({
                resolved,
                changes: externalDiffs,
                source: "disk",
                agentId: null,
                recordJournal: true,
                skipDiskWrite: true,
              });
            }
            state.baseline = current;
          }

          if (state.activeTurns.size > 0) {
            for (const existingTurnKey of state.activeTurns.keys()) {
              state.overlappedTurns.add(existingTurnKey);
            }
            state.overlappedTurns.add(turnKey);
          }
          state.activeTurns.set(turnKey, { agentId, turnId });
          touchTurnObservation(resolved.targetKey, state);
        }),
      ),
  );
}

export interface PostTurnMemoryTexts {
  memoryText: string | null;
  decisionsText: string | null;
}

export async function observeTurnAfterForTargets(
  targets: readonly ResolvedKnowledgeTarget[],
  agentId: string,
  turnId: string | null,
): Promise<Map<string, PostTurnMemoryTexts>> {
  await ensureJournalRecovered();
  const turnKey = `${agentId}:${turnId ?? "no-turn"}`;
  const enabledTargets = targets.filter((resolved) => resolved.memoryEnabled);
  const processedKeys = new Set(enabledTargets.map((r) => r.targetKey));
  const postTurnTexts = new Map<string, PostTurnMemoryTexts>();

  await Promise.all(
    enabledTargets.map((resolved) =>
      withTargetLock(resolved.targetKey, async () => {
        const state = turnObservations.get(resolved.targetKey);
        const current = await snapshotObservedMemoryFiles(resolved, state?.baseline);

        postTurnTexts.set(resolved.targetKey, {
          memoryText: current.get("memory")?.text ?? null,
          decisionsText: current.get("decisions")?.text ?? null,
        });

        if (!state) {
          touchTurnObservation(resolved.targetKey, {
            baseline: current,
            activeTurns: new Map(),
            overlappedTurns: new Set(),
          });
          return;
        }

        const diffs = diffObservedSnapshots(state.baseline, current);
        if (diffs.length > 0) {
          const cleanSingleTurn =
            state.activeTurns.size <= 1 &&
            state.activeTurns.has(turnKey) &&
            !state.overlappedTurns.has(turnKey);
          await commitKnowledgeBatchLocked({
            resolved,
            changes: diffs,
            source: cleanSingleTurn ? "agent" : "disk",
            agentId: cleanSingleTurn ? agentId : null,
            recordJournal: true,
            skipDiskWrite: true,
          });
        }

        state.baseline = current;
        state.activeTurns.delete(turnKey);
        state.overlappedTurns.delete(turnKey);
        touchTurnObservation(resolved.targetKey, state);
      }),
    ),
  );

  // Clean up any stale activeTurns entry under lock for targets disabled/muted/unassigned mid-turn.
  const staleTargetKeys: string[] = [];
  for (const [targetKey, state] of turnObservations.entries()) {
    if (!processedKeys.has(targetKey) && (state.activeTurns.has(turnKey) || state.overlappedTurns.has(turnKey))) {
      staleTargetKeys.push(targetKey);
    }
  }
  if (staleTargetKeys.length > 0) {
    await Promise.all(
      staleTargetKeys.map((targetKey) =>
        withTargetLock(targetKey, async () => {
          const state = turnObservations.get(targetKey);
          if (!state) return;
          state.activeTurns.delete(turnKey);
          state.overlappedTurns.delete(turnKey);
          evictIdleTurnObservations();
        }),
      ),
    );
  }

  return postTurnTexts;
}

// ============================================================================
// Staged batch apply + journal persistence + crash recovery
// ============================================================================

function orderChangesForSafeApply(changes: readonly StoredJournalChange[]): StoredJournalChange[] {
  // Writes: SKILL.md BEFORE supporting files. Deletes: supporting files BEFORE SKILL.md.
  const writes: StoredJournalChange[] = [];
  const deletes: StoredJournalChange[] = [];
  for (const change of changes) {
    (change.after === null ? deletes : writes).push(change);
  }

  const cmp = (rootFirst: boolean) => (a: StoredJournalChange, b: StoredJournalChange) => {
    const aRoot = isSkillRootFile(a.file) ? 0 : 1;
    const bRoot = isSkillRootFile(b.file) ? 0 : 1;
    if (aRoot !== bRoot) return rootFirst ? aRoot - bRoot : bRoot - aRoot;
    return compareCodeUnits(knowledgeFileKey(a.file), knowledgeFileKey(b.file));
  };

  writes.sort(cmp(true));
  deletes.sort(cmp(false));
  return [...writes, ...deletes];
}

async function applyChangesToDisk(
  rootDir: string,
  target: KnowledgeTarget,
  changes: readonly StoredJournalChange[],
): Promise<void> {
  const ordered = orderChangesForSafeApply(changes);
  const skillsBaseSegments = ordered.some((c) => c.file.kind === "skill")
    ? getKnowledgeBaseSegments(target, "skills")
    : undefined;
  const deletedSkillIds = new Set<string>();

  for (const change of ordered) {
    const segments = getKnowledgeFileSegments(target, change.file);
    if (change.after === null) {
      await deleteSafeTextFile(
        rootDir,
        segments,
        change.file.kind === "skill" ? skillsBaseSegments : undefined,
      );
      if (isSkillRootFile(change.file)) deletedSkillIds.add(change.file.id);
    } else if (change.before !== change.after) {
      await writeSafeTextFileAtomic(
        rootDir,
        segments,
        change.after,
        maxBytesForKnowledgeFile(change.file),
      );
    }
  }

  for (const skillId of deletedSkillIds) {
    await cleanupSkillDirAfterDelete(rootDir, target, skillId);
  }
}

async function writeJournalEntryFile(entry: StoredJournalEntry): Promise<void> {
  const dir = getJournalEntriesDir(entry.targetKey);
  await writeOperationalFileAtomic(
    path.join(dir, `${entry.id}.json`),
    `${JSON.stringify(entry, null, 2)}\n`,
  );

  const prevCount = journalEntryCountByDir.get(dir);
  if (prevCount !== undefined && prevCount + 1 <= MAX_JOURNAL_ENTRIES_PER_TARGET) {
    journalEntryCountByDir.set(dir, prevCount + 1);
    return;
  }

  try {
    const files = (await fs.readdir(dir))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort(compareCodeUnits);
    if (files.length > MAX_JOURNAL_ENTRIES_PER_TARGET) {
      const toRemove = files.slice(0, files.length - MAX_JOURNAL_ENTRIES_PER_TARGET);
      await Promise.all(toRemove.map((name) => fs.unlink(path.join(dir, name)).catch(() => {})));
      journalEntryCountByDir.set(dir, MAX_JOURNAL_ENTRIES_PER_TARGET);
    } else {
      journalEntryCountByDir.set(dir, files.length);
    }
  } catch {
    // Best-effort pruning.
  }
}

async function recoverSinglePendingFileLocked(fullPath: string): Promise<void> {
  let pending: PendingBatchRecord;
  try {
    pending = JSON.parse(await fs.readFile(fullPath, "utf8")) as PendingBatchRecord;
    const targetParsed = KnowledgeTargetSchema.safeParse(pending?.target);
    if (
      !pending ||
      pending.version !== 1 ||
      typeof pending.targetKey !== "string" ||
      typeof pending.rootDir !== "string" ||
      !targetParsed.success ||
      !Array.isArray(pending.changes) ||
      !pending.changes.every((change) => JournalChangeSchema.safeParse(change).success)
    ) {
      await fs.unlink(fullPath).catch(() => {});
      return;
    }
    pending.target = targetParsed.data;
  } catch (error) {
    if (!isEnoent(error)) await fs.unlink(fullPath).catch(() => {});
    return;
  }

  try {
    let allBefore = true;
    let divergent = false;

    for (const change of pending.changes) {
      const currentText = await readSafeTextFile(
        pending.rootDir,
        getKnowledgeFileSegments(pending.target, change.file),
        maxBytesForKnowledgeFile(change.file),
      );
      const currentRev = currentText === null ? null : sha256Text(currentText);
      const beforeRev = change.before === null ? null : sha256Text(change.before);
      const afterRev = change.after === null ? null : sha256Text(change.after);

      const matchesBefore = currentRev === beforeRev;
      if (!matchesBefore && currentRev !== afterRev) {
        divergent = true;
        break;
      }
      if (!matchesBefore) allBefore = false;
    }

    if (divergent) {
      console.error(
        `[paseo-engineers] Dropping stale pending journal batch "${pending.batchId}" for "${pending.targetKey}" due to divergent disk content.`,
      );
      await fs.unlink(fullPath).catch(() => {});
      return;
    }

    if (allBefore) {
      await fs.unlink(fullPath).catch(() => {});
      return;
    }

    await applyChangesToDisk(pending.rootDir, pending.target, pending.changes);

    if (pending.recordJournal && pending.entryId) {
      const entryPath = path.join(
        getJournalEntriesDir(pending.targetKey),
        `${pending.entryId}.json`,
      );
      try {
        await fs.access(entryPath);
      } catch (error) {
        if (isEnoent(error)) {
          await writeJournalEntryFile({
            version: 1,
            id: pending.entryId,
            at: pending.at,
            source: pending.source,
            agentId: pending.agentId,
            targetKey: pending.targetKey,
            changes: pending.changes,
          });
        }
      }
    }

    await fs.unlink(fullPath).catch(() => {});
  } catch (error) {
    console.error(
      `[paseo-engineers] Failed to recover pending journal batch "${pending.batchId}":`,
      error,
    );
  }
}

async function recoverPendingForTargetLocked(targetKey: string): Promise<void> {
  const pendingDir = getPendingDir();
  const targetHash = hashTargetKey(targetKey);
  let files: string[];
  try {
    files = await fs.readdir(pendingDir);
  } catch {
    return;
  }

  const matching = files
    .filter(
      (name) =>
        !name.startsWith(".") &&
        name.endsWith(".json") &&
        (name === `${targetHash}.json` || name.startsWith(`${targetHash}-`)),
    )
    .sort(compareCodeUnits);

  for (const filename of matching) {
    await recoverSinglePendingFileLocked(path.join(pendingDir, filename));
  }
  dirtyPendingTargets.delete(`${getPluginDataDir()}::${targetKey}`);
}

export async function commitKnowledgeBatchLocked(input: {
  resolved: ResolvedKnowledgeTarget;
  changes: StoredJournalChange[];
  source: JournalEntry["source"];
  agentId: string | null;
  recordJournal: boolean;
  skipDiskWrite?: boolean;
}): Promise<{ journalId: string | null }> {
  const { resolved, changes, source, agentId, recordJournal, skipDiskWrite } = input;
  if (changes.length === 0) return { journalId: null };

  const at = Date.now();
  const entryId = recordJournal ? nextJournalId(at) : null;
  const batchId = crypto.randomBytes(8).toString("hex");
  const pendingPath = getPendingBatchPath(resolved.targetKey, batchId);
  const dirtyKey = `${getPluginDataDir()}::${resolved.targetKey}`;

  if (!skipDiskWrite) {
    if (dirtyPendingTargets.has(dirtyKey)) {
      await recoverPendingForTargetLocked(resolved.targetKey);
    }

    const pending: PendingBatchRecord = {
      version: 1,
      batchId,
      targetKey: resolved.targetKey,
      rootDir: resolved.rootDir,
      target: resolved.target,
      entryId,
      at,
      source,
      agentId,
      recordJournal,
      changes,
    };
    await writeOperationalFileAtomic(pendingPath, `${JSON.stringify(pending, null, 2)}\n`);
    try {
      await applyChangesToDisk(resolved.rootDir, resolved.target, changes);
    } catch (error) {
      dirtyPendingTargets.add(dirtyKey);
      throw error;
    }
  }

  if (recordJournal && entryId) {
    try {
      await writeJournalEntryFile({
        version: 1,
        id: entryId,
        at,
        source,
        agentId,
        targetKey: resolved.targetKey,
        changes,
      });
    } catch (error) {
      if (!skipDiskWrite) dirtyPendingTargets.add(dirtyKey);
      throw error;
    }
  }

  if (!skipDiskWrite) {
    advanceTargetBaselineLocked(resolved.targetKey, changes);
    await fs.unlink(pendingPath).catch(() => {});
  }

  emitTeamChange("knowledge");
  return { journalId: entryId };
}

async function runRecoverAllPendingJournalBatches(): Promise<void> {
  const dataDir = getPluginDataDir();
  const pendingDir = getPendingDir();
  let files: string[];
  try {
    files = await fs.readdir(pendingDir);
  } catch (error) {
    if (!isEnoent(error)) {
      console.error(`[paseo-engineers] Failed to read pending journal directory:`, error);
    }
    return;
  }

  for (const filename of files.sort(compareCodeUnits)) {
    if (!filename.endsWith(".json") || filename.startsWith(".")) continue;
    const fullPath = path.join(pendingDir, filename);
    let targetKey: string | null = null;
    try {
      const parsed = JSON.parse(await fs.readFile(fullPath, "utf8")) as Partial<PendingBatchRecord>;
      if (parsed?.version === 1 && typeof parsed.targetKey === "string") {
        targetKey = parsed.targetKey;
      } else {
        await fs.unlink(fullPath).catch(() => {});
        continue;
      }
    } catch (error) {
      if (!isEnoent(error)) await fs.unlink(fullPath).catch(() => {});
      continue;
    }

    await withTargetLock(targetKey, async () => {
      await recoverSinglePendingFileLocked(fullPath);
    });
  }

  const prefix = `${dataDir}::`;
  for (const key of Array.from(dirtyPendingTargets)) {
    if (key.startsWith(prefix)) dirtyPendingTargets.delete(key);
  }
}

export async function recoverPendingJournalBatches(): Promise<void> {
  const dataDir = getPluginDataDir();
  const promise = runRecoverAllPendingJournalBatches();
  journalRecoveryByDataDir.set(dataDir, promise);
  await promise;
}

export async function ensureJournalRecovered(): Promise<void> {
  const dataDir = getPluginDataDir();
  let promise = journalRecoveryByDataDir.get(dataDir);
  if (!promise) {
    promise = runRecoverAllPendingJournalBatches();
    journalRecoveryByDataDir.set(dataDir, promise);
  }
  await promise;
}

// ============================================================================
// Journal queries & undo
// ============================================================================

async function readStoredJournalEntry(
  targetKey: string,
  id: string,
): Promise<StoredJournalEntry | null> {
  if (
    !id ||
    id.includes("/") ||
    id.includes("\\") ||
    id.includes("..") ||
    id.startsWith(".") ||
    /[\x00-\x1f\x7f]/.test(id)
  ) {
    throw knowledgeError("INVALID", `Invalid journal entry id "${id}".`);
  }
  try {
    const parsed = JSON.parse(
      await fs.readFile(path.join(getJournalEntriesDir(targetKey), `${id}.json`), "utf8"),
    ) as StoredJournalEntry;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.id !== "string" ||
      typeof parsed.at !== "number" ||
      !Array.isArray(parsed.changes)
    ) {
      return null;
    }
    return parsed;
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

async function computeCanUndo(
  resolved: ResolvedKnowledgeTarget,
  entry: StoredJournalEntry,
  revisionCache?: Map<string, string | null>,
  skillTreeCache?: Map<string, Map<string, string>>,
): Promise<boolean> {
  if (entry.changes.length === 0) return false;

  async function getSkillTree(skillId: string): Promise<Map<string, string> | null> {
    if (skillTreeCache?.has(skillId)) return skillTreeCache.get(skillId)!;
    try {
      const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, skillId);
      skillTreeCache?.set(skillId, tree);
      return tree;
    } catch {
      return null;
    }
  }

  const coveredPathsBySkill = new Map<string, Set<string>>();
  const recreatedRootsBySkill = new Set<string>();
  for (const change of entry.changes) {
    if (change.file.kind === "skill") {
      let set = coveredPathsBySkill.get(change.file.id);
      if (!set) {
        set = new Set<string>();
        coveredPathsBySkill.set(change.file.id, set);
      }
      set.add(change.file.path);
      if (isSkillRootFile(change.file) && change.before !== null && change.after === null) {
        recreatedRootsBySkill.add(change.file.id);
      }
    }
  }

  for (const change of entry.changes) {
    const key = knowledgeFileKey(change.file);
    let currentRev: string | null;
    if (revisionCache?.has(key)) {
      currentRev = revisionCache.get(key) ?? null;
    } else {
      try {
        const text = await readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, change.file),
          maxBytesForKnowledgeFile(change.file),
        );
        currentRev = text === null ? null : sha256Text(text);
      } catch {
        return false;
      }
      revisionCache?.set(key, currentRev);
    }

    const expectedAfterRev = change.after === null ? null : sha256Text(change.after);
    if (currentRev !== expectedAfterRev) return false;

    if (isSkillRootFile(change.file)) {
      const tree = await getSkillTree(change.file.id);
      if (!tree) return false;
      if (change.after === null) {
        if (tree.size > 0) return false;
      } else if (change.before === null) {
        const covered = coveredPathsBySkill.get(change.file.id) ?? new Set<string>();
        for (const relPath of tree.keys()) {
          if (!covered.has(relPath)) return false;
        }
      }
    } else if (change.file.kind === "skill" && change.before !== null && change.after === null) {
      if (!recreatedRootsBySkill.has(change.file.id)) {
        const tree = await getSkillTree(change.file.id);
        if (!tree || !tree.has(SKILL_ROOT_FILENAME)) return false;
      }
    }
  }

  return true;
}

function toWireJournalEntry(entry: StoredJournalEntry, canUndo: boolean): JournalEntry {
  return {
    id: entry.id,
    at: entry.at,
    source: entry.source,
    agentId: entry.agentId,
    files: entry.changes.map((c) => c.file),
    canUndo,
  };
}

export async function listJournalEntries(
  paseo: PaseoApi,
  rawTarget: KnowledgeTarget,
  cursor?: string,
): Promise<{ entries: JournalEntry[]; nextCursor: string | null }> {
  await ensureJournalRecovered();
  const resolved = await resolveKnowledgeTarget(paseo, rawTarget);
  const dir = getJournalEntriesDir(resolved.targetKey);

  let filenames: string[];
  try {
    filenames = (await fs.readdir(dir))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort(compareCodeUnits)
      .reverse();
  } catch (error) {
    if (isEnoent(error)) return { entries: [], nextCursor: null };
    throw error;
  }

  let startIndex = 0;
  if (cursor) {
    const idx = filenames.findIndex((name) => name.slice(0, -5) === cursor);
    if (idx === -1) throw knowledgeError("INVALID", `Invalid journal cursor "${cursor}".`);
    startIndex = idx + 1;
  }

  const pageFilenames = filenames.slice(startIndex, startIndex + JOURNAL_PAGE_SIZE);
  const hasMore = startIndex + JOURNAL_PAGE_SIZE < filenames.length;

  const loaded = await Promise.all(
    pageFilenames.map(async (filename) => {
      try {
        return await readStoredJournalEntry(resolved.targetKey, filename.slice(0, -5));
      } catch (error) {
        console.error(
          `[paseo-engineers] Skipping corrupt journal entry "${filename}" for "${resolved.targetKey}":`,
          error,
        );
        return null;
      }
    }),
  );

  const revisionCache = new Map<string, string | null>();
  const skillTreeCache = new Map<string, Map<string, string>>();
  const entries: JournalEntry[] = [];
  for (const stored of loaded) {
    if (!stored) continue;
    const canUndo = await computeCanUndo(resolved, stored, revisionCache, skillTreeCache);
    entries.push(toWireJournalEntry(stored, canUndo));
  }

  const nextCursor =
    hasMore && pageFilenames.length > 0
      ? pageFilenames[pageFilenames.length - 1]!.slice(0, -5)
      : null;

  return { entries, nextCursor };
}

export async function getJournalEntry(
  paseo: PaseoApi,
  rawTarget: KnowledgeTarget,
  id: string,
): Promise<{ entry: JournalEntry; changes: JournalChange[] }> {
  await ensureJournalRecovered();
  const resolved = await resolveKnowledgeTarget(paseo, rawTarget);
  const stored = await readStoredJournalEntry(resolved.targetKey, id);
  if (!stored) throw knowledgeError("INVALID", `Journal entry "${id}" not found.`);
  const canUndo = await computeCanUndo(resolved, stored);
  return {
    entry: toWireJournalEntry(stored, canUndo),
    changes: stored.changes,
  };
}

export async function undoJournalEntry(
  paseo: PaseoApi,
  rawTarget: KnowledgeTarget,
  id: string,
): Promise<{ journalId: string | null }> {
  await ensureJournalRecovered();
  const resolved = await resolveKnowledgeTarget(paseo, rawTarget);
  assertWritableResolvedTarget(resolved);

  return withTargetLock(resolved.targetKey, async () => {
    const stored = await readStoredJournalEntry(resolved.targetKey, id);
    if (!stored) throw knowledgeError("INVALID", `Journal entry "${id}" not found.`);

    if (!(await computeCanUndo(resolved, stored))) {
      throw knowledgeError(
        "CONFLICT",
        `Cannot undo journal entry "${id}" because one or more affected files have changed on disk.`,
      );
    }

    const hasSkillChange = stored.changes.some((c) => c.file.kind === "skill");
    const hasMemoryChange = stored.changes.some((c) => c.file.kind !== "skill");
    const recordJournal =
      hasSkillChange && !hasMemoryChange
        ? resolved.skillsEnabled
        : hasMemoryChange && !hasSkillChange
          ? resolved.memoryEnabled
          : resolved.memoryEnabled || resolved.skillsEnabled;

    return commitKnowledgeBatchLocked({
      resolved,
      changes: stored.changes.map((c) => ({ file: c.file, before: c.after, after: c.before })),
      source: "undo",
      agentId: null,
      recordJournal,
    });
  });
}

// ============================================================================
// UI Knowledge RPC mutation handlers (write, delete)
// ============================================================================

async function prepareUiKnowledgeMutation(
  paseo: PaseoApi,
  target: KnowledgeTarget,
  file: KnowledgeFile,
  textToWrite?: string,
): Promise<{ resolved: ResolvedKnowledgeTarget; maxBytes: number; recordJournal: boolean }> {
  await ensureJournalRecovered();
  const resolved = await resolveKnowledgeTarget(paseo, target);
  validateKnowledgeFile(file);

  const maxBytes = maxBytesForKnowledgeFile(file);
  if (textToWrite !== undefined) {
    const nextBytes = Buffer.byteLength(textToWrite, "utf8");
    if (nextBytes > maxBytes) {
      throw knowledgeError(
        "INVALID",
        `Content exceeds maximum allowed size (${nextBytes} > ${maxBytes} bytes).`,
      );
    }
  }

  // Validate filesystem path safety (symlinks/non-regular files) before assignment check.
  await assertSafeWalk(resolved.rootDir, getKnowledgeFileSegments(resolved.target, file), "read", "file");
  assertWritableResolvedTarget(resolved);

  return {
    resolved,
    maxBytes,
    recordJournal: file.kind === "skill" ? resolved.skillsEnabled : resolved.memoryEnabled,
  };
}

export async function writeKnowledgeFileUi(
  paseo: PaseoApi,
  input: {
    target: KnowledgeTarget;
    file: KnowledgeFile;
    expectedRevision: string | null;
    text: string;
  },
): Promise<{ revision: string | null; journalId: string | null }> {
  const { resolved, maxBytes, recordJournal } = await prepareUiKnowledgeMutation(
    paseo,
    input.target,
    input.file,
    input.text,
  );

  return withTargetLock(resolved.targetKey, async () => {
    if (isSkillRootFile(input.file)) {
      const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, input.file.id);
      const currentRevision = computeSkillRootRevision(tree);
      assertRevisionMatches(input.expectedRevision, currentRevision, `skill "${input.file.id}"`);

      const beforeText = tree.get(SKILL_ROOT_FILENAME) ?? null;
      if (beforeText === input.text) return { revision: currentRevision, journalId: null };

      const { journalId } = await commitKnowledgeBatchLocked({
        resolved,
        changes: [{ file: input.file, before: beforeText, after: input.text }],
        source: "ui",
        agentId: null,
        recordJournal,
      });

      const updatedTree = new Map(tree);
      updatedTree.set(SKILL_ROOT_FILENAME, input.text);
      return { revision: computeSkillRootRevision(updatedTree), journalId };
    }

    if (input.file.kind === "skill") {
      const skillMdText = await readSafeTextFile(
        resolved.rootDir,
        getKnowledgeFileSegments(resolved.target, {
          kind: "skill",
          id: input.file.id,
          path: SKILL_ROOT_FILENAME,
        }),
        maxBytes,
      );
      if (skillMdText === null) {
        throw knowledgeError(
          "INVALID",
          `Cannot write "${input.file.path}" because skill "${input.file.id}" does not have a SKILL.md yet.`,
        );
      }
    }

    const beforeText = await readSafeTextFile(
      resolved.rootDir,
      getKnowledgeFileSegments(resolved.target, input.file),
      maxBytes,
    );
    const currentRevision = beforeText === null ? null : sha256Text(beforeText);
    assertRevisionMatches(input.expectedRevision, currentRevision);
    if (beforeText === input.text) return { revision: currentRevision, journalId: null };

    const { journalId } = await commitKnowledgeBatchLocked({
      resolved,
      changes: [{ file: input.file, before: beforeText, after: input.text }],
      source: "ui",
      agentId: null,
      recordJournal,
    });
    return { revision: sha256Text(input.text), journalId };
  });
}

export async function deleteKnowledgeFileUi(
  paseo: PaseoApi,
  input: {
    target: KnowledgeTarget;
    file: KnowledgeFile;
    expectedRevision: string | null;
  },
): Promise<{ revision: string | null; journalId: string | null }> {
  const { resolved, maxBytes, recordJournal } = await prepareUiKnowledgeMutation(
    paseo,
    input.target,
    input.file,
  );

  return withTargetLock(resolved.targetKey, async () => {
    if (isSkillRootFile(input.file)) {
      const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, input.file.id);
      const currentRevision = computeSkillRootRevision(tree);
      assertRevisionMatches(input.expectedRevision, currentRevision, `skill "${input.file.id}"`);
      if (tree.size === 0) return { revision: null, journalId: null };

      const { journalId } = await commitKnowledgeBatchLocked({
        resolved,
        changes: buildSkillDeleteChanges(input.file.id, tree),
        source: "ui",
        agentId: null,
        recordJournal,
      });
      return { revision: null, journalId };
    }

    const beforeText = await readSafeTextFile(
      resolved.rootDir,
      getKnowledgeFileSegments(resolved.target, input.file),
      maxBytes,
    );
    const currentRevision = beforeText === null ? null : sha256Text(beforeText);
    assertRevisionMatches(input.expectedRevision, currentRevision);
    if (beforeText === null) return { revision: null, journalId: null };

    const { journalId } = await commitKnowledgeBatchLocked({
      resolved,
      changes: [{ file: input.file, before: beforeText, after: null }],
      source: "ui",
      agentId: null,
      recordJournal,
    });
    return { revision: null, journalId };
  });
}
