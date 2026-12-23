import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ENGINEER_SLUG_REGEX,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
  type EngineerConfig,
  type KnowledgeFile,
  type KnowledgeItem,
  type KnowledgeTarget,
  type ProjectEngineerAssignment,
} from "../shared/types";
import { resolveBoundProjectPath } from "./project-binding";
import { getEngineer, getEngineersDir, readProjectTeam } from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];

export const DREAM_METADATA_KEY = "paseo-engineers/dream";
export const TOPIC_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const SKILL_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const MAX_MEMORY_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SKILL_FILE_BYTES = 512 * 1024;
export const ACTIVE_FILE_MAX_LINES = 200;
export const ACTIVE_FILE_MAX_BYTES = 24_000;
export const SKILL_ROOT_FILENAME = "SKILL.md";

const TEMP_FILE_PREFIX = ".paseo-tmp-";
const MAX_SKILL_PATH_DEPTH = 8;
const MAX_SKILL_SEGMENT_LENGTH = 128;

export type KnowledgeErrorCode =
  | "CONFLICT"
  | "DISABLED"
  | "INVALID"
  | "UNASSIGNED"
  | "BUSY"
  | "UNAVAILABLE";

export class KnowledgeError extends Error {
  readonly code: KnowledgeErrorCode;

  constructor(code: KnowledgeErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "KnowledgeError";
    this.code = code;
  }
}

export function knowledgeError(code: KnowledgeErrorCode, detail: string): KnowledgeError {
  return new KnowledgeError(code, detail);
}

export function isDreamAgent(agent: {
  metadata?: Readonly<Record<string, unknown>> | null;
}): boolean {
  const value = agent.metadata?.[DREAM_METADATA_KEY];
  return value !== undefined && value !== null;
}

export function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function isEexist(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EEXIST"
  );
}

export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function getGlobalKnowledgeRoot(): string {
  return path.dirname(getEngineersDir());
}

export function getPluginDataDir(): string {
  const override = process.env.PASEO_ENGINEERS_DATA_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(path.resolve(paseoHome), "plugin-data", "paseo-engineers");
}

export function validateEngineerSlugStrict(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!normalized || normalized === "_shared" || !ENGINEER_SLUG_REGEX.test(normalized)) {
    throw knowledgeError("INVALID", `Invalid engineer slug "${slug}".`);
  }
  return normalized;
}

export function validateTopicId(id: string): string {
  if (typeof id !== "string" || id !== id.trim() || id === "_shared" || !TOPIC_ID_REGEX.test(id)) {
    throw knowledgeError(
      "INVALID",
      `Invalid topic id "${id}". Use lowercase letters, digits, hyphens, or underscores.`,
    );
  }
  return id;
}

export function validateSkillId(id: string): string {
  if (typeof id !== "string" || id !== id.trim() || id === "_shared" || !SKILL_ID_REGEX.test(id)) {
    throw knowledgeError(
      "INVALID",
      `Invalid skill id "${id}". Use lowercase letters, digits, hyphens, or underscores.`,
    );
  }
  return id;
}

export function validateSkillRelativePath(relPath: string): string[] {
  if (typeof relPath !== "string" || relPath.length === 0) {
    throw knowledgeError("INVALID", "Skill file path must be a non-empty relative path.");
  }
  if (
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    relPath.startsWith("/") ||
    relPath.endsWith("/") ||
    path.isAbsolute(relPath)
  ) {
    throw knowledgeError("INVALID", `Invalid skill file path "${relPath}".`);
  }
  const segments = relPath.split("/");
  if (segments.length === 0 || segments.length > MAX_SKILL_PATH_DEPTH) {
    throw knowledgeError("INVALID", `Skill file path "${relPath}" exceeds allowed nesting depth.`);
  }
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.length > MAX_SKILL_SEGMENT_LENGTH ||
      segment.startsWith(TEMP_FILE_PREFIX) ||
      /[\x00-\x1f\x7f]/.test(segment)
    ) {
      throw knowledgeError("INVALID", `Invalid segment "${segment}" in skill file path "${relPath}".`);
    }
  }
  return segments;
}

export function validateKnowledgeFile(target: KnowledgeTarget, file: KnowledgeFile): void {
  if (target.scope === "shared" && file.kind !== "skill") {
    throw knowledgeError("INVALID", `Shared knowledge scope only supports skill files (got "${file.kind}").`);
  }
  if (file.kind === "topic") {
    validateTopicId(file.id);
  } else if (file.kind === "skill") {
    validateSkillId(file.id);
    validateSkillRelativePath(file.path);
  }
}

export function isSkillRootFile(
  file: KnowledgeFile,
): file is { kind: "skill"; id: string; path: typeof SKILL_ROOT_FILENAME } {
  return file.kind === "skill" && file.path === SKILL_ROOT_FILENAME;
}

export function maxBytesForKnowledgeFile(file: KnowledgeFile): number {
  return file.kind === "skill" ? MAX_SKILL_FILE_BYTES : MAX_MEMORY_FILE_BYTES;
}

export function knowledgeFileKey(file: KnowledgeFile): string {
  switch (file.kind) {
    case "memory":
      return "memory";
    case "decisions":
      return "decisions";
    case "archive":
      return "archive";
    case "topic":
      return `topic:${file.id}`;
    case "skill":
      return `skill:${file.id}:${file.path}`;
  }
}

export function canonicalTargetKey(target: KnowledgeTarget): string {
  switch (target.scope) {
    case "project":
      return `project:${path.resolve(target.projectPath)}:${validateEngineerSlugStrict(target.engineerSlug)}`;
    case "global":
      return `global:${validateEngineerSlugStrict(target.engineerSlug)}`;
    case "shared":
      return "shared";
  }
}

export function hashTargetKey(targetKey: string): string {
  return sha256Text(targetKey).slice(0, 32);
}

export interface ResolvedKnowledgeTarget {
  target: KnowledgeTarget;
  targetKey: string;
  rootDir: string;
  engineer: EngineerConfig | null;
  assignment: ProjectEngineerAssignment | null;
  assigned: boolean;
  memoryEnabled: boolean;
  skillsEnabled: boolean;
  muteGlobalMemory: boolean;
  projectRootPath: string | null;
  projectName: string | null;
  parseError?: string;
}

export async function resolveKnowledgeTarget(
  paseo: PaseoApi,
  rawTarget: KnowledgeTarget,
): Promise<ResolvedKnowledgeTarget> {
  if (rawTarget.scope === "shared") {
    return {
      target: { scope: "shared" },
      targetKey: "shared",
      rootDir: getGlobalKnowledgeRoot(),
      engineer: null,
      assignment: null,
      assigned: true,
      memoryEnabled: false,
      skillsEnabled: true,
      muteGlobalMemory: false,
      projectRootPath: null,
      projectName: null,
    };
  }

  const slug = validateEngineerSlugStrict(rawTarget.engineerSlug);

  if (rawTarget.scope === "global") {
    const engineer = await getEngineer(slug).catch(() => null);
    return {
      target: { scope: "global", engineerSlug: slug },
      targetKey: `global:${slug}`,
      rootDir: getGlobalKnowledgeRoot(),
      engineer,
      assignment: null,
      assigned: Boolean(engineer),
      memoryEnabled: Boolean(engineer && isGlobalMemoryEnabled(engineer)),
      skillsEnabled: Boolean(engineer && isGlobalSkillsEnabled(engineer)),
      muteGlobalMemory: false,
      projectRootPath: null,
      projectName: null,
    };
  }

  let bound: Awaited<ReturnType<typeof resolveBoundProjectPath>>;
  try {
    bound = await resolveBoundProjectPath(paseo, rawTarget.projectPath);
  } catch (error) {
    throw knowledgeError(
      "INVALID",
      error instanceof Error ? error.message : String(error),
    );
  }

  const [engineer, teamRead] = await Promise.all([
    getEngineer(slug).catch(() => null),
    readProjectTeam(bound.projectPath, bound.projectRootPath),
  ]);

  const assignment = !teamRead.parseError ? (teamRead.config.engineers[slug] ?? null) : null;
  const assigned = Boolean(engineer && assignment && !teamRead.parseError);

  return {
    target: {
      scope: "project",
      projectPath: bound.projectPath,
      engineerSlug: slug,
    },
    targetKey: `project:${bound.projectPath}:${slug}`,
    rootDir: bound.projectPath,
    engineer,
    assignment,
    assigned,
    memoryEnabled: Boolean(assigned && assignment && isProjectMemoryEnabled(assignment)),
    skillsEnabled: Boolean(assigned && assignment && isProjectSkillsEnabled(assignment)),
    muteGlobalMemory: Boolean(assignment && !isGlobalMemoryIncluded(assignment)),
    projectRootPath: bound.projectRootPath,
    projectName: bound.projectName,
    ...(teamRead.parseError ? { parseError: teamRead.parseError } : {}),
  };
}

/** Build a ResolvedKnowledgeTarget directly when the project checkout path is already bound. */
export function buildBoundKnowledgeTarget(input: {
  scope: "project";
  projectPath: string;
  engineerSlug: string;
  engineer: EngineerConfig | null;
  assignment: ProjectEngineerAssignment | null;
  projectRootPath?: string | null;
  projectName?: string | null;
}): ResolvedKnowledgeTarget;
export function buildBoundKnowledgeTarget(input: {
  scope: "global";
  engineerSlug: string;
  engineer: EngineerConfig | null;
}): ResolvedKnowledgeTarget;
export function buildBoundKnowledgeTarget(input: {
  scope: "shared";
}): ResolvedKnowledgeTarget;
export function buildBoundKnowledgeTarget(input:
  | {
      scope: "project";
      projectPath: string;
      engineerSlug: string;
      engineer: EngineerConfig | null;
      assignment: ProjectEngineerAssignment | null;
      projectRootPath?: string | null;
      projectName?: string | null;
    }
  | {
      scope: "global";
      engineerSlug: string;
      engineer: EngineerConfig | null;
    }
  | {
      scope: "shared";
    }): ResolvedKnowledgeTarget {
  if (input.scope === "shared") {
    return {
      target: { scope: "shared" },
      targetKey: "shared",
      rootDir: getGlobalKnowledgeRoot(),
      engineer: null,
      assignment: null,
      assigned: true,
      memoryEnabled: false,
      skillsEnabled: true,
      muteGlobalMemory: false,
      projectRootPath: null,
      projectName: null,
    };
  }
  const slug = validateEngineerSlugStrict(input.engineerSlug);
  if (input.scope === "global") {
    return {
      target: { scope: "global", engineerSlug: slug },
      targetKey: `global:${slug}`,
      rootDir: getGlobalKnowledgeRoot(),
      engineer: input.engineer,
      assignment: null,
      assigned: Boolean(input.engineer),
      memoryEnabled: Boolean(input.engineer && isGlobalMemoryEnabled(input.engineer)),
      skillsEnabled: Boolean(input.engineer && isGlobalSkillsEnabled(input.engineer)),
      muteGlobalMemory: false,
      projectRootPath: null,
      projectName: null,
    };
  }
  const canonicalPath = path.resolve(input.projectPath);
  const assigned = Boolean(input.engineer && input.assignment);
  return {
    target: {
      scope: "project",
      projectPath: canonicalPath,
      engineerSlug: slug,
    },
    targetKey: `project:${canonicalPath}:${slug}`,
    rootDir: canonicalPath,
    engineer: input.engineer,
    assignment: input.assignment,
    assigned,
    memoryEnabled: Boolean(assigned && input.assignment && isProjectMemoryEnabled(input.assignment)),
    skillsEnabled: Boolean(assigned && input.assignment && isProjectSkillsEnabled(input.assignment)),
    muteGlobalMemory: Boolean(input.assignment && !isGlobalMemoryIncluded(input.assignment)),
    projectRootPath: input.projectRootPath ?? canonicalPath,
    projectName: input.projectName ?? null,
  };
}

export function getKnowledgeBaseSegments(
  target: KnowledgeTarget,
  category: "memory" | "skills",
): string[] {
  if (target.scope === "shared") {
    if (category !== "skills") {
      throw knowledgeError("INVALID", "Shared scope does not have a memory directory.");
    }
    return ["skills", "_shared"];
  }
  const slug = validateEngineerSlugStrict(target.engineerSlug);
  if (target.scope === "project") {
    return category === "skills"
      ? [".paseo", "engineers", slug, "skills"]
      : [".paseo", "engineers", slug];
  }
  return category === "skills" ? ["skills", slug] : ["memory", slug];
}

export function getKnowledgeFileSegments(target: KnowledgeTarget, file: KnowledgeFile): string[] {
  validateKnowledgeFile(target, file);
  if (file.kind === "skill") {
    const base = getKnowledgeBaseSegments(target, "skills");
    const relSegments = validateSkillRelativePath(file.path);
    return [...base, file.id, ...relSegments];
  }
  const base = getKnowledgeBaseSegments(target, "memory");
  switch (file.kind) {
    case "memory":
      return [...base, "memory.md"];
    case "decisions":
      return [...base, "decisions.md"];
    case "archive":
      return [...base, "decisions-archive.md"];
    case "topic":
      return [...base, "memory", `${file.id}.md`];
  }
}

export function getKnowledgeFilePath(rootDir: string, target: KnowledgeTarget, file: KnowledgeFile): string {
  const segments = getKnowledgeFileSegments(target, file);
  const fullPath = path.join(rootDir, ...segments);
  assertContainedPath(rootDir, fullPath);
  return fullPath;
}

export function getSkillDirSegments(target: KnowledgeTarget, skillId: string): string[] {
  validateSkillId(skillId);
  return [...getKnowledgeBaseSegments(target, "skills"), skillId];
}

function assertContainedPath(rootDir: string, targetPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw knowledgeError("INVALID", `Path "${targetPath}" escapes allowed root "${rootDir}".`);
  }
}

export async function assertSafeWalk(
  rootDir: string,
  segments: readonly string[],
  mode: "read" | "write",
  leafKind: "file" | "dir",
): Promise<{ exists: boolean; fullPath: string }> {
  const resolvedRoot = path.resolve(rootDir);
  if (segments.length === 0) {
    throw knowledgeError("INVALID", "Empty path segments.");
  }

  let current = resolvedRoot;

  if (mode === "write") {
    try {
      const rootStat = await fs.lstat(resolvedRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw knowledgeError("INVALID", `Knowledge root "${resolvedRoot}" is not a real directory.`);
      }
    } catch (error) {
      if (isEnoent(error)) {
        await fs.mkdir(resolvedRoot, { recursive: true });
      } else {
        throw error;
      }
    }
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    current = path.join(current, seg);
    assertContainedPath(resolvedRoot, current);

    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw knowledgeError("INVALID", `Refusing to traverse symlinked directory "${current}".`);
      }
      if (!stat.isDirectory()) {
        throw knowledgeError("INVALID", `Expected directory at "${current}", found non-directory.`);
      }
    } catch (error) {
      if (isEnoent(error)) {
        if (mode === "read") {
          const fullPath = path.join(resolvedRoot, ...segments);
          assertContainedPath(resolvedRoot, fullPath);
          return { exists: false, fullPath };
        }
        try {
          await fs.mkdir(current);
        } catch (mkdirError) {
          if (!isEexist(mkdirError)) {
            throw mkdirError;
          }
        }
        const verified = await fs.lstat(current);
        if (verified.isSymbolicLink() || !verified.isDirectory()) {
          throw knowledgeError("INVALID", `Refusing to use unsafe directory "${current}".`);
        }
      } else {
        throw error;
      }
    }
  }

  const leafPath = path.join(current, segments[segments.length - 1]!);
  assertContainedPath(resolvedRoot, leafPath);

  try {
    const leafStat = await fs.lstat(leafPath);
    if (leafStat.isSymbolicLink()) {
      throw knowledgeError("INVALID", `Refusing to access symlinked path "${leafPath}".`);
    }
    if (leafKind === "file" && !leafStat.isFile()) {
      throw knowledgeError("INVALID", `Expected regular file at "${leafPath}".`);
    }
    if (leafKind === "dir" && !leafStat.isDirectory()) {
      throw knowledgeError("INVALID", `Expected directory at "${leafPath}".`);
    }
    return { exists: true, fullPath: leafPath };
  } catch (error) {
    if (isEnoent(error)) {
      return { exists: false, fullPath: leafPath };
    }
    throw error;
  }
}

export async function readSafeTextFile(
  rootDir: string,
  segments: readonly string[],
  maxBytes: number,
): Promise<string | null> {
  const { exists, fullPath } = await assertSafeWalk(rootDir, segments, "read", "file");
  if (!exists) {
    return null;
  }
  const stat = await fs.lstat(fullPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw knowledgeError("INVALID", `Refusing to read non-regular file "${fullPath}".`);
  }
  if (stat.size > maxBytes) {
    throw knowledgeError(
      "INVALID",
      `File "${fullPath}" exceeds maximum allowed size (${stat.size} > ${maxBytes} bytes).`,
    );
  }
  const buf = await fs.readFile(fullPath);
  if (buf.byteLength > maxBytes) {
    throw knowledgeError(
      "INVALID",
      `File "${fullPath}" exceeds maximum allowed size (${buf.byteLength} > ${maxBytes} bytes).`,
    );
  }
  return buf.toString("utf8");
}

export async function writeSafeTextFileAtomic(
  rootDir: string,
  segments: readonly string[],
  text: string,
  maxBytes: number,
): Promise<void> {
  const byteLength = Buffer.byteLength(text, "utf8");
  if (byteLength > maxBytes) {
    throw knowledgeError(
      "INVALID",
      `Content exceeds maximum allowed size (${byteLength} > ${maxBytes} bytes).`,
    );
  }
  const { fullPath } = await assertSafeWalk(rootDir, segments, "write", "file");
  const dir = path.dirname(fullPath);
  const tempPath = path.join(
    dir,
    `${TEMP_FILE_PREFIX}${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    await fs.writeFile(tempPath, text, { encoding: "utf8", flag: "wx" });
    // Re-verify target is not a symlink before replacing.
    try {
      const existing = await fs.lstat(fullPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw knowledgeError("INVALID", `Refusing to replace non-regular file "${fullPath}".`);
      }
    } catch (error) {
      if (!isEnoent(error)) {
        throw error;
      }
    }
    await fs.rename(tempPath, fullPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export async function deleteSafeTextFile(
  rootDir: string,
  segments: readonly string[],
  pruneWithinSegments?: readonly string[],
): Promise<boolean> {
  const { exists, fullPath } = await assertSafeWalk(rootDir, segments, "read", "file");
  if (!exists) {
    return false;
  }
  await fs.unlink(fullPath);

  if (pruneWithinSegments && pruneWithinSegments.length > 0) {
    const stopDir = path.resolve(rootDir, ...pruneWithinSegments);
    let dir = path.dirname(fullPath);
    while (dir !== stopDir) {
      const rel = path.relative(stopDir, dir);
      if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
        break;
      }
      try {
        const entries = await fs.readdir(dir);
        if (entries.length > 0) break;
        await fs.rmdir(dir);
      } catch {
        break;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  return true;
}

export async function pruneEmptyDirIfSafe(
  rootDir: string,
  segments: readonly string[],
): Promise<void> {
  const { exists, fullPath } = await assertSafeWalk(rootDir, segments, "read", "dir");
  if (!exists) return;
  try {
    const entries = await fs.readdir(fullPath);
    if (entries.length === 0) {
      await fs.rmdir(fullPath);
    }
  } catch {
    // Ignore non-empty or concurrent changes.
  }
}

/**
 * Clean up any leftover temp files or empty subdirectories inside a skill directory
 * after its tracked files have been deleted. Never follows symlinks.
 */
export async function cleanupSkillDirAfterDelete(
  rootDir: string,
  target: KnowledgeTarget,
  skillId: string,
): Promise<void> {
  const baseSegments = getSkillDirSegments(target, skillId);
  const { exists, fullPath: skillRootPath } = await assertSafeWalk(rootDir, baseSegments, "read", "dir");
  if (!exists) return;

  async function pruneDir(dirPath: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_PATH_DEPTH + 1) return;
    let entries: string[];
    try {
      entries = await fs.readdir(dirPath);
    } catch {
      return;
    }

    for (const name of entries) {
      const entryPath = path.join(dirPath, name);
      assertContainedPath(skillRootPath, entryPath);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(entryPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        await pruneDir(entryPath, depth + 1);
      } else if (stat.isFile() && name.startsWith(TEMP_FILE_PREFIX)) {
        await fs.unlink(entryPath).catch(() => {});
      }
    }

    try {
      const remaining = await fs.readdir(dirPath);
      if (remaining.length === 0) {
        await fs.rmdir(dirPath);
      }
    } catch {
      // Ignore concurrent modifications.
    }
  }

  await pruneDir(skillRootPath, 1);
}

export async function writeOperationalFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(
    dir,
    `${TEMP_FILE_PREFIX}${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
  );
  try {
    await fs.writeFile(tempPath, content, { encoding: "utf8", flag: "wx" });
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

// ============================================================================
// Shared skills operational state (shared-skills.json)
// ============================================================================

export interface SharedSkillsState {
  version: 1;
  enabled: Record<string, boolean>;
  seededBuiltins: Record<string, boolean>;
}

export function getSharedSkillsStatePath(): string {
  return path.join(getPluginDataDir(), "shared-skills.json");
}

export async function readSharedSkillsState(): Promise<SharedSkillsState> {
  const filePath = getSharedSkillsStatePath();
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return { version: 1, enabled: {}, seededBuiltins: {} };
    }
    throw knowledgeError(
      "UNAVAILABLE",
      `Failed to read shared skills state "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Corrupt shared skills state "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as { version?: unknown }).version !== 1
  ) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Invalid shared skills state format in "${filePath}".`,
    );
  }

  const record = parsed as Partial<SharedSkillsState>;
  if (
    record.enabled !== undefined &&
    (typeof record.enabled !== "object" || record.enabled === null || Array.isArray(record.enabled))
  ) {
    throw knowledgeError("UNAVAILABLE", `Invalid "enabled" map in "${filePath}".`);
  }
  if (
    record.seededBuiltins !== undefined &&
    (typeof record.seededBuiltins !== "object" ||
      record.seededBuiltins === null ||
      Array.isArray(record.seededBuiltins))
  ) {
    throw knowledgeError("UNAVAILABLE", `Invalid "seededBuiltins" map in "${filePath}".`);
  }

  const enabled: Record<string, boolean> = {};
  if (record.enabled) {
    for (const [k, v] of Object.entries(record.enabled)) {
      if (typeof v !== "boolean") {
        throw knowledgeError("UNAVAILABLE", `Invalid enabled flag for "${k}" in "${filePath}".`);
      }
      if (SKILL_ID_REGEX.test(k)) {
        enabled[k] = v;
      }
    }
  }
  const seededBuiltins: Record<string, boolean> = {};
  if (record.seededBuiltins) {
    for (const [k, v] of Object.entries(record.seededBuiltins)) {
      if (typeof v !== "boolean") {
        throw knowledgeError(
          "UNAVAILABLE",
          `Invalid seededBuiltins flag for "${k}" in "${filePath}".`,
        );
      }
      seededBuiltins[k] = v;
    }
  }
  return { version: 1, enabled, seededBuiltins };
}

export async function writeSharedSkillsState(state: SharedSkillsState): Promise<void> {
  const sortedEnabled: Record<string, boolean> = {};
  for (const key of Object.keys(state.enabled).sort(compareCodeUnits)) {
    sortedEnabled[key] = Boolean(state.enabled[key]);
  }
  const sortedSeeded: Record<string, boolean> = {};
  for (const key of Object.keys(state.seededBuiltins).sort(compareCodeUnits)) {
    sortedSeeded[key] = Boolean(state.seededBuiltins[key]);
  }
  const payload: SharedSkillsState = {
    version: 1,
    enabled: sortedEnabled,
    seededBuiltins: sortedSeeded,
  };
  await writeOperationalFileAtomic(getSharedSkillsStatePath(), `${JSON.stringify(payload, null, 2)}\n`);
}

// ============================================================================
// Skill tree inspection, frontmatter, and root revision
// ============================================================================

function stripYamlInlineComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) {
    return {};
  }
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^---[ \t]*$/.test(lines[i] ?? "")) {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return {};
  }

  let name: string | undefined;
  let description: string | undefined;
  for (let i = 1; i < endIdx; i += 1) {
    const line = lines[i] ?? "";
    const match = line.match(/^(name|description)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const withoutComment = stripYamlInlineComment(match[2] ?? "").trim();

    let resolvedVal = "";
    const blockMatch = withoutComment.match(/^([|>])([+-])?(\d*)$/);
    if (blockMatch) {
      const style = blockMatch[1];
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      let j = i + 1;
      while (j < endIdx) {
        const nextLine = lines[j] ?? "";
        if (nextLine.trim().length === 0) {
          blockLines.push("");
          j += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^([ \t]+)/);
        if (!indentMatch) break;
        const indentLen = indentMatch[1]!.length;
        if (baseIndent === null) {
          baseIndent = indentLen;
        } else if (indentLen < baseIndent) {
          break;
        }
        blockLines.push(nextLine.slice(baseIndent));
        j += 1;
      }
      i = j - 1;
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }
      if (style === ">") {
        // Fold single newlines into spaces, keep paragraph breaks.
        const paragraphs: string[] = [];
        let current: string[] = [];
        for (const bl of blockLines) {
          if (bl.trim().length === 0) {
            if (current.length > 0) {
              paragraphs.push(current.join(" "));
              current = [];
            }
          } else {
            current.push(bl.trim());
          }
        }
        if (current.length > 0) {
          paragraphs.push(current.join(" "));
        }
        resolvedVal = paragraphs.join("\n").trim();
      } else {
        resolvedVal = blockLines.join("\n").trim();
      }
    } else {
      let rawVal = withoutComment;
      if (
        (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2)
      ) {
        if (rawVal.startsWith('"')) {
          try {
            const parsed = JSON.parse(rawVal);
            if (typeof parsed === "string") rawVal = parsed;
          } catch {
            rawVal = rawVal.slice(1, -1);
          }
        } else {
          rawVal = rawVal.slice(1, -1).replace(/''/g, "'");
        }
      }
      resolvedVal = rawVal.trim();
    }

    if (!resolvedVal) continue;
    if (key === "name") name = resolvedVal;
    if (key === "description") description = resolvedVal;
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

export async function readSkillTreeFiles(
  rootDir: string,
  target: KnowledgeTarget,
  skillId: string,
): Promise<Map<string, string>> {
  const baseSegments = getSkillDirSegments(target, skillId);
  const { exists, fullPath: skillRootPath } = await assertSafeWalk(rootDir, baseSegments, "read", "dir");
  const files = new Map<string, string>();
  if (!exists) {
    return files;
  }

  async function walk(currentSegments: string[], relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_PATH_DEPTH) {
      throw knowledgeError("INVALID", `Skill "${skillId}" exceeds maximum directory depth.`);
    }
    const dirPath = path.join(rootDir, ...currentSegments);
    const entries = await fs.readdir(dirPath);
    entries.sort(compareCodeUnits);

    for (const entryName of entries) {
      if (entryName.startsWith(TEMP_FILE_PREFIX)) continue;
      const entryPath = path.join(dirPath, entryName);
      assertContainedPath(skillRootPath, entryPath);
      const stat = await fs.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        throw knowledgeError("INVALID", `Refusing to access symlinked entry "${entryPath}" in skill "${skillId}".`);
      }
      const nextRel = relPrefix ? `${relPrefix}/${entryName}` : entryName;
      if (stat.isDirectory()) {
        try {
          validateSkillRelativePath(nextRel);
        } catch {
          continue;
        }
        await walk([...currentSegments, entryName], nextRel, depth + 1);
      } else if (stat.isFile()) {
        try {
          validateSkillRelativePath(nextRel);
        } catch {
          continue;
        }
        if (stat.size > MAX_SKILL_FILE_BYTES) {
          throw knowledgeError(
            "INVALID",
            `Skill file "${nextRel}" in "${skillId}" exceeds max size (${MAX_SKILL_FILE_BYTES} bytes).`,
          );
        }
        const buf = await fs.readFile(entryPath);
        if (buf.byteLength > MAX_SKILL_FILE_BYTES) {
          throw knowledgeError(
            "INVALID",
            `Skill file "${nextRel}" in "${skillId}" exceeds max size (${MAX_SKILL_FILE_BYTES} bytes).`,
          );
        }
        files.set(nextRel, buf.toString("utf8"));
      } else {
        throw knowledgeError("INVALID", `Refusing to access non-regular entry "${entryPath}" in skill "${skillId}".`);
      }
    }
  }

  await walk(baseSegments, "", 1);
  return files;
}

export function computeSkillRootRevision(
  files: ReadonlyMap<string, string>,
  enabled?: boolean,
): string | null {
  if (files.size === 0) {
    return null;
  }
  const sortedPaths = Array.from(files.keys()).sort(compareCodeUnits);
  const digestInput = {
    enabled: enabled ?? null,
    files: sortedPaths.map((relPath) => [relPath, sha256Text(files.get(relPath)!)]),
  };
  return sha256Text(JSON.stringify(digestInput));
}

export async function listSkillIdsInScope(
  rootDir: string,
  target: KnowledgeTarget,
): Promise<string[]> {
  const baseSegments = getKnowledgeBaseSegments(target, "skills");
  const { exists, fullPath } = await assertSafeWalk(rootDir, baseSegments, "read", "dir");
  if (!exists) {
    return [];
  }
  const entries = await fs.readdir(fullPath);
  const ids: string[] = [];
  for (const name of entries.sort(compareCodeUnits)) {
    if (name.startsWith(".") || name === "_shared") continue;
    if (!SKILL_ID_REGEX.test(name)) continue;
    const entryPath = path.join(fullPath, name);
    const stat = await fs.lstat(entryPath);
    if (stat.isSymbolicLink()) {
      throw knowledgeError("INVALID", `Refusing to access symlinked skill directory "${entryPath}".`);
    }
    if (stat.isDirectory()) {
      ids.push(name);
    }
  }
  return ids;
}

export async function listTopicIdsInScope(
  rootDir: string,
  target: KnowledgeTarget,
): Promise<string[]> {
  if (target.scope === "shared") return [];
  const topicsSegments = [...getKnowledgeBaseSegments(target, "memory"), "memory"];
  const { exists, fullPath } = await assertSafeWalk(rootDir, topicsSegments, "read", "dir");
  if (!exists) {
    return [];
  }
  const entries = await fs.readdir(fullPath);
  const ids: string[] = [];
  for (const name of entries.sort(compareCodeUnits)) {
    if (!name.endsWith(".md") || name.startsWith(".")) continue;
    const stem = name.slice(0, -3);
    if (!TOPIC_ID_REGEX.test(stem) || stem === "_shared") continue;
    const entryPath = path.join(fullPath, name);
    const stat = await fs.lstat(entryPath);
    if (stat.isSymbolicLink()) {
      throw knowledgeError("INVALID", `Refusing to access symlinked topic file "${entryPath}".`);
    }
    if (stat.isFile()) {
      ids.push(stem);
    }
  }
  return ids;
}

export async function readKnowledgeFileWithRevision(
  resolved: ResolvedKnowledgeTarget,
  file: KnowledgeFile,
  sharedState?: SharedSkillsState,
): Promise<{ text: string | null; revision: string | null; enabled?: boolean }> {
  validateKnowledgeFile(resolved.target, file);

  if (isSkillRootFile(file)) {
    const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, file.id);
    const text = tree.get(SKILL_ROOT_FILENAME) ?? null;
    const enabled =
      resolved.target.scope === "shared"
        ? Boolean((sharedState ?? (await readSharedSkillsState())).enabled[file.id] === true)
        : undefined;
    const revision = computeSkillRootRevision(tree, enabled);
    if (text === null && revision === null) {
      return { text: null, revision: null, ...(enabled !== undefined ? { enabled } : {}) };
    }
    return {
      text,
      revision,
      ...(enabled !== undefined ? { enabled } : {}),
    };
  }

  const segments = getKnowledgeFileSegments(resolved.target, file);
  const text = await readSafeTextFile(resolved.rootDir, segments, maxBytesForKnowledgeFile(file));
  if (text === null) {
    return { text: null, revision: null };
  }
  return {
    text,
    revision: sha256Text(text),
  };
}

export async function listKnowledgeItemsForTarget(
  resolved: ResolvedKnowledgeTarget,
): Promise<KnowledgeItem[]> {
  const items: KnowledgeItem[] = [];

  if (resolved.target.scope !== "shared") {
    for (const kind of ["memory", "decisions", "archive"] as const) {
      const file: KnowledgeFile = { kind };
      const text = await readSafeTextFile(
        resolved.rootDir,
        getKnowledgeFileSegments(resolved.target, file),
        MAX_MEMORY_FILE_BYTES,
      );
      if (text !== null) {
        items.push({
          file,
          revision: sha256Text(text),
          bytes: Buffer.byteLength(text, "utf8"),
        });
      }
    }

    const topicIds = await listTopicIdsInScope(resolved.rootDir, resolved.target);
    for (const id of topicIds) {
      const file: KnowledgeFile = { kind: "topic", id };
      const text = await readSafeTextFile(
        resolved.rootDir,
        getKnowledgeFileSegments(resolved.target, file),
        MAX_MEMORY_FILE_BYTES,
      );
      if (text !== null) {
        items.push({
          file,
          revision: sha256Text(text),
          bytes: Buffer.byteLength(text, "utf8"),
        });
      }
    }
  }

  const sharedState =
    resolved.target.scope === "shared" ? await readSharedSkillsState() : null;
  const skillIds = await listSkillIdsInScope(resolved.rootDir, resolved.target);

  for (const id of skillIds) {
    const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, id);
    if (tree.size === 0) continue;
    const enabled =
      resolved.target.scope === "shared"
        ? Boolean(sharedState?.enabled[id] === true)
        : undefined;
    const rootRevision = computeSkillRootRevision(tree, enabled);
    const skillMd = tree.get(SKILL_ROOT_FILENAME);

    if (skillMd !== undefined && rootRevision !== null) {
      const fm = parseSkillFrontmatter(skillMd);
      items.push({
        file: { kind: "skill", id, path: SKILL_ROOT_FILENAME },
        revision: rootRevision,
        bytes: Buffer.byteLength(skillMd, "utf8"),
        ...(enabled !== undefined ? { enabled } : {}),
        ...(fm.description ? { description: fm.description } : {}),
      });
    }

    for (const relPath of Array.from(tree.keys()).sort(compareCodeUnits)) {
      if (relPath === SKILL_ROOT_FILENAME) continue;
      const content = tree.get(relPath)!;
      items.push({
        file: { kind: "skill", id, path: relPath },
        revision: sha256Text(content),
        bytes: Buffer.byteLength(content, "utf8"),
      });
    }
  }

  return items;
}

// ============================================================================
// Active file measurement & truncation (200 lines AND <= 24,000 UTF-8 bytes)
// ============================================================================

export interface ActiveFileMetrics {
  lines: number;
  bytes: number;
  exceedsLimit: boolean;
}

export function measureActiveFile(text: string): ActiveFileMetrics {
  const bytes = Buffer.byteLength(text, "utf8");
  if (text.length === 0) {
    return { lines: 0, bytes: 0, exceedsLimit: false };
  }
  const rawParts = text.split("\n");
  const lines = text.endsWith("\n") ? rawParts.length - 1 : rawParts.length;
  return {
    lines,
    bytes,
    exceedsLimit: lines > ACTIVE_FILE_MAX_LINES || bytes > ACTIVE_FILE_MAX_BYTES,
  };
}

export interface TruncatedActiveFile {
  text: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  includedLines: number;
  includedBytes: number;
}

export function truncateActiveFileForPrompt(text: string): TruncatedActiveFile {
  const totalBytes = Buffer.byteLength(text, "utf8");
  if (text.length === 0) {
    return {
      text: "",
      truncated: false,
      totalLines: 0,
      totalBytes: 0,
      includedLines: 0,
      includedBytes: 0,
    };
  }
  const hadTrailingNewline = text.endsWith("\n");
  const rawParts = text.split("\n");
  const logicalLines = hadTrailingNewline ? rawParts.slice(0, -1) : rawParts;
  const totalLines = logicalLines.length;

  if (totalLines <= ACTIVE_FILE_MAX_LINES && totalBytes <= ACTIVE_FILE_MAX_BYTES) {
    return {
      text,
      truncated: false,
      totalLines,
      totalBytes,
      includedLines: totalLines,
      includedBytes: totalBytes,
    };
  }

  const kept: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < logicalLines.length && kept.length < ACTIVE_FILE_MAX_LINES; i += 1) {
    const line = logicalLines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8");
    const sepBytes = kept.length > 0 ? 1 : 0;
    if (usedBytes + sepBytes + lineBytes > ACTIVE_FILE_MAX_BYTES) {
      break;
    }
    kept.push(line);
    usedBytes += sepBytes + lineBytes;
  }

  if (kept.length === 0 && logicalLines.length > 0) {
    // First line alone exceeds the byte budget: emit a UTF-8-safe byte prefix so content is never silently blanked.
    const lineBuf = Buffer.from(logicalLines[0]!, "utf8");
    let end = Math.min(ACTIVE_FILE_MAX_BYTES, lineBuf.length);
    // Walk back past any incomplete trailing UTF-8 continuation bytes.
    while (end > 0 && end < lineBuf.length && (lineBuf[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    const sliced = lineBuf.subarray(0, end).toString("utf8");
    return {
      text: sliced,
      truncated: true,
      totalLines,
      totalBytes,
      includedLines: 1,
      includedBytes: Buffer.byteLength(sliced, "utf8"),
    };
  }

  return {
    text: kept.join("\n"),
    truncated: true,
    totalLines,
    totalBytes,
    includedLines: kept.length,
    includedBytes: usedBytes,
  };
}
