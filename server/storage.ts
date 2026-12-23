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
import { assertSafeProjectTeamLocation } from "./project-binding";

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
interface EngineersCacheEntry {
  dir: string;
  engineers: EngineerConfig[];
}

let engineersCache: EngineersCacheEntry | null = null;
let engineersLoadInFlight: { dir: string; promise: Promise<EngineerConfig[]> } | null = null;

// Track watcher health per engineers directory so fs.watch failures (e.g. EMFILE) or runtime
// watcher errors bypass the in-memory cache instead of serving a permanently stale roster.
const activeWatchersByDir = new Map<string, Set<fsSync.FSWatcher>>();
const degradedWatchCountByDir = new Map<string, number>();

function isWatchDegraded(dir: string): boolean {
  const active = activeWatchersByDir.get(dir);
  if (active && active.size > 0) {
    return false;
  }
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
  // Prune expired filename entries to keep the map tiny.
  for (const [key, exp] of state.filenames) {
    if (exp <= now) {
      state.filenames.delete(key);
    }
  }
}

function normalizeWatchedFilename(filename: string | Buffer | null): string | null {
  if (typeof filename === "string") {
    return filename.length > 0 ? filename : null;
  }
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
    if (exp !== undefined && exp > now) {
      return true;
    }
    return false;
  }
  // Some platforms deliver filename === null on fs.watch events.
  return now - state.lastAt < SELF_WRITE_SUPPRESS_MS;
}

export function invalidateEngineersCache(dir?: string): void {
  if (!dir || engineersCache?.dir === dir) {
    engineersCache = null;
  }
  if (!dir || engineersLoadInFlight?.dir === dir) {
    engineersLoadInFlight = null;
  }
}

function cloneEngineer(engineer: EngineerConfig): EngineerConfig {
  return {
    ...engineer,
    guilds: [...engineer.guilds],
    providerOptions: { ...engineer.providerOptions },
  };
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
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
    if (isEnoent(error)) {
      return false;
    }
    throw error;
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  await assertRegularEngineerFileIfExists(filePath);
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", flag: "wx" });
    await assertRegularEngineerFileIfExists(filePath);
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export function getEngineersDir(): string {
  const override = process.env.PASEO_ENGINEERS_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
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
    if (isEnoent(error)) {
      return [];
    }
    throw error;
  }

  // Skip non-slug .md files (e.g. README.md, hidden files) so stray docs are ignored cleanly.
  const markdownFiles = entries
    .filter((entry) => {
      if (!entry.endsWith(".md") || entry.startsWith(".")) return false;
      const stem = entry.slice(0, -3);
      return ENGINEER_SLUG_REGEX.test(stem);
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const results = await Promise.all(
    markdownFiles.map(async (filename): Promise<EngineerConfig | null> => {
      const filePath = path.join(dir, filename);
      const fallbackSlug = filename.slice(0, -3);
      try {
        await assertRegularEngineerFileIfExists(filePath);
        const content = await fs.readFile(filePath, "utf8");
        return parseEngineerMarkdown(content, fallbackSlug);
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
  const bypassCache = isWatchDegraded(dir);
  if (!bypassCache && engineersCache && engineersCache.dir === dir) {
    return engineersCache.engineers.map(cloneEngineer);
  }

  if (engineersLoadInFlight && engineersLoadInFlight.dir === dir) {
    const loaded = await engineersLoadInFlight.promise;
    return loaded.map(cloneEngineer);
  }

  const loadPromise = loadEngineersFromDisk(dir);
  engineersLoadInFlight = { dir, promise: loadPromise };
  try {
    const loaded = await loadPromise;
    // Only populate cache when the watcher is not degraded and this load was not invalidated mid-flight.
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
  if (!ENGINEER_SLUG_REGEX.test(normalized)) {
    return null;
  }

  const dir = getEngineersDir();
  if (!isWatchDegraded(dir) && engineersCache && engineersCache.dir === dir) {
    const hit = engineersCache.engineers.find((item) => item.slug === normalized);
    return hit ? cloneEngineer(hit) : null;
  }

  const filePath = getEngineerFilePath(normalized);
  try {
    const exists = await assertRegularEngineerFileIfExists(filePath);
    if (!exists) {
      return null;
    }
    const content = await fs.readFile(filePath, "utf8");
    return parseEngineerMarkdown(content, normalized);
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    throw error;
  }
}

export async function saveEngineer(
  engineer: EngineerConfig,
  previousSlug?: string,
): Promise<{ engineer: EngineerConfig; filePath: string }> {
  const normalizedSlug = slugify(engineer.slug);
  const validated = EngineerConfigSchema.parse({
    ...engineer,
    slug: normalizedSlug,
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
      if (!isEnoent(error)) {
        throw error;
      }
    }
  }

  const affectedFiles = [`${validated.slug}.md`];
  if (isRename && normalizedPrev && ENGINEER_SLUG_REGEX.test(normalizedPrev)) {
    affectedFiles.push(`${normalizedPrev}.md`);
  }

  const serialized = serializeEngineerMarkdown(validated);
  markSelfWrite(dir, affectedFiles);
  await writeFileAtomic(targetPath, serialized);

  if (isRename && normalizedPrev && ENGINEER_SLUG_REGEX.test(normalizedPrev)) {
    const oldPath = getEngineerFilePath(normalizedPrev);
    await fs.unlink(oldPath).catch((error) => {
      if (!isEnoent(error)) {
        console.error(
          `[paseo-engineers] Failed to remove renamed engineer file "${oldPath}":`,
          error,
        );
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
    const exists = await assertRegularEngineerFileIfExists(filePath);
    if (!exists) {
      return { deleted: false, slug: normalized };
    }
    await fs.unlink(filePath);
    markSelfWrite(dir, [filename]);
    invalidateEngineersCache(dir);
    emitTeamChange("engineers");
    return { deleted: true, slug: normalized };
  } catch (error) {
    if (isEnoent(error)) {
      return { deleted: false, slug: normalized };
    }
    throw error;
  }
}

export function getProjectTeamPath(projectPath: string): string {
  return path.join(projectPath, ".paseo", "engineers.json");
}

async function tryReadProjectTeamFile(
  filePath: string,
  options?: { throwOnIoError?: boolean },
): Promise<{ config: ProjectTeamConfig; exists: boolean; parseError?: string } | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return null;
    }
    if (options?.throwOnIoError) {
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[paseo-engineers] Failed to read project team config "${filePath}":`, error);
    return {
      config: ProjectTeamConfigSchema.parse({}),
      exists: true,
      parseError: message,
    };
  }

  try {
    const parsed = parseProjectTeam(raw);
    const config = ProjectTeamConfigSchema.parse(parsed);
    return { config, exists: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[paseo-engineers] Failed to parse project team config "${filePath}":`, error);
    return {
      config: ProjectTeamConfigSchema.parse({}),
      exists: true,
      parseError: message,
    };
  }
}

export async function readProjectTeam(
  projectPath: string,
  fallbackProjectRootPath?: string | null,
  options?: { throwOnIoError?: boolean },
): Promise<ProjectTeamResult> {
  const { configPath: primaryPath } = await assertSafeProjectTeamLocation(projectPath);
  const primaryResult = await tryReadProjectTeamFile(primaryPath, options);
  if (primaryResult) {
    return {
      config: primaryResult.config,
      configPath: primaryPath,
      exists: primaryResult.exists,
      ...(primaryResult.parseError ? { parseError: primaryResult.parseError } : {}),
    };
  }

  if (
    fallbackProjectRootPath &&
    path.resolve(fallbackProjectRootPath) !== path.resolve(projectPath)
  ) {
    const { configPath: fallbackPath } = await assertSafeProjectTeamLocation(
      fallbackProjectRootPath,
    );
    const fallbackResult = await tryReadProjectTeamFile(fallbackPath, options);
    if (fallbackResult) {
      return {
        config: fallbackResult.config,
        configPath: fallbackPath,
        exists: fallbackResult.exists,
        ...(fallbackResult.parseError ? { parseError: fallbackResult.parseError } : {}),
      };
    }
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

  // Refuse to silently overwrite a malformed or unreadable existing .paseo/engineers.json
  // unless explicitly recovered with { force: true }.
  if (!options?.force) {
    try {
      const existingRaw = await fs.readFile(configPath, "utf8");
      parseProjectTeam(existingRaw);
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
  const serialized = serializeProjectTeam(validated);
  await writeFileAtomic(configPath, serialized);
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
    if (set.size === 0) {
      activeWatchersByDir.delete(dir);
    }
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
      if (normalizedFilename && normalizedFilename.startsWith(".") && normalizedFilename.includes(".tmp-")) {
        return;
      }
      if (isSuppressedSelfWrite(dir, normalizedFilename)) {
        return;
      }
      // Immediately drop the cached engineers list on external filesystem changes.
      invalidateEngineersCache(dir);
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }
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
      if (watcher === attachedWatcher) {
        watcher = null;
      }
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
      if (nextCount <= 0) {
        degradedWatchCountByDir.delete(dir);
      } else {
        degradedWatchCountByDir.set(dir, nextCount);
      }
    }
  };
}
