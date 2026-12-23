import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type {
  JournalChange,
  JournalEntry,
  KnowledgeFile,
  KnowledgeTarget,
} from "../shared/types";
import {
  MAX_MEMORY_FILE_BYTES,
  SKILL_ROOT_FILENAME,
  assertSafeWalk,
  buildBoundKnowledgeTarget,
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
  readSharedSkillsState,
  readSkillTreeFiles,
  resolveKnowledgeTarget,
  sha256Text,
  validateKnowledgeFile,
  validateSkillId,
  writeOperationalFileAtomic,
  writeSafeTextFileAtomic,
  writeSharedSkillsState,
  type ResolvedKnowledgeTarget,
  type SharedSkillsState,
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
  beforeEnabled?: boolean;
  afterEnabled?: boolean;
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

// Per-target serialization locks.
const targetLocks = new Map<string, Promise<void>>();
let entryCounter = 0;

// Memoized startup recovery promises keyed by plugin data directory.
const journalRecoveryByDataDir = new Map<string, Promise<void>>();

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
  return (
    file.kind === "memory" ||
    file.kind === "decisions" ||
    file.kind === "archive" ||
    file.kind === "topic"
  );
}

function assertWritableResolvedTarget(resolved: ResolvedKnowledgeTarget): void {
  if (resolved.parseError) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Project team configuration is malformed: ${resolved.parseError}`,
    );
  }
  if (!resolved.assigned) {
    if (resolved.target.scope === "project") {
      throw knowledgeError(
        "UNASSIGNED",
        `Engineer "@${resolved.target.engineerSlug}" is not assigned to this project.`,
      );
    }
    if (resolved.target.scope === "global") {
      throw knowledgeError(
        "UNASSIGNED",
        `Engineer "@${resolved.target.engineerSlug}" does not exist.`,
      );
    }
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

function touchTurnObservation(targetKey: string, state: TurnObservationState): void {
  turnObservations.delete(targetKey);
  turnObservations.set(targetKey, state);
  evictIdleTurnObservations();
}

function evictIdleTurnObservations(): void {
  if (turnObservations.size <= MAX_TURN_OBSERVATIONS) return;
  for (const [key, state] of turnObservations.entries()) {
    if (turnObservations.size <= MAX_TURN_OBSERVATIONS) break;
    if (state.activeTurns.size === 0) {
      turnObservations.delete(key);
    }
  }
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

  for (const targetKey of candidateKeys) {
    await withTargetLock(targetKey, async () => {
      const state = turnObservations.get(targetKey);
      if (!state) return;
      for (const [turnKey, info] of Array.from(state.activeTurns.entries())) {
        if (info.agentId === agentId) {
          state.activeTurns.delete(turnKey);
          state.overlappedTurns.delete(turnKey);
        }
      }
      evictIdleTurnObservations();
    });
  }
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

async function snapshotObservedMemoryFiles(
  resolved: ResolvedKnowledgeTarget,
  previousBaseline?: ReadonlyMap<string, ObservedFileSnapshot>,
): Promise<Map<string, ObservedFileSnapshot>> {
  const snapshot = new Map<string, ObservedFileSnapshot>();
  if (resolved.target.scope === "shared") {
    return snapshot;
  }

  for (const kind of ["memory", "decisions", "archive"] as const) {
    const file: KnowledgeFile = { kind };
    const key = knowledgeFileKey(file);
    try {
      const text = await readSafeTextFile(
        resolved.rootDir,
        getKnowledgeFileSegments(resolved.target, file),
        MAX_MEMORY_FILE_BYTES,
      );
      if (text !== null) {
        snapshot.set(key, {
          file,
          text,
          revision: sha256Text(text),
        });
      }
    } catch (error) {
      // Carry forward prior baseline entry on non-ENOENT read errors so transient errors never log phantom deletes.
      console.error(
        `[paseo-engineers] Failed to snapshot ${kind} for "${resolved.targetKey}":`,
        error,
      );
      const prev = previousBaseline?.get(key);
      if (prev) {
        snapshot.set(key, prev);
      }
    }
  }

  let topicIds: string[] | null = null;
  try {
    topicIds = await listTopicIdsInScope(resolved.rootDir, resolved.target);
  } catch (error) {
    console.error(
      `[paseo-engineers] Failed to list topics for "${resolved.targetKey}":`,
      error,
    );
    if (previousBaseline) {
      for (const [key, entry] of previousBaseline.entries()) {
        if (entry.file.kind === "topic") {
          snapshot.set(key, entry);
        }
      }
    }
  }

  if (topicIds !== null) {
    for (const id of topicIds) {
      const file: KnowledgeFile = { kind: "topic", id };
      const key = knowledgeFileKey(file);
      try {
        const text = await readSafeTextFile(
          resolved.rootDir,
          getKnowledgeFileSegments(resolved.target, file),
          MAX_MEMORY_FILE_BYTES,
        );
        if (text !== null) {
          snapshot.set(key, {
            file,
            text,
            revision: sha256Text(text),
          });
        }
      } catch (error) {
        console.error(
          `[paseo-engineers] Failed to snapshot topic "${id}" for "${resolved.targetKey}":`,
          error,
        );
        const prev = previousBaseline?.get(key);
        if (prev) {
          snapshot.set(key, prev);
        }
      }
    }
  }

  return snapshot;
}

function diffObservedSnapshots(
  beforeMap: ReadonlyMap<string, ObservedFileSnapshot>,
  afterMap: ReadonlyMap<string, ObservedFileSnapshot>,
): StoredJournalChange[] {
  const allKeys = new Set<string>([...beforeMap.keys(), ...afterMap.keys()]);
  const sortedKeys = Array.from(allKeys).sort(compareCodeUnits);
  const changes: StoredJournalChange[] = [];

  for (const key of sortedKeys) {
    const prev = beforeMap.get(key);
    const next = afterMap.get(key);
    if (prev && next && prev.revision === next.revision) {
      continue;
    }
    const file = (next ?? prev)!.file;
    changes.push({
      file,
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

  for (const resolved of targets) {
    if (!resolved.memoryEnabled || resolved.target.scope === "shared") continue;

    await withTargetLock(resolved.targetKey, async () => {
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
    });
  }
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
  const processedKeys = new Set<string>();
  const postTurnTexts = new Map<string, PostTurnMemoryTexts>();

  for (const resolved of targets) {
    if (!resolved.memoryEnabled || resolved.target.scope === "shared") continue;
    processedKeys.add(resolved.targetKey);

    await withTargetLock(resolved.targetKey, async () => {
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
    });
  }

  // Clean up any stale activeTurns entry under lock for targets disabled/muted/unassigned mid-turn.
  const staleTargetKeys: string[] = [];
  for (const [targetKey, state] of turnObservations.entries()) {
    if (processedKeys.has(targetKey)) continue;
    if (state.activeTurns.has(turnKey) || state.overlappedTurns.has(turnKey)) {
      staleTargetKeys.push(targetKey);
    }
  }
  for (const targetKey of staleTargetKeys) {
    await withTargetLock(targetKey, async () => {
      const state = turnObservations.get(targetKey);
      if (!state) return;
      state.activeTurns.delete(turnKey);
      state.overlappedTurns.delete(turnKey);
      evictIdleTurnObservations();
    });
  }

  return postTurnTexts;
}

// ============================================================================
// Staged batch apply + journal persistence + crash recovery
// ============================================================================

function orderChangesForSafeApply(
  changes: readonly StoredJournalChange[],
): StoredJournalChange[] {
  // Creates/writes: write SKILL.md BEFORE supporting files.
  // Deletes: delete supporting files BEFORE SKILL.md (so a partial crash never leaves orphan files without SKILL.md).
  const writes: StoredJournalChange[] = [];
  const deletes: StoredJournalChange[] = [];
  for (const change of changes) {
    if (change.after === null) {
      deletes.push(change);
    } else {
      writes.push(change);
    }
  }

  writes.sort((a, b) => {
    const aRoot = isSkillRootFile(a.file) ? 0 : 1;
    const bRoot = isSkillRootFile(b.file) ? 0 : 1;
    if (aRoot !== bRoot) return aRoot - bRoot;
    return compareCodeUnits(knowledgeFileKey(a.file), knowledgeFileKey(b.file));
  });

  deletes.sort((a, b) => {
    const aRoot = isSkillRootFile(a.file) ? 1 : 0;
    const bRoot = isSkillRootFile(b.file) ? 1 : 0;
    if (aRoot !== bRoot) return aRoot - bRoot;
    return compareCodeUnits(knowledgeFileKey(a.file), knowledgeFileKey(b.file));
  });

  return [...writes, ...deletes];
}

async function applyChangesToDisk(
  rootDir: string,
  target: KnowledgeTarget,
  changes: readonly StoredJournalChange[],
): Promise<void> {
  const ordered = orderChangesForSafeApply(changes);
  const skillsBaseSegments =
    target.scope === "shared" || ordered.some((c) => c.file.kind === "skill")
      ? getKnowledgeBaseSegments(target, "skills")
      : undefined;

  const deletedSkillIds = new Set<string>();
  const sharedEnabledUpdates = new Map<string, boolean | null>();

  for (const change of ordered) {
    const segments = getKnowledgeFileSegments(target, change.file);
    if (change.after === null) {
      await deleteSafeTextFile(
        rootDir,
        segments,
        change.file.kind === "skill" ? skillsBaseSegments : undefined,
      );
      if (isSkillRootFile(change.file)) {
        deletedSkillIds.add(change.file.id);
        if (target.scope === "shared") {
          sharedEnabledUpdates.set(change.file.id, null);
        }
      }
    } else {
      const shouldWrite = change.before !== change.after;
      if (shouldWrite) {
        await writeSafeTextFileAtomic(
          rootDir,
          segments,
          change.after,
          maxBytesForKnowledgeFile(change.file),
        );
      }
      if (
        target.scope === "shared" &&
        isSkillRootFile(change.file) &&
        change.afterEnabled !== undefined
      ) {
        sharedEnabledUpdates.set(change.file.id, change.afterEnabled);
      }
    }
  }

  for (const skillId of deletedSkillIds) {
    await cleanupSkillDirAfterDelete(rootDir, target, skillId);
  }

  if (target.scope === "shared" && sharedEnabledUpdates.size > 0) {
    const sharedState = await readSharedSkillsState();
    let changed = false;
    for (const [skillId, nextVal] of sharedEnabledUpdates.entries()) {
      if (nextVal === null) {
        if (skillId in sharedState.enabled) {
          delete sharedState.enabled[skillId];
          changed = true;
        }
      } else if (sharedState.enabled[skillId] !== nextVal) {
        sharedState.enabled[skillId] = nextVal;
        changed = true;
      }
    }
    if (changed) {
      await writeSharedSkillsState(sharedState);
    }
  }
}

async function writeJournalEntryFile(entry: StoredJournalEntry): Promise<void> {
  const dir = getJournalEntriesDir(entry.targetKey);
  const filePath = path.join(dir, `${entry.id}.json`);
  await writeOperationalFileAtomic(filePath, `${JSON.stringify(entry, null, 2)}\n`);

  // Prune old entries beyond retention limit.
  try {
    const files = (await fs.readdir(dir))
      .filter((name) => name.endsWith(".json") && !name.startsWith("."))
      .sort(compareCodeUnits);
    if (files.length > MAX_JOURNAL_ENTRIES_PER_TARGET) {
      const toRemove = files.slice(0, files.length - MAX_JOURNAL_ENTRIES_PER_TARGET);
      await Promise.all(
        toRemove.map((name) => fs.unlink(path.join(dir, name)).catch(() => {})),
      );
    }
  } catch {
    // Best-effort pruning.
  }
}

async function recoverSinglePendingFileLocked(fullPath: string): Promise<void> {
  let pending: PendingBatchRecord;
  try {
    const raw = await fs.readFile(fullPath, "utf8");
    pending = JSON.parse(raw) as PendingBatchRecord;
    if (
      !pending ||
      pending.version !== 1 ||
      typeof pending.targetKey !== "string" ||
      !Array.isArray(pending.changes)
    ) {
      await fs.unlink(fullPath).catch(() => {});
      return;
    }
  } catch (error) {
    if (!isEnoent(error)) {
      await fs.unlink(fullPath).catch(() => {});
    }
    return;
  }

  try {
    const sharedState =
      pending.target.scope === "shared" ? await readSharedSkillsState() : null;

    let allBefore = true;
    let divergent = false;

    for (const change of pending.changes) {
      const segments = getKnowledgeFileSegments(pending.target, change.file);
      const currentText = await readSafeTextFile(
        pending.rootDir,
        segments,
        maxBytesForKnowledgeFile(change.file),
      );
      const currentRev = currentText === null ? null : sha256Text(currentText);
      const beforeRev = change.before === null ? null : sha256Text(change.before);
      const afterRev = change.after === null ? null : sha256Text(change.after);

      const matchesBefore = currentRev === beforeRev;
      const matchesAfter = currentRev === afterRev;

      if (!matchesBefore && !matchesAfter) {
        divergent = true;
        break;
      }
      if (!matchesBefore) {
        allBefore = false;
      }

      if (
        pending.target.scope === "shared" &&
        isSkillRootFile(change.file) &&
        sharedState &&
        (change.beforeEnabled !== undefined || change.afterEnabled !== undefined)
      ) {
        const currentEnabled = Boolean(sharedState.enabled[change.file.id] === true);
        const expectedBefore = change.beforeEnabled ?? false;
        const expectedAfter = change.afterEnabled ?? false;
        if (currentEnabled !== expectedBefore && currentEnabled !== expectedAfter) {
          divergent = true;
          break;
        }
        if (currentEnabled !== expectedBefore) {
          allBefore = false;
        }
      }
    }

    if (divergent) {
      console.error(
        `[paseo-engineers] Dropping stale pending journal batch "${pending.batchId}" for "${pending.targetKey}" due to divergent disk content.`,
      );
      await fs.unlink(fullPath).catch(() => {});
      return;
    }

    if (allBefore) {
      // Crash occurred before any mutation touched disk.
      await fs.unlink(fullPath).catch(() => {});
      return;
    }

    // Partial or completed apply without finalization: finish applying remaining changes.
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
  } catch (error) {
    if (isEnoent(error)) return;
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
  if (changes.length === 0) {
    return { journalId: null };
  }

  const at = Date.now();
  const entryId = recordJournal ? nextJournalId(at) : null;
  const batchId = crypto.randomBytes(8).toString("hex");
  const pendingPath = getPendingBatchPath(resolved.targetKey, batchId);

  if (!skipDiskWrite) {
    // Recover any leftover pending batch for this target before staging a new one.
    await recoverPendingForTargetLocked(resolved.targetKey);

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
    await applyChangesToDisk(resolved.rootDir, resolved.target, changes);
  }

  if (recordJournal && entryId) {
    const storedEntry: StoredJournalEntry = {
      version: 1,
      id: entryId,
      at,
      source,
      agentId,
      targetKey: resolved.targetKey,
      changes,
    };
    await writeJournalEntryFile(storedEntry);
  }

  if (!skipDiskWrite) {
    advanceTargetBaselineLocked(resolved.targetKey, changes);
    await fs.unlink(pendingPath).catch(() => {});
  }

  emitTeamChange("knowledge");
  return { journalId: entryId };
}

async function runRecoverAllPendingJournalBatches(): Promise<void> {
  const pendingDir = getPendingDir();
  let files: string[];
  try {
    files = await fs.readdir(pendingDir);
  } catch (error) {
    if (isEnoent(error)) {
      return;
    }
    console.error(`[paseo-engineers] Failed to read pending journal directory:`, error);
    return;
  }

  for (const filename of files.sort(compareCodeUnits)) {
    if (!filename.endsWith(".json") || filename.startsWith(".")) continue;
    const fullPath = path.join(pendingDir, filename);
    let targetKey: string | null = null;
    try {
      const raw = await fs.readFile(fullPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PendingBatchRecord>;
      if (parsed && parsed.version === 1 && typeof parsed.targetKey === "string") {
        targetKey = parsed.targetKey;
      } else {
        await fs.unlink(fullPath).catch(() => {});
        continue;
      }
    } catch (error) {
      if (!isEnoent(error)) {
        await fs.unlink(fullPath).catch(() => {});
      }
      continue;
    }

    await withTargetLock(targetKey, async () => {
      await recoverSinglePendingFileLocked(fullPath);
    });
  }
}

/**
 * Run pending journal batch recovery (also updates the memoized startup recovery
 * promise for the active data directory so live operations wait for it).
 */
export async function recoverPendingJournalBatches(): Promise<void> {
  const dataDir = getPluginDataDir();
  const promise = runRecoverAllPendingJournalBatches();
  journalRecoveryByDataDir.set(dataDir, promise);
  await promise;
}

/** Ensure startup pending-batch recovery has completed for the active plugin data dir. */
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
  const filePath = path.join(getJournalEntriesDir(targetKey), `${id}.json`);
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as StoredJournalEntry;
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
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
}

async function computeCanUndo(
  resolved: ResolvedKnowledgeTarget,
  entry: StoredJournalEntry,
  revisionCache?: Map<string, string | null>,
  sharedStateCache?: { value: SharedSkillsState | null },
  skillTreeCache?: Map<string, Map<string, string>>,
): Promise<boolean> {
  if (entry.changes.length === 0) {
    return false;
  }

  let sharedState: SharedSkillsState | null = null;
  if (resolved.target.scope === "shared") {
    if (sharedStateCache) {
      if (!sharedStateCache.value) {
        sharedStateCache.value = await readSharedSkillsState();
      }
      sharedState = sharedStateCache.value;
    } else {
      sharedState = await readSharedSkillsState();
    }
  }

  async function getSkillTree(skillId: string): Promise<Map<string, string> | null> {
    if (skillTreeCache && skillTreeCache.has(skillId)) {
      return skillTreeCache.get(skillId)!;
    }
    try {
      const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, skillId);
      skillTreeCache?.set(skillId, tree);
      return tree;
    } catch {
      return null;
    }
  }

  // Index files covered by this entry per skill id.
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
      // Undoing a SKILL.md deletion (before !== null && after === null) recreates SKILL.md.
      if (isSkillRootFile(change.file) && change.before !== null && change.after === null) {
        recreatedRootsBySkill.add(change.file.id);
      }
    }
  }

  for (const change of entry.changes) {
    const key = knowledgeFileKey(change.file);
    let currentRev: string | null;
    if (revisionCache && revisionCache.has(key)) {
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
    if (currentRev !== expectedAfterRev) {
      return false;
    }

    if (isSkillRootFile(change.file)) {
      const skillId = change.file.id;
      if (change.after === null) {
        // Undoing SKILL.md deletion: skill dir must currently be empty so we don't clobber new files.
        const tree = await getSkillTree(skillId);
        if (!tree || tree.size > 0) {
          return false;
        }
      } else if (change.before === null && change.after !== null) {
        // Undoing SKILL.md creation: block if skill tree contains any files outside this entry (e.g. supporting files added later).
        const tree = await getSkillTree(skillId);
        if (!tree) return false;
        const covered = coveredPathsBySkill.get(skillId) ?? new Set<string>();
        for (const relPath of tree.keys()) {
          if (!covered.has(relPath)) {
            return false;
          }
        }
      }
    } else if (
      change.file.kind === "skill" &&
      change.before !== null &&
      change.after === null
    ) {
      // Undoing a supporting-file deletion: require SKILL.md to exist on disk or be recreated by this same entry.
      const skillId = change.file.id;
      if (!recreatedRootsBySkill.has(skillId)) {
        const tree = await getSkillTree(skillId);
        if (!tree || !tree.has(SKILL_ROOT_FILENAME)) {
          return false;
        }
      }
    }

    if (
      resolved.target.scope === "shared" &&
      isSkillRootFile(change.file) &&
      sharedState &&
      change.afterEnabled !== undefined
    ) {
      const currentEnabled = Boolean(sharedState.enabled[change.file.id] === true);
      if (currentEnabled !== change.afterEnabled) {
        return false;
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

function toWireJournalChanges(changes: readonly StoredJournalChange[]): JournalChange[] {
  return changes.map((c) => ({
    file: c.file,
    before: c.before,
    after: c.after,
    ...(c.beforeEnabled !== undefined ? { beforeEnabled: c.beforeEnabled } : {}),
    ...(c.afterEnabled !== undefined ? { afterEnabled: c.afterEnabled } : {}),
  }));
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
    if (isEnoent(error)) {
      return { entries: [], nextCursor: null };
    }
    throw error;
  }

  let startIndex = 0;
  if (cursor) {
    const idx = filenames.findIndex((name) => name.slice(0, -5) === cursor);
    if (idx === -1) {
      throw knowledgeError("INVALID", `Invalid journal cursor "${cursor}".`);
    }
    startIndex = idx + 1;
  }

  const pageFilenames = filenames.slice(startIndex, startIndex + JOURNAL_PAGE_SIZE);
  const hasMore = startIndex + JOURNAL_PAGE_SIZE < filenames.length;

  const revisionCache = new Map<string, string | null>();
  const sharedStateCache: { value: SharedSkillsState | null } = { value: null };
  const skillTreeCache = new Map<string, Map<string, string>>();

  const entries: JournalEntry[] = [];
  for (const filename of pageFilenames) {
    const id = filename.slice(0, -5);
    let stored: StoredJournalEntry | null;
    try {
      stored = await readStoredJournalEntry(resolved.targetKey, id);
    } catch (error) {
      console.error(
        `[paseo-engineers] Skipping corrupt journal entry "${filename}" for "${resolved.targetKey}":`,
        error,
      );
      continue;
    }
    if (!stored) continue;
    const canUndo = await computeCanUndo(
      resolved,
      stored,
      revisionCache,
      sharedStateCache,
      skillTreeCache,
    );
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
  if (!stored) {
    throw knowledgeError("INVALID", `Journal entry "${id}" not found.`);
  }
  const canUndo = await computeCanUndo(resolved, stored);
  return {
    entry: toWireJournalEntry(stored, canUndo),
    changes: toWireJournalChanges(stored.changes),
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
    if (!stored) {
      throw knowledgeError("INVALID", `Journal entry "${id}" not found.`);
    }

    const undoable = await computeCanUndo(resolved, stored);
    if (!undoable) {
      throw knowledgeError(
        "CONFLICT",
        `Cannot undo journal entry "${id}" because one or more affected files or activation states have changed on disk.`,
      );
    }

    const hasSkillChange = stored.changes.some((c) => c.file.kind === "skill");
    const hasMemoryChange = stored.changes.some((c) => c.file.kind !== "skill");
    const recordJournal =
      resolved.target.scope === "shared"
        ? true
        : hasSkillChange && !hasMemoryChange
          ? resolved.skillsEnabled
          : hasMemoryChange && !hasSkillChange
            ? resolved.memoryEnabled
            : resolved.memoryEnabled || resolved.skillsEnabled;

    const reverseChanges: StoredJournalChange[] = stored.changes.map((c) => ({
      file: c.file,
      before: c.after,
      after: c.before,
      ...(c.beforeEnabled !== undefined || c.afterEnabled !== undefined
        ? { beforeEnabled: c.afterEnabled, afterEnabled: c.beforeEnabled }
        : {}),
    }));

    return commitKnowledgeBatchLocked({
      resolved,
      changes: reverseChanges,
      source: "undo",
      agentId: null,
      recordJournal,
    });
  });
}

// ============================================================================
// UI Knowledge RPC mutation handlers (write, delete, shared skill toggle)
// ============================================================================

export async function writeKnowledgeFileUi(
  paseo: PaseoApi,
  input: {
    target: KnowledgeTarget;
    file: KnowledgeFile;
    expectedRevision: string | null;
    text: string;
  },
): Promise<{ revision: string | null; journalId: string | null }> {
  await ensureJournalRecovered();
  const resolved = await resolveKnowledgeTarget(paseo, input.target);
  validateKnowledgeFile(resolved.target, input.file);

  const maxBytes = maxBytesForKnowledgeFile(input.file);
  const nextBytes = Buffer.byteLength(input.text, "utf8");
  if (nextBytes > maxBytes) {
    throw knowledgeError(
      "INVALID",
      `Content exceeds maximum allowed size (${nextBytes} > ${maxBytes} bytes).`,
    );
  }

  // Validate filesystem path safety (symlinks/non-regular files) before assignment check.
  await assertSafeWalk(
    resolved.rootDir,
    getKnowledgeFileSegments(resolved.target, input.file),
    "read",
    "file",
  );
  assertWritableResolvedTarget(resolved);

  return withTargetLock(resolved.targetKey, async () => {
    const recordJournal =
      input.file.kind === "skill"
        ? resolved.target.scope === "shared"
          ? true
          : resolved.skillsEnabled
        : resolved.memoryEnabled;

    if (isSkillRootFile(input.file)) {
      const skillId = input.file.id;
      const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, skillId);
      const sharedState =
        resolved.target.scope === "shared" ? await readSharedSkillsState() : null;
      const beforeEnabled =
        resolved.target.scope === "shared"
          ? Boolean(sharedState?.enabled[skillId] === true)
          : undefined;
      const currentRevision = computeSkillRootRevision(tree, beforeEnabled);

      if (input.expectedRevision !== currentRevision) {
        throw knowledgeError(
          "CONFLICT",
          `Revision mismatch for skill "${skillId}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
        );
      }

      const beforeText = tree.get(SKILL_ROOT_FILENAME) ?? null;
      if (beforeText === input.text) {
        return { revision: currentRevision, journalId: null };
      }

      const isCreatingShared = resolved.target.scope === "shared" && beforeText === null;
      const afterEnabled = isCreatingShared ? true : beforeEnabled;

      const change: StoredJournalChange = {
        file: input.file,
        before: beforeText,
        after: input.text,
        ...(isCreatingShared ? { beforeEnabled: false, afterEnabled: true } : {}),
      };

      const { journalId } = await commitKnowledgeBatchLocked({
        resolved,
        changes: [change],
        source: "ui",
        agentId: null,
        recordJournal,
      });

      const updatedTree = new Map(tree);
      updatedTree.set(SKILL_ROOT_FILENAME, input.text);
      const nextRevision = computeSkillRootRevision(updatedTree, afterEnabled);
      return { revision: nextRevision, journalId };
    }

    if (input.file.kind === "skill") {
      // Auxiliary skill file requires SKILL.md to exist first.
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

    const segments = getKnowledgeFileSegments(resolved.target, input.file);
    const beforeText = await readSafeTextFile(resolved.rootDir, segments, maxBytes);
    const currentRevision = beforeText === null ? null : sha256Text(beforeText);

    if (input.expectedRevision !== currentRevision) {
      throw knowledgeError(
        "CONFLICT",
        `Revision mismatch: expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
      );
    }

    if (beforeText === input.text) {
      return { revision: currentRevision, journalId: null };
    }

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
  await ensureJournalRecovered();
  const resolved = await resolveKnowledgeTarget(paseo, input.target);
  validateKnowledgeFile(resolved.target, input.file);
  await assertSafeWalk(
    resolved.rootDir,
    getKnowledgeFileSegments(resolved.target, input.file),
    "read",
    "file",
  );
  assertWritableResolvedTarget(resolved);

  return withTargetLock(resolved.targetKey, async () => {
    const recordJournal =
      input.file.kind === "skill"
        ? resolved.target.scope === "shared"
          ? true
          : resolved.skillsEnabled
        : resolved.memoryEnabled;

    if (isSkillRootFile(input.file)) {
      const skillId = input.file.id;
      const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, skillId);
      const sharedState =
        resolved.target.scope === "shared" ? await readSharedSkillsState() : null;
      const beforeEnabled =
        resolved.target.scope === "shared"
          ? Boolean(sharedState?.enabled[skillId] === true)
          : undefined;
      const currentRevision = computeSkillRootRevision(tree, beforeEnabled);

      if (input.expectedRevision !== currentRevision) {
        throw knowledgeError(
          "CONFLICT",
          `Revision mismatch for skill "${skillId}": expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
        );
      }

      if (tree.size === 0) {
        return { revision: null, journalId: null };
      }

      // Delete supporting files first and SKILL.md last.
      const sortedPaths = Array.from(tree.keys()).sort((a, b) => {
        if (a === SKILL_ROOT_FILENAME) return 1;
        if (b === SKILL_ROOT_FILENAME) return -1;
        return compareCodeUnits(a, b);
      });

      const changes: StoredJournalChange[] = sortedPaths.map((relPath) => {
        const isRoot = relPath === SKILL_ROOT_FILENAME;
        return {
          file: { kind: "skill", id: skillId, path: relPath },
          before: tree.get(relPath)!,
          after: null,
          ...(isRoot && beforeEnabled !== undefined ? { beforeEnabled } : {}),
        };
      });

      const { journalId } = await commitKnowledgeBatchLocked({
        resolved,
        changes,
        source: "ui",
        agentId: null,
        recordJournal,
      });

      return { revision: null, journalId };
    }

    const segments = getKnowledgeFileSegments(resolved.target, input.file);
    const beforeText = await readSafeTextFile(
      resolved.rootDir,
      segments,
      maxBytesForKnowledgeFile(input.file),
    );
    const currentRevision = beforeText === null ? null : sha256Text(beforeText);

    if (input.expectedRevision !== currentRevision) {
      throw knowledgeError(
        "CONFLICT",
        `Revision mismatch: expected ${input.expectedRevision ?? "null"}, found ${currentRevision ?? "null"}.`,
      );
    }

    if (beforeText === null) {
      return { revision: null, journalId: null };
    }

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

export async function setSharedSkillEnabledUi(input: {
  id: string;
  enabled: boolean;
  expectedRevision: string;
}): Promise<{ revision: string | null; journalId: string | null }> {
  await ensureJournalRecovered();
  const skillId = validateSkillId(input.id);
  const resolved = buildBoundKnowledgeTarget({ scope: "shared" });

  return withTargetLock(resolved.targetKey, async () => {
    const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, skillId);
    const skillMd = tree.get(SKILL_ROOT_FILENAME);
    if (skillMd === undefined) {
      throw knowledgeError("INVALID", `Shared skill "${skillId}" does not exist.`);
    }

    const sharedState = await readSharedSkillsState();
    const beforeEnabled = Boolean(sharedState.enabled[skillId] === true);
    const currentRevision = computeSkillRootRevision(tree, beforeEnabled);

    if (input.expectedRevision !== currentRevision) {
      throw knowledgeError(
        "CONFLICT",
        `Revision mismatch for shared skill "${skillId}": expected ${input.expectedRevision}, found ${currentRevision ?? "null"}.`,
      );
    }

    if (beforeEnabled === input.enabled) {
      return { revision: currentRevision, journalId: null };
    }

    const { journalId } = await commitKnowledgeBatchLocked({
      resolved,
      changes: [
        {
          file: { kind: "skill", id: skillId, path: SKILL_ROOT_FILENAME },
          before: skillMd,
          after: skillMd,
          beforeEnabled,
          afterEnabled: input.enabled,
        },
      ],
      source: "ui",
      agentId: null,
      recordJournal: true,
    });

    const nextRevision = computeSkillRootRevision(tree, input.enabled);
    return { revision: nextRevision, journalId };
  });
}
