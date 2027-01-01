import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  EngineerConfigSchema,
  ProjectTeamConfigSchema,
  normalizeGuilds,
  slugify,
  type EngineerConfig,
  type ProjectTeamConfig,
  type ProjectTeamResult,
} from "../shared/types";
import {
  ENGINEER_SLUG_REGEX,
  normalizeProjectTeamConfig,
  parseProjectTeam,
  serializeProjectTeam,
} from "./engineer-format.mjs";
import { parseEngineerMarkdown, serializeEngineerMarkdown } from "./markdown";
import { assertSafeProjectTeamLocation, isEnoent } from "./project-binding";

export type TeamChangeReason =
  | "engineers"
  | "project"
  | "sync"
  | "agent_lifecycle"
  | "knowledge"
  | "dream"
  | "settings";

export interface TeamChangeEvent {
  reason: TeamChangeReason;
  timestamp: number;
  workspaceId?: string;
}

const teamEvents = new EventEmitter();
teamEvents.setMaxListeners(100);

export function emitTeamChange(reason: TeamChangeReason, workspaceId?: string): void {
  teamEvents.emit("change", {
    reason,
    timestamp: Date.now(),
    ...(workspaceId ? { workspaceId } : {}),
  } satisfies TeamChangeEvent);
}

// In-memory cache of parsed global engineers, keyed by engineers directory path.
let engineersCache: { dir: string; engineers: EngineerConfig[] } | null = null;
let engineersLoadInFlight: { dir: string; promise: Promise<EngineerConfig[]> } | null = null;

// Track watcher health per engineers directory so fs.watch failures (e.g. EMFILE) or runtime
// watcher errors bypass the in-memory cache instead of serving a permanently stale roster.
const activeWatchersByDir = new Map<string, Set<fsSync.FSWatcher>>();
const degradedWatchCountByDir = new Map<string, number>();

function isWatchDegraded(dir: string): boolean {
  const active = activeWatchersByDir.get(dir);
  if (active && active.size > 0) return false;
  return (degradedWatchCountByDir.get(dir) ?? 0) > 0;
}

export function isEngineersDirWatchDegraded(dir = getEngineersDir()): boolean {
  return isWatchDegraded(path.resolve(dir));
}

// Track recent self-originated writes/deletes per directory so fs.watch does not emit duplicate teamChanged events.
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

export function invalidateEngineersCache(dir?: string): void {
  if (!dir || engineersCache?.dir === dir) engineersCache = null;
  if (!dir || engineersLoadInFlight?.dir === dir) engineersLoadInFlight = null;
}

function cloneEngineer(engineer: EngineerConfig): EngineerConfig {
  return {
    ...engineer,
    guilds: [...engineer.guilds],
    providerOptions: { ...engineer.providerOptions },
  };
}

async function assertRegularEngineerFileIfExists(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to access symlinked engineer file "${filePath}".`);
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to access non-regular engineer file "${filePath}".`);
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

async function writeEngineerFileAtomic(filePath: string, content: string): Promise<void> {
  await assertRegularEngineerFileIfExists(filePath);
  await writeTextFileAtomic(filePath, content, {
    verifyBeforeRename: async () => {
      await assertRegularEngineerFileIfExists(filePath);
    },
  });
}

export function getEngineersDir(): string {
  const override = process.env.PASEO_ENGINEERS_DIR?.trim();
  if (override) return path.resolve(override);
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(path.resolve(paseoHome), "paseo-engineers", "engineers");
}

export function getEngineerFilePath(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!ENGINEER_SLUG_REGEX.test(normalized)) {
    throw new Error(`Invalid engineer slug "${slug}".`);
  }
  return path.join(getEngineersDir(), `${normalized}.md`);
}

async function loadEngineersFromDisk(dir: string): Promise<EngineerConfig[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (isEnoent(error)) return [];
    throw error;
  }

  // Skip non-slug .md files (e.g. README.md, hidden files) so stray docs are ignored cleanly.
  const markdownFiles = entries
    .filter((entry) => entry.endsWith(".md") && !entry.startsWith(".") && ENGINEER_SLUG_REGEX.test(entry.slice(0, -3)))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const results = await Promise.all(
    markdownFiles.map(async (filename): Promise<EngineerConfig | null> => {
      const filePath = path.join(dir, filename);
      try {
        await assertRegularEngineerFileIfExists(filePath);
        return parseEngineerMarkdown(await fs.readFile(filePath, "utf8"), filename.slice(0, -3));
      } catch (error) {
        console.error(`[paseo-engineers] Failed to parse engineer file "${filePath}":`, error);
        return null;
      }
    }),
  );

  return results.filter((item): item is EngineerConfig => item !== null);
}

export async function listEngineers(): Promise<EngineerConfig[]> {
  const dir = getEngineersDir();
  if (!isWatchDegraded(dir) && engineersCache?.dir === dir) {
    return engineersCache.engineers.map(cloneEngineer);
  }

  if (engineersLoadInFlight?.dir === dir) {
    return (await engineersLoadInFlight.promise).map(cloneEngineer);
  }

  const loadPromise = loadEngineersFromDisk(dir);
  engineersLoadInFlight = { dir, promise: loadPromise };
  try {
    const loaded = await loadPromise;
    if (!isWatchDegraded(dir) && engineersLoadInFlight?.promise === loadPromise) {
      engineersCache = { dir, engineers: loaded };
    }
    return loaded.map(cloneEngineer);
  } finally {
    if (engineersLoadInFlight?.promise === loadPromise) {
      engineersLoadInFlight = null;
    }
  }
}

export async function getEngineer(slug: string): Promise<EngineerConfig | null> {
  const normalized = slug.trim().toLowerCase();
  if (!ENGINEER_SLUG_REGEX.test(normalized)) return null;

  const dir = getEngineersDir();
  if (!isWatchDegraded(dir) && engineersCache?.dir === dir) {
    const hit = engineersCache.engineers.find((item) => item.slug === normalized);
    return hit ? cloneEngineer(hit) : null;
  }

  const filePath = getEngineerFilePath(normalized);
  try {
    if (!(await assertRegularEngineerFileIfExists(filePath))) return null;
    return parseEngineerMarkdown(await fs.readFile(filePath, "utf8"), normalized);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
}

export async function saveEngineer(
  engineer: EngineerConfig,
  previousSlug?: string,
): Promise<{ engineer: EngineerConfig; filePath: string }> {
  const validated = EngineerConfigSchema.parse({
    ...engineer,
    slug: slugify(engineer.slug),
    name: engineer.name.trim(),
    guilds: normalizeGuilds(engineer.guilds),
  });

  const dir = getEngineersDir();
  await fs.mkdir(dir, { recursive: true });

  const targetPath = getEngineerFilePath(validated.slug);
  const normalizedPrev = previousSlug?.trim().toLowerCase();
  const isRename = Boolean(normalizedPrev && normalizedPrev !== validated.slug);

  if (isRename) {
    try {
      await fs.access(targetPath);
      throw new Error(`An Engineer with slug "${validated.slug}" already exists.`);
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
  }

  const affectedFiles = [`${validated.slug}.md`];
  const validPrev = isRename && normalizedPrev && ENGINEER_SLUG_REGEX.test(normalizedPrev) ? normalizedPrev : null;
  if (validPrev) affectedFiles.push(`${validPrev}.md`);

  markSelfWrite(dir, affectedFiles);
  await writeEngineerFileAtomic(targetPath, serializeEngineerMarkdown(validated));

  if (validPrev) {
    const oldPath = getEngineerFilePath(validPrev);
    await fs.unlink(oldPath).catch((error) => {
      if (!isEnoent(error)) {
        console.error(`[paseo-engineers] Failed to remove renamed engineer file "${oldPath}":`, error);
      }
    });
  }

  markSelfWrite(dir, affectedFiles);
  invalidateEngineersCache(dir);
  emitTeamChange("engineers");
  return { engineer: validated, filePath: targetPath };
}

export async function deleteEngineer(slug: string): Promise<{ deleted: boolean; slug: string }> {
  const normalized = slug.trim().toLowerCase();
  if (!ENGINEER_SLUG_REGEX.test(normalized)) {
    return { deleted: false, slug: normalized };
  }
  const dir = getEngineersDir();
  const filePath = getEngineerFilePath(normalized);
  const filename = `${normalized}.md`;
  markSelfWrite(dir, [filename]);
  try {
    if (!(await assertRegularEngineerFileIfExists(filePath))) {
      return { deleted: false, slug: normalized };
    }
    await fs.unlink(filePath);
    markSelfWrite(dir, [filename]);
    invalidateEngineersCache(dir);
    emitTeamChange("engineers");
    return { deleted: true, slug: normalized };
  } catch (error) {
    if (isEnoent(error)) return { deleted: false, slug: normalized };
    throw error;
  }
}

async function tryReadProjectTeamFile(
  filePath: string,
  options?: { throwOnIoError?: boolean },
): Promise<ProjectTeamResult | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) return null;
    if (options?.throwOnIoError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[paseo-engineers] Failed to read project team config "${filePath}":`, error);
    return { config: ProjectTeamConfigSchema.parse({}), configPath: filePath, exists: true, parseError: message };
  }

  try {
    const config = ProjectTeamConfigSchema.parse(parseProjectTeam(raw));
    return { config, configPath: filePath, exists: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[paseo-engineers] Failed to parse project team config "${filePath}":`, error);
    return { config: ProjectTeamConfigSchema.parse({}), configPath: filePath, exists: true, parseError: message };
  }
}

export async function readProjectTeam(
  projectPath: string,
  fallbackProjectRootPath?: string | null,
  options?: { throwOnIoError?: boolean },
): Promise<ProjectTeamResult> {
  const { configPath: primaryPath } = await assertSafeProjectTeamLocation(projectPath);
  const primaryResult = await tryReadProjectTeamFile(primaryPath, options);
  if (primaryResult) return primaryResult;

  if (
    fallbackProjectRootPath &&
    path.resolve(fallbackProjectRootPath) !== path.resolve(projectPath)
  ) {
    const { configPath: fallbackPath } = await assertSafeProjectTeamLocation(fallbackProjectRootPath);
    const fallbackResult = await tryReadProjectTeamFile(fallbackPath, options);
    if (fallbackResult) return fallbackResult;
  }

  return {
    config: ProjectTeamConfigSchema.parse({}),
    configPath: primaryPath,
    exists: false,
  };
}

export async function writeProjectTeam(
  projectPath: string,
  config: ProjectTeamConfig,
  options?: { force?: boolean },
): Promise<{ config: ProjectTeamConfig; configPath: string }> {
  const { configPath } = await assertSafeProjectTeamLocation(projectPath);

  if (!options?.force) {
    try {
      parseProjectTeam(await fs.readFile(configPath, "utf8"));
    } catch (error) {
      if (!isEnoent(error)) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Refusing to overwrite malformed or unreadable project team file "${configPath}": ${reason}. Fix the file or pass force: true to recover.`,
        );
      }
    }
  }

  const validated = ProjectTeamConfigSchema.parse(normalizeProjectTeamConfig(config));
  await writeEngineerFileAtomic(configPath, serializeProjectTeam(validated));
  emitTeamChange("project");
  return { config: validated, configPath };
}

export function onTeamChange(listener: (event: TeamChangeEvent) => void): () => void {
  teamEvents.on("change", listener);
  return () => {
    teamEvents.off("change", listener);
  };
}

export function startWatchingEngineersDir(options?: {
  watch?: typeof fsSync.watch;
}): () => void {
  const dir = getEngineersDir();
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
    invalidateEngineersCache(dir);
  };

  try {
    fsSync.mkdirSync(dir, { recursive: true });
    watcher = watchImpl(dir, { persistent: false }, (_eventType, filename) => {
      const normalizedFilename = normalizeWatchedFilename(filename);
      if (normalizedFilename?.startsWith(".") && normalizedFilename.includes(".tmp-")) return;
      if (isSuppressedSelfWrite(dir, normalizedFilename)) return;
      invalidateEngineersCache(dir);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        emitTeamChange("engineers");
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
      console.error(`[paseo-engineers] Engineers directory watcher error for "${dir}":`, error);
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
    console.error(`[paseo-engineers] Could not watch engineers directory "${dir}":`, error);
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
