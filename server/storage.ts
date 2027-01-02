import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  ProjectWorkforceConfigSchema,
  WorkerConfigSchema,
  normalizeTeams,
  slugify,
  type ProjectWorkforceConfig,
  type ProjectWorkforceResult,
  type WorkerConfig,
} from "../shared/types";
import { parseWorkerMarkdown, serializeWorkerMarkdown } from "./markdown";
import { assertSafeProjectWorkforceLocation, isEnoent } from "./project-binding";
import {
  WORKER_SLUG_REGEX,
  normalizeProjectWorkforceConfig,
  parseProjectWorkforce,
  serializeProjectWorkforce,
} from "./worker-format.mjs";

export type FactoryChangeReason =
  | "workers"
  | "project"
  | "sync"
  | "agent_lifecycle"
  | "knowledge"
  | "dream"
  | "settings";

export interface FactoryChangeEvent {
  reason: FactoryChangeReason;
  timestamp: number;
  workspaceId?: string;
}

const factoryEvents = new EventEmitter();
factoryEvents.setMaxListeners(100);

export function emitFactoryChange(reason: FactoryChangeReason, workspaceId?: string): void {
  factoryEvents.emit("change", {
    reason,
    timestamp: Date.now(),
    ...(workspaceId ? { workspaceId } : {}),
  } satisfies FactoryChangeEvent);
}

// In-memory cache of parsed global workers, keyed by workers directory path.
let workersCache: { dir: string; workers: WorkerConfig[] } | null = null;
let workersLoadInFlight: { dir: string; promise: Promise<WorkerConfig[]> } | null = null;

// Track watcher health per workers directory so fs.watch failures (e.g. EMFILE) or runtime
// watcher errors bypass the in-memory cache instead of serving a permanently stale roster.
const activeWatchersByDir = new Map<string, Set<fsSync.FSWatcher>>();
const degradedWatchCountByDir = new Map<string, number>();

function isWatchDegraded(dir: string): boolean {
  const active = activeWatchersByDir.get(dir);
  if (active && active.size > 0) return false;
  return (degradedWatchCountByDir.get(dir) ?? 0) > 0;
}

export function isWorkersDirWatchDegraded(dir = getWorkersDir()): boolean {
  return isWatchDegraded(path.resolve(dir));
}

// Track recent self-originated writes/deletes per directory so fs.watch does not emit duplicate factoryChanged events.
const SELF_WRITE_SUPPRESS_MS = 500;
const selfWriteStateByDir = new Map<
  string,
  { lastAt: number; filenames: Map<string, number> }
>();

function markSelfWrite(dir: string, filenames: string[]): void {
  const now = Date.now();
  const expiresAt = now + SELF_WRITE_SUPPRESS_MS;
  let state = selfWriteStateByDir.get(dir);
  if (!state) {
    state = { lastAt: now, filenames: new Map() };
    selfWriteStateByDir.set(dir, state);
  }
  state.lastAt = now;
  for (const name of filenames) {
    state.filenames.set(name, expiresAt);
  }
  for (const [key, exp] of state.filenames) {
    if (exp <= now) state.filenames.delete(key);
  }
}

function normalizeWatchedFilename(filename: string | Buffer | null): string | null {
  if (typeof filename === "string") return filename.length > 0 ? filename : null;
  if (Buffer.isBuffer(filename)) {
    const decoded = filename.toString("utf8");
    return decoded.length > 0 ? decoded : null;
  }
  return null;
}

function isSuppressedSelfWrite(dir: string, filename: string | Buffer | null): boolean {
  const state = selfWriteStateByDir.get(dir);
  if (!state) return false;
  const now = Date.now();
  const normalizedFilename = normalizeWatchedFilename(filename);
  if (normalizedFilename) {
    const exp = state.filenames.get(normalizedFilename);
    return exp !== undefined && exp > now;
  }
  return now - state.lastAt < SELF_WRITE_SUPPRESS_MS;
}

export function invalidateWorkersCache(dir?: string): void {
  if (!dir || workersCache?.dir === dir) workersCache = null;
  if (!dir || workersLoadInFlight?.dir === dir) workersLoadInFlight = null;
}

function cloneWorker(worker: WorkerConfig): WorkerConfig {
  return {
    ...worker,
    teams: [...worker.teams],
    providerOptions: { ...worker.providerOptions },
  };
}

async function assertRegularWorkerFileIfExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked worker file "${filePath}".`);
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to access non-regular worker file "${filePath}".`);
    }
    return true;
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
}

/** Shared atomic UTF-8 file writer (write temp with `wx`, optional pre-rename verify, rename). */
export async function writeTextFileAtomic(
  filePath: string,
  content: string,
  options?: {
    tempPrefix?: string;
    ensureDir?: boolean;
    verifyBeforeRename?: () => Promise<void>;
  },
): Promise<void> {
  const dir = path.dirname(filePath);
  if (options?.ensureDir !== false) {
    await fs.mkdir(dir, { recursive: true });
  }
  const prefix = options?.tempPrefix ?? `.${path.basename(filePath)}.tmp-`;
  const tempPath = path.join(
    dir,
    `${prefix}${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", flag: "wx" });
    if (options?.verifyBeforeRename) {
      await options.verifyBeforeRename();
    }
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

async function writeWorkerFileAtomic(filePath: string, content: string): Promise<void> {
  await assertRegularWorkerFileIfExists(filePath);
  await writeTextFileAtomic(filePath, content, {
    verifyBeforeRename: async () => {
      await assertRegularWorkerFileIfExists(filePath);
    },
  });
}

export function getWorkersDir(): string {
  const override = process.env.PASEO_FACTORY_DIR?.trim();
  if (override) return path.resolve(override);
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(path.resolve(paseoHome), "factory", "workers");
}

export function getWorkerFilePath(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!WORKER_SLUG_REGEX.test(normalized)) {
    throw new Error(`Invalid worker slug "${slug}".`);
  }
  return path.join(getWorkersDir(), `${normalized}.md`);
}

async function loadWorkersFromDisk(dir: string): Promise<WorkerConfig[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }

  // Skip non-slug .md files (e.g. README.md, hidden files) so stray docs are ignored cleanly.
  const markdownFiles = entries
    .filter(
      (entry) =>
        entry.endsWith(".md") &&
        !entry.startsWith(".") &&
        WORKER_SLUG_REGEX.test(entry.slice(0, -3)),
    )
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const results = await Promise.all(
    markdownFiles.map(async (filename): Promise<WorkerConfig | null> => {
      const filePath = path.join(dir, filename);
      try {
        await assertRegularWorkerFileIfExists(filePath);
        return parseWorkerMarkdown(await fs.readFile(filePath, "utf8"), filename.slice(0, -3));
      } catch (error) {
        console.error(`[factory] Failed to parse worker file "${filePath}":`, error);
        return null;
      }
    }),
  );

  return results.filter((item): item is WorkerConfig => item !== null);
}

export async function listWorkers(): Promise<WorkerConfig[]> {
  const dir = getWorkersDir();
  if (!isWatchDegraded(dir) && workersCache?.dir === dir) {
    return workersCache.workers.map(cloneWorker);
  }

  if (workersLoadInFlight?.dir === dir) {
    return (await workersLoadInFlight.promise).map(cloneWorker);
  }

  const loadPromise = loadWorkersFromDisk(dir);
  workersLoadInFlight = { dir, promise: loadPromise };
  try {
    const loaded = await loadPromise;
    if (!isWatchDegraded(dir) && workersLoadInFlight?.promise === loadPromise) {
      workersCache = { dir, workers: loaded };
    }
    return loaded.map(cloneWorker);
  } finally {
    if (workersLoadInFlight?.promise === loadPromise) {
      workersLoadInFlight = null;
    }
  }
}

export async function getWorker(slug: string): Promise<WorkerConfig | null> {
  const normalized = slug.trim().toLowerCase();
  if (!WORKER_SLUG_REGEX.test(normalized)) return null;

  const dir = getWorkersDir();
  if (!isWatchDegraded(dir) && workersCache?.dir === dir) {
    const hit = workersCache.workers.find((item) => item.slug === normalized);
    return hit ? cloneWorker(hit) : null;
  }

  const filePath = getWorkerFilePath(normalized);
  try {
    if (!(await assertRegularWorkerFileIfExists(filePath))) return null;
    return parseWorkerMarkdown(await fs.readFile(filePath, "utf8"), normalized);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

export async function saveWorker(
  worker: WorkerConfig,
  previousSlug?: string,
): Promise<{ worker: WorkerConfig; filePath: string }> {
  const validated = WorkerConfigSchema.parse({
    ...worker,
    slug: slugify(worker.slug),
    name: worker.name.trim(),
    teams: normalizeTeams(worker.teams),
  });

  const dir = getWorkersDir();
  await fs.mkdir(dir, { recursive: true });

  const targetPath = getWorkerFilePath(validated.slug);
  const normalizedPrev = previousSlug?.trim().toLowerCase();
  const isRename = Boolean(normalizedPrev && normalizedPrev !== validated.slug);

  if (isRename) {
    try {
      await fs.access(targetPath);
      throw new Error(`A Worker with slug "${validated.slug}" already exists.`);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
  }

  const affectedFiles = [`${validated.slug}.md`];
  const validPrev =
    isRename && normalizedPrev && WORKER_SLUG_REGEX.test(normalizedPrev) ? normalizedPrev : null;
  if (validPrev) affectedFiles.push(`${validPrev}.md`);

  markSelfWrite(dir, affectedFiles);
  await writeWorkerFileAtomic(targetPath, serializeWorkerMarkdown(validated));

  if (validPrev) {
    const oldPath = getWorkerFilePath(validPrev);
    await fs.unlink(oldPath).catch((error) => {
      if (!isEnoent(error)) {
        console.error(`[factory] Failed to remove renamed worker file "${oldPath}":`, error);
      }
    });
  }

  markSelfWrite(dir, affectedFiles);
  invalidateWorkersCache(dir);
  emitFactoryChange("workers");
  return { worker: validated, filePath: targetPath };
}

export async function deleteWorker(slug: string): Promise<{ deleted: boolean; slug: string }> {
  const normalized = slug.trim().toLowerCase();
  if (!WORKER_SLUG_REGEX.test(normalized)) {
    return { deleted: false, slug: normalized };
  }
  const dir = getWorkersDir();
  const filePath = getWorkerFilePath(normalized);
  const filename = `${normalized}.md`;
  markSelfWrite(dir, [filename]);
  try {
    if (!(await assertRegularWorkerFileIfExists(filePath))) {
      return { deleted: false, slug: normalized };
    }
    await fs.unlink(filePath);
    markSelfWrite(dir, [filename]);
    invalidateWorkersCache(dir);
    emitFactoryChange("workers");
    return { deleted: true, slug: normalized };
  } catch (error) {
    if (isEnoent(error)) return { deleted: false, slug: normalized };
    throw error;
  }
}

async function tryReadProjectWorkforceFile(
  filePath: string,
  options?: { throwOnIoError?: boolean },
): Promise<ProjectWorkforceResult | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return null;
    if (options?.throwOnIoError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[factory] Failed to read project workforce config "${filePath}":`, error);
    return {
      config: ProjectWorkforceConfigSchema.parse({}),
      configPath: filePath,
      exists: true,
      parseError: message,
    };
  }

  try {
    const config = ProjectWorkforceConfigSchema.parse(parseProjectWorkforce(raw));
    return { config, configPath: filePath, exists: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[factory] Failed to parse project workforce config "${filePath}":`, error);
    return {
      config: ProjectWorkforceConfigSchema.parse({}),
      configPath: filePath,
      exists: true,
      parseError: message,
    };
  }
}

export async function readProjectWorkforce(
  projectPath: string,
  fallbackProjectRootPath?: string | null,
  options?: { throwOnIoError?: boolean },
): Promise<ProjectWorkforceResult> {
  const { configPath: primaryPath } = await assertSafeProjectWorkforceLocation(projectPath);
  const primaryResult = await tryReadProjectWorkforceFile(primaryPath, options);
  if (primaryResult) return primaryResult;

  if (
    fallbackProjectRootPath &&
    path.resolve(fallbackProjectRootPath) !== path.resolve(projectPath)
  ) {
    const { configPath: fallbackPath } =
      await assertSafeProjectWorkforceLocation(fallbackProjectRootPath);
    const fallbackResult = await tryReadProjectWorkforceFile(fallbackPath, options);
    if (fallbackResult) return fallbackResult;
  }

  return {
    config: ProjectWorkforceConfigSchema.parse({}),
    configPath: primaryPath,
    exists: false,
  };
}

export async function writeProjectWorkforce(
  projectPath: string,
  config: ProjectWorkforceConfig,
  options?: { force?: boolean },
): Promise<{ config: ProjectWorkforceConfig; configPath: string }> {
  const { configPath } = await assertSafeProjectWorkforceLocation(projectPath);

  if (!options?.force) {
    try {
      parseProjectWorkforce(await fs.readFile(configPath, "utf8"));
    } catch (error) {
      if (!isEnoent(error)) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Refusing to overwrite malformed or unreadable project workforce file "${configPath}": ${reason}. Fix the file or pass force: true to recover.`,
        );
      }
    }
  }

  const validated = ProjectWorkforceConfigSchema.parse(normalizeProjectWorkforceConfig(config));
  await writeWorkerFileAtomic(configPath, serializeProjectWorkforce(validated));
  emitFactoryChange("project");
  return { config: validated, configPath };
}

export function onFactoryChange(listener: (event: FactoryChangeEvent) => void): () => void {
  factoryEvents.on("change", listener);
  return () => {
    factoryEvents.off("change", listener);
  };
}

export function startWatchingWorkersDir(options?: {
  watch?: typeof fsSync.watch;
}): () => void {
  const dir = getWorkersDir();
  const watchImpl = options?.watch ?? fsSync.watch;
  let watcher: fsSync.FSWatcher | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let markedDegraded = false;
  let stopped = false;

  const unregisterActiveWatcher = (target: fsSync.FSWatcher) => {
    const set = activeWatchersByDir.get(dir);
    if (!set) return;
    set.delete(target);
    if (set.size === 0) activeWatchersByDir.delete(dir);
  };

  const markDegraded = () => {
    if (stopped || markedDegraded) return;
    markedDegraded = true;
    degradedWatchCountByDir.set(dir, (degradedWatchCountByDir.get(dir) ?? 0) + 1);
    invalidateWorkersCache(dir);
  };

  try {
    fsSync.mkdirSync(dir, { recursive: true });
    watcher = watchImpl(dir, { persistent: false }, (_eventType, filename) => {
      const normalizedFilename = normalizeWatchedFilename(filename);
      if (normalizedFilename?.startsWith(".") && normalizedFilename.includes(".tmp-")) return;
      if (isSuppressedSelfWrite(dir, normalizedFilename)) return;
      invalidateWorkersCache(dir);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        emitFactoryChange("workers");
      }, 150);
    });

    let activeSet = activeWatchersByDir.get(dir);
    if (!activeSet) {
      activeSet = new Set();
      activeWatchersByDir.set(dir, activeSet);
    }
    activeSet.add(watcher);

    const attachedWatcher = watcher;
    watcher.on("error", (error) => {
      console.error(`[factory] Workers directory watcher error for "${dir}":`, error);
      unregisterActiveWatcher(attachedWatcher);
      if (watcher === attachedWatcher) watcher = null;
      try {
        attachedWatcher.close();
      } catch {
        // Ignore close errors after watcher failure.
      }
      markDegraded();
    });
  } catch (error) {
    console.error(`[factory] Could not watch workers directory "${dir}":`, error);
    markDegraded();
  }

  return () => {
    stopped = true;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher) {
      const target = watcher;
      watcher = null;
      unregisterActiveWatcher(target);
      try {
        target.close();
      } catch {
        // Ignore close errors during teardown.
      }
    }
    if (markedDegraded) {
      markedDegraded = false;
      const nextCount = (degradedWatchCountByDir.get(dir) ?? 1) - 1;
      if (nextCount <= 0) degradedWatchCountByDir.delete(dir);
      else degradedWatchCountByDir.set(dir, nextCount);
    }
  };
}
