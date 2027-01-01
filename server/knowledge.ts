import * as crypto from "node:crypto";
import type * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  ENGINEER_GUILDS_LABEL_KEY,
  ENGINEER_LABEL_KEY,
  ENGINEER_METADATA_KEY,
  ENGINEER_NAME_LABEL_KEY,
  ENGINEER_SLUG_REGEX,
  EngineerAgentMetadataSchema,
  isGlobalMemoryEnabled,
  isGlobalMemoryIncluded,
  isGlobalSkillsEnabled,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
  slugify,
  type EngineerConfig,
  type KnowledgeFile,
  type KnowledgeItem,
  type KnowledgeTarget,
  type ProjectEngineerAssignment,
} from "../shared/types";
import {
  isEnoent,
  resolveBoundProjectPath,
  resolveBoundWorkspace,
  type BoundProjectTarget,
} from "./project-binding";
import {
  getEngineer,
  getEngineersDir,
  readProjectTeam,
  writeTextFileAtomic,
} from "./storage";

type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoAgentProfile = NonNullable<
  Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"]["agentProfiles"]
>[number];

export { isEnoent };

export const DREAM_METADATA_KEY = "paseo-engineers/dream";
const SCOPED_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const TOPIC_ID_REGEX = SCOPED_ID_REGEX;
export const SKILL_ID_REGEX = SCOPED_ID_REGEX;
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
  if (override) return path.resolve(override);
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(path.resolve(paseoHome), "plugin-data", "paseo-engineers");
}

// ============================================================================
// Canonical agent identity, caller resolution, and Paseo profile helpers
// ============================================================================

export interface ExtractedAgentEngineerMetadata {
  engineerSlug: string;
  engineerName?: string;
  guilds: string[];
  projectId?: string | null;
  inlineContextInjected?: boolean;
  pendingInlineContext?: boolean;
  contextFingerprint?: string;
}

export function extractAgentEngineerMetadata(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): ExtractedAgentEngineerMetadata | null {
  const rawMeta = agent.metadata?.[ENGINEER_METADATA_KEY];
  const parsedMeta =
    rawMeta && typeof rawMeta === "object" && !Array.isArray(rawMeta)
      ? EngineerAgentMetadataSchema.safeParse(rawMeta)
      : null;

  const slug =
    (parsedMeta?.success ? slugify(parsedMeta.data.engineerSlug) : "") ||
    (agent.labels?.[ENGINEER_LABEL_KEY] ? slugify(agent.labels[ENGINEER_LABEL_KEY]) : "");
  if (!slug) return null;

  const labelGuilds = agent.labels?.[ENGINEER_GUILDS_LABEL_KEY]
    ? agent.labels[ENGINEER_GUILDS_LABEL_KEY].split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];

  return {
    engineerSlug: slug,
    engineerName:
      (parsedMeta?.success ? parsedMeta.data.engineerName : undefined) ??
      agent.labels?.[ENGINEER_NAME_LABEL_KEY] ??
      undefined,
    guilds: (parsedMeta?.success ? parsedMeta.data.guilds : undefined) ?? labelGuilds,
    projectId: parsedMeta?.success ? parsedMeta.data.projectId : undefined,
    inlineContextInjected: parsedMeta?.success ? parsedMeta.data.inlineContextInjected : undefined,
    pendingInlineContext: parsedMeta?.success ? parsedMeta.data.pendingInlineContext : undefined,
    contextFingerprint: parsedMeta?.success ? parsedMeta.data.contextFingerprint : undefined,
  };
}

export function extractAgentEngineerSlug(agent: {
  labels?: Readonly<Record<string, string>> | null;
  metadata?: Readonly<Record<string, unknown>> | null;
}): string | null {
  return extractAgentEngineerMetadata(agent)?.engineerSlug ?? null;
}

export interface ResolvedAssignedAgent {
  engineer: EngineerConfig;
  assignment: ProjectEngineerAssignment;
  bound: BoundProjectTarget;
}

async function resolveEngineerAndAssignment(
  bound: BoundProjectTarget,
  slug: string,
): Promise<ResolvedAssignedAgent> {
  const [engineer, teamRead] = await Promise.all([
    getEngineer(slug).catch(() => null),
    readProjectTeam(bound.projectPath, bound.projectRootPath),
  ]);
  if (teamRead.parseError) {
    throw knowledgeError(
      "UNAVAILABLE",
      `Project team configuration is malformed: ${teamRead.parseError}`,
    );
  }
  const assignment = Object.hasOwn(teamRead.config.engineers, slug)
    ? teamRead.config.engineers[slug]
    : undefined;
  if (!engineer || !assignment) {
    throw knowledgeError(
      "UNASSIGNED",
      `Engineer "@${slug}" is not assigned to project "${bound.projectName ?? bound.projectPath}".`,
    );
  }
  return { engineer, assignment, bound };
}

/** Resolve and validate an assigned Engineer from an agentId + workspaceId (e.g. /learn, /dream). */
export async function resolveAssignedAgentById(
  paseo: PaseoApi,
  workspaceId: string,
  agentId: string,
  backgroundDisabledMessage: string,
): Promise<ResolvedAssignedAgent> {
  const [boundRes, refreshed] = await Promise.all([
    resolveBoundWorkspace(paseo, workspaceId).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    ),
    paseo.agents.ref(agentId).refresh().catch(() => null),
  ]);

  if (!boundRes.ok) {
    throw knowledgeError(
      "UNASSIGNED",
      boundRes.error instanceof Error ? boundRes.error.message : String(boundRes.error),
    );
  }

  const agent = refreshed?.agent ?? null;
  if (!agent) {
    throw knowledgeError("UNAVAILABLE", `Agent "${agentId}" was not found.`);
  }
  if (agent.archivedAt) {
    throw knowledgeError("UNAVAILABLE", `Agent "${agentId}" is archived.`);
  }
  if (agent.background || isDreamAgent(agent)) {
    throw knowledgeError("DISABLED", backgroundDisabledMessage);
  }
  if (!agent.workspaceId || agent.workspaceId !== workspaceId) {
    throw knowledgeError(
      "INVALID",
      `Agent "${agentId}" does not belong to workspace "${workspaceId}".`,
    );
  }

  const slug = extractAgentEngineerSlug({ labels: agent.labels, metadata: agent.metadata });
  if (!slug) {
    throw knowledgeError(
      "UNASSIGNED",
      `Agent "${agentId}" is not running as an assigned Engineer.`,
    );
  }

  return resolveEngineerAndAssignment(boundRes.value, slug);
}

/** Resolve an assigned Engineer from an active hook or tool agent context. */
export async function resolveAssignedAgentFromContext(
  paseo: PaseoApi,
  agent: {
    id: string;
    workspaceId: string | null;
    background: boolean;
    metadata: Readonly<Record<string, unknown>>;
  },
  backgroundDisabledMessage = "Background and dream agents are not permitted.",
): Promise<ResolvedAssignedAgent> {
  if (agent.background || isDreamAgent(agent)) {
    throw knowledgeError("DISABLED", backgroundDisabledMessage);
  }

  let slug = extractAgentEngineerSlug({ metadata: agent.metadata });
  let workspaceId = agent.workspaceId;

  if (!slug || !workspaceId) {
    const refreshed = await paseo.agents.ref(agent.id).refresh().catch(() => null);
    if (refreshed?.agent) {
      if (refreshed.agent.background || isDreamAgent(refreshed.agent)) {
        throw knowledgeError("DISABLED", backgroundDisabledMessage);
      }
      slug =
        slug ??
        extractAgentEngineerSlug({
          labels: refreshed.agent.labels,
          metadata: refreshed.agent.metadata,
        });
      workspaceId = workspaceId ?? refreshed.agent.workspaceId ?? null;
    }
  }

  if (!slug) {
    throw knowledgeError(
      "UNASSIGNED",
      "Current session is not running as an Engineer assigned to this project.",
    );
  }
  if (!workspaceId) {
    throw knowledgeError(
      "UNASSIGNED",
      "Current session is not attached to a registered Paseo workspace.",
    );
  }

  let bound: BoundProjectTarget;
  try {
    bound = await resolveBoundWorkspace(paseo, workspaceId);
  } catch (error) {
    throw knowledgeError(
      "UNASSIGNED",
      error instanceof Error ? error.message : String(error),
    );
  }

  return resolveEngineerAndAssignment(bound, slug);
}

export function mergeProfileOptions(
  profile: Pick<PaseoAgentProfile, "featureValues" | "options">,
): Record<string, unknown> {
  return {
    ...(profile.featureValues ?? {}),
    ...(profile.options ?? {}),
  };
}

export async function resolveAgentProfile(
  paseo: PaseoApi,
  profileId: string,
): Promise<PaseoAgentProfile | null> {
  const trimmed = profileId.trim();
  if (!trimmed) return null;
  const { config } = await paseo.config.get();
  return config.agentProfiles?.find((item) => item.id === trimmed) ?? null;
}

// ============================================================================
// Stat-validated in-memory JSON store for plugin operational files
// ============================================================================

async function statKeyForPath(filePath: string): Promise<string | null> {
  try {
    const st = await fs.lstat(filePath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    if (isEnoent(error)) return "ENOENT";
    return null;
  }
}

export function createCachedJsonStore<T>(
  getPath: () => string,
  empty: () => T,
  parse: (raw: unknown) => T,
) {
  let cached: { filePath: string; statKey: string; data: T } | null = null;

  return {
    invalidate(): void {
      cached = null;
    },
    async read(): Promise<T> {
      const filePath = getPath();
      const preStatKey = await statKeyForPath(filePath);
      if (
        preStatKey !== null &&
        cached &&
        cached.filePath === filePath &&
        cached.statKey === preStatKey
      ) {
        return structuredClone(cached.data);
      }
      if (preStatKey === "ENOENT") {
        const data = empty();
        cached = { filePath, statKey: preStatKey, data };
        return structuredClone(data);
      }
      try {
        const raw = await fs.readFile(filePath, "utf8");
        const data = parse(JSON.parse(raw));
        if (preStatKey !== null) {
          const postStatKey = await statKeyForPath(filePath);
          if (postStatKey !== null && postStatKey === preStatKey) {
            cached = { filePath, statKey: postStatKey, data };
          }
        }
        return structuredClone(data);
      } catch (error) {
        if (!isEnoent(error)) {
          console.error(`[paseo-engineers] Failed to read "${filePath}":`, error);
        }
        return empty();
      }
    },
    async write(data: T): Promise<void> {
      const filePath = getPath();
      await writeOperationalFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
      const statKey = await statKeyForPath(filePath);
      cached =
        statKey !== null
          ? {
              filePath,
              statKey,
              data: structuredClone(data),
            }
          : null;
    },
  };
}

// ============================================================================
// Validation & Target Resolution
// ============================================================================

export function validateEngineerSlugStrict(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!normalized || !ENGINEER_SLUG_REGEX.test(normalized)) {
    throw knowledgeError("INVALID", `Invalid engineer slug "${slug}".`);
  }
  return normalized;
}

function validateScopedId(id: string, label: string): string {
  if (typeof id !== "string" || id !== id.trim() || !SCOPED_ID_REGEX.test(id)) {
    throw knowledgeError(
      "INVALID",
      `Invalid ${label} id "${id}". Use lowercase letters, digits, hyphens, or underscores.`,
    );
  }
  return id;
}

export function validateTopicId(id: string): string {
  return validateScopedId(id, "topic");
}

export function validateSkillId(id: string): string {
  return validateScopedId(id, "skill");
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

export function validateKnowledgeFile(file: KnowledgeFile): void {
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
    case "decisions":
    case "archive":
      return file.kind;
    case "topic":
      return `topic:${file.id}`;
    case "skill":
      return `skill:${file.id}:${file.path}`;
  }
}

export function canonicalTargetKey(target: KnowledgeTarget): string {
  const slug = validateEngineerSlugStrict(target.engineerSlug);
  return target.scope === "project"
    ? `project:${path.resolve(target.projectPath)}:${slug}`
    : `global:${slug}`;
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

/** Build a ResolvedKnowledgeTarget directly when the project checkout path is already bound. */
export function buildBoundKnowledgeTarget(input: {
  scope: "project";
  projectPath: string;
  engineerSlug: string;
  engineer: EngineerConfig | null;
  assignment: ProjectEngineerAssignment | null;
  projectRootPath?: string | null;
  projectName?: string | null;
  parseError?: string;
}): ResolvedKnowledgeTarget;
export function buildBoundKnowledgeTarget(input: {
  scope: "global";
  engineerSlug: string;
  engineer: EngineerConfig | null;
}): ResolvedKnowledgeTarget;
export function buildBoundKnowledgeTarget(
  input:
    | {
        scope: "project";
        projectPath: string;
        engineerSlug: string;
        engineer: EngineerConfig | null;
        assignment: ProjectEngineerAssignment | null;
        projectRootPath?: string | null;
        projectName?: string | null;
        parseError?: string;
      }
    | {
        scope: "global";
        engineerSlug: string;
        engineer: EngineerConfig | null;
      },
): ResolvedKnowledgeTarget {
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
  const assignment = !input.parseError ? input.assignment : null;
  const assigned = Boolean(input.engineer && assignment && !input.parseError);
  return {
    target: { scope: "project", projectPath: canonicalPath, engineerSlug: slug },
    targetKey: `project:${canonicalPath}:${slug}`,
    rootDir: canonicalPath,
    engineer: input.engineer,
    assignment,
    assigned,
    memoryEnabled: Boolean(assigned && assignment && isProjectMemoryEnabled(assignment)),
    skillsEnabled: Boolean(assigned && assignment && isProjectSkillsEnabled(assignment)),
    muteGlobalMemory: Boolean(assignment && !isGlobalMemoryIncluded(assignment)),
    projectRootPath: input.projectRootPath ?? canonicalPath,
    projectName: input.projectName ?? null,
    ...(input.parseError ? { parseError: input.parseError } : {}),
  };
}

export async function resolveKnowledgeTarget(
  paseo: PaseoApi,
  rawTarget: KnowledgeTarget,
): Promise<ResolvedKnowledgeTarget> {
  const slug = validateEngineerSlugStrict(rawTarget.engineerSlug);

  if (rawTarget.scope === "global") {
    const engineer = await getEngineer(slug).catch(() => null);
    return buildBoundKnowledgeTarget({ scope: "global", engineerSlug: slug, engineer });
  }

  let bound: BoundProjectTarget;
  try {
    bound = await resolveBoundProjectPath(paseo, rawTarget.projectPath);
  } catch (error) {
    throw knowledgeError("INVALID", error instanceof Error ? error.message : String(error));
  }

  const [engineer, teamRead] = await Promise.all([
    getEngineer(slug).catch(() => null),
    readProjectTeam(bound.projectPath, bound.projectRootPath),
  ]);

  return buildBoundKnowledgeTarget({
    scope: "project",
    projectPath: bound.projectPath,
    engineerSlug: slug,
    engineer,
    assignment:
      !teamRead.parseError && Object.hasOwn(teamRead.config.engineers, slug)
        ? teamRead.config.engineers[slug]
        : null,
    projectRootPath: bound.projectRootPath,
    projectName: bound.projectName,
    ...(teamRead.parseError ? { parseError: teamRead.parseError } : {}),
  });
}

export function getKnowledgeBaseSegments(
  target: KnowledgeTarget,
  category: "memory" | "skills",
): string[] {
  const slug = validateEngineerSlugStrict(target.engineerSlug);
  if (target.scope === "project") {
    return category === "skills"
      ? [".paseo", "engineers", slug, "skills"]
      : [".paseo", "engineers", slug];
  }
  return category === "skills" ? ["skills", slug] : ["memory", slug];
}

export function getKnowledgeFileSegments(target: KnowledgeTarget, file: KnowledgeFile): string[] {
  validateKnowledgeFile(file);
  if (file.kind === "skill") {
    return [...getKnowledgeBaseSegments(target, "skills"), file.id, ...validateSkillRelativePath(file.path)];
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

export function getKnowledgeFilePath(
  rootDir: string,
  target: KnowledgeTarget,
  file: KnowledgeFile,
): string {
  const fullPath = path.join(rootDir, ...getKnowledgeFileSegments(target, file));
  assertContainedPath(rootDir, fullPath);
  return fullPath;
}

export function getSkillDirSegments(target: KnowledgeTarget, skillId: string): string[] {
  validateSkillId(skillId);
  return [...getKnowledgeBaseSegments(target, "skills"), skillId];
}

function assertContainedPath(rootDir: string, targetPath: string): void {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw knowledgeError("INVALID", `Path "${targetPath}" escapes allowed root "${rootDir}".`);
  }
}

// ============================================================================
// Safe filesystem walk & atomic I/O
// ============================================================================

export async function assertSafeWalk(
  rootDir: string,
  segments: readonly string[],
  mode: "read" | "write",
  leafKind: "file" | "dir",
): Promise<{ exists: boolean; fullPath: string; stat?: fsSync.Stats }> {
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
    current = path.join(current, segments[i]!);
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
          if (!isEexist(mkdirError)) throw mkdirError;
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
    return { exists: true, fullPath: leafPath, stat: leafStat };
  } catch (error) {
    if (isEnoent(error)) return { exists: false, fullPath: leafPath };
    throw error;
  }
}

async function readCheckedTextFile(
  fullPath: string,
  stat: fsSync.Stats,
  maxBytes: number,
  label = `File "${fullPath}"`,
): Promise<string> {
  if (stat.size > maxBytes) {
    throw knowledgeError("INVALID", `${label} exceeds maximum allowed size (${stat.size} > ${maxBytes} bytes).`);
  }
  const buf = await fs.readFile(fullPath);
  if (buf.byteLength > maxBytes) {
    throw knowledgeError("INVALID", `${label} exceeds maximum allowed size (${buf.byteLength} > ${maxBytes} bytes).`);
  }
  return buf.toString("utf8");
}

export async function readSafeTextFile(
  rootDir: string,
  segments: readonly string[],
  maxBytes: number,
): Promise<string | null> {
  const { exists, fullPath, stat } = await assertSafeWalk(rootDir, segments, "read", "file");
  if (!exists || !stat) return null;
  return readCheckedTextFile(fullPath, stat, maxBytes);
}

/**
 * Read a single leaf file directly inside a directory already verified by `assertSafeWalk`.
 * Saves re-walking ancestor directories on sibling reads while preserving containment,
 * symlink refusal, regular-file, and byte-size checks.
 */
export async function readVerifiedLeafTextFile(
  verifiedDirPath: string,
  filename: string,
  maxBytes: number,
): Promise<string | null> {
  const fullPath = path.join(verifiedDirPath, filename);
  assertContainedPath(verifiedDirPath, fullPath);
  let stat: fsSync.Stats;
  try {
    stat = await fs.lstat(fullPath);
  } catch (error) {
    if (isEnoent(error)) return null;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw knowledgeError("INVALID", `Refusing to access symlinked path "${fullPath}".`);
  }
  if (!stat.isFile()) {
    throw knowledgeError("INVALID", `Expected regular file at "${fullPath}".`);
  }
  return readCheckedTextFile(fullPath, stat, maxBytes);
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
  await writeTextFileAtomic(fullPath, text, {
    tempPrefix: TEMP_FILE_PREFIX,
    ensureDir: false,
    verifyBeforeRename: async () => {
      try {
        const existing = await fs.lstat(fullPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw knowledgeError("INVALID", `Refusing to replace non-regular file "${fullPath}".`);
        }
      } catch (error) {
        if (!isEnoent(error)) throw error;
      }
    },
  });
}

export async function deleteSafeTextFile(
  rootDir: string,
  segments: readonly string[],
  pruneWithinSegments?: readonly string[],
): Promise<boolean> {
  const { exists, fullPath } = await assertSafeWalk(rootDir, segments, "read", "file");
  if (!exists) return false;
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
        if ((await fs.readdir(dir)).length > 0) break;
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

/**
 * Clean up any leftover temp files or empty subdirectories inside a skill directory
 * after its tracked files have been deleted. Never follows symlinks.
 */
export async function cleanupSkillDirAfterDelete(
  rootDir: string,
  target: KnowledgeTarget,
  skillId: string,
): Promise<void> {
  const { exists, fullPath: skillRootPath } = await assertSafeWalk(
    rootDir,
    getSkillDirSegments(target, skillId),
    "read",
    "dir",
  );
  if (!exists) return;

  async function pruneDir(dirPath: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_PATH_DEPTH + 1) return;
    let entries: string[];
    try {
      entries = await fs.readdir(dirPath);
    } catch {
      return;
    }

    await Promise.all(
      entries.map(async (name) => {
        const entryPath = path.join(dirPath, name);
        assertContainedPath(skillRootPath, entryPath);
        const stat = await fs.lstat(entryPath).catch(() => null);
        if (!stat || stat.isSymbolicLink()) return;
        if (stat.isDirectory()) {
          await pruneDir(entryPath, depth + 1);
        } else if (stat.isFile() && name.startsWith(TEMP_FILE_PREFIX)) {
          await fs.unlink(entryPath).catch(() => {});
        }
      }),
    );

    try {
      if ((await fs.readdir(dirPath)).length === 0) {
        await fs.rmdir(dirPath);
      }
    } catch {
      // Ignore concurrent modifications.
    }
  }

  await pruneDir(skillRootPath, 1);
}

export async function writeOperationalFileAtomic(filePath: string, content: string): Promise<void> {
  await writeTextFileAtomic(filePath, content, { tempPrefix: TEMP_FILE_PREFIX });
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
        if (raw[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) return {};
  const endIdx = lines.findIndex((line, idx) => idx > 0 && /^---[ \t]*$/.test(line));
  if (endIdx === -1) return {};

  let name: string | undefined;
  let description: string | undefined;
  for (let i = 1; i < endIdx; i += 1) {
    const match = (lines[i] ?? "").match(/^(name|description)\s*:\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    const withoutComment = stripYamlInlineComment(match[2] ?? "").trim();

    let resolvedVal = "";
    const blockMatch = withoutComment.match(/^([|>])([+-])?(\d*)$/);
    if (blockMatch) {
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
        if (baseIndent === null) baseIndent = indentLen;
        else if (indentLen < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        j += 1;
      }
      i = j - 1;
      while (blockLines.length > 0 && blockLines[blockLines.length - 1] === "") {
        blockLines.pop();
      }
      if (blockMatch[1] === ">") {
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
        if (current.length > 0) paragraphs.push(current.join(" "));
        resolvedVal = paragraphs.join("\n").trim();
      } else {
        resolvedVal = blockLines.join("\n").trim();
      }
    } else {
      let rawVal = withoutComment;
      if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
        try {
          const parsed = JSON.parse(rawVal);
          if (typeof parsed === "string") rawVal = parsed;
        } catch {
          rawVal = rawVal.slice(1, -1);
        }
      } else if (rawVal.length >= 2 && rawVal.startsWith("'") && rawVal.endsWith("'")) {
        rawVal = rawVal.slice(1, -1).replace(/''/g, "'");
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
  if (!exists) return new Map<string, string>();

  const collected: Array<[string, string]> = [];

  async function walk(dirPath: string, relPrefix: string, depth: number): Promise<void> {
    if (depth > MAX_SKILL_PATH_DEPTH) {
      throw knowledgeError("INVALID", `Skill "${skillId}" exceeds maximum directory depth.`);
    }
    const entries = (await fs.readdir(dirPath)).filter((name) => !name.startsWith(TEMP_FILE_PREFIX));
    await Promise.all(
      entries.map(async (entryName) => {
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
            return;
          }
          await walk(entryPath, nextRel, depth + 1);
        } else if (stat.isFile()) {
          try {
            validateSkillRelativePath(nextRel);
          } catch {
            return;
          }
          const text = await readCheckedTextFile(
            entryPath,
            stat,
            MAX_SKILL_FILE_BYTES,
            `Skill file "${nextRel}" in "${skillId}"`,
          );
          collected.push([nextRel, text]);
        } else {
          throw knowledgeError("INVALID", `Refusing to access non-regular entry "${entryPath}" in skill "${skillId}".`);
        }
      }),
    );
  }

  await walk(skillRootPath, "", 1);
  collected.sort((a, b) => compareCodeUnits(a[0], b[0]));
  return new Map(collected);
}

export function computeSkillRootRevision(files: ReadonlyMap<string, string>): string | null {
  if (files.size === 0) return null;
  const sortedPaths = Array.from(files.keys()).sort(compareCodeUnits);
  return sha256Text(
    JSON.stringify({
      files: sortedPaths.map((relPath) => [relPath, sha256Text(files.get(relPath)!)]),
    }),
  );
}

/** Build ordered delete changes for a whole skill (supporting files first, SKILL.md last). */
export function buildSkillDeleteChanges(
  skillId: string,
  tree: ReadonlyMap<string, string>,
): Array<{ file: KnowledgeFile; before: string | null; after: string | null }> {
  const sortedPaths = Array.from(tree.keys()).sort((a, b) => {
    if (a === SKILL_ROOT_FILENAME) return 1;
    if (b === SKILL_ROOT_FILENAME) return -1;
    return compareCodeUnits(a, b);
  });
  return sortedPaths.map((relPath) => ({
    file: { kind: "skill", id: skillId, path: relPath },
    before: tree.get(relPath)!,
    after: null,
  }));
}

async function listValidatedEntriesInDir(
  dirPath: string,
  expectKind: "dir" | "file",
  label: string,
  extractId: (name: string) => string | null,
): Promise<string[]> {
  const names = (await fs.readdir(dirPath)).sort(compareCodeUnits);
  const candidates: Array<{ name: string; id: string }> = [];
  for (const name of names) {
    const id = extractId(name);
    if (id !== null) candidates.push({ name, id });
  }
  const checked = await Promise.all(
    candidates.map(async ({ name, id }) => {
      const entryPath = path.join(dirPath, name);
      const stat = await fs.lstat(entryPath);
      if (stat.isSymbolicLink()) {
        throw knowledgeError("INVALID", `Refusing to access symlinked ${label} "${entryPath}".`);
      }
      const matches = expectKind === "dir" ? stat.isDirectory() : stat.isFile();
      return matches ? id : null;
    }),
  );
  return checked.filter((id): id is string => id !== null);
}

export async function listSkillIdsInScope(
  rootDir: string,
  target: KnowledgeTarget,
): Promise<string[]> {
  const { exists, fullPath } = await assertSafeWalk(
    rootDir,
    getKnowledgeBaseSegments(target, "skills"),
    "read",
    "dir",
  );
  if (!exists) return [];
  return listValidatedEntriesInDir(fullPath, "dir", "skill directory", (name) =>
    !name.startsWith(".") && SCOPED_ID_REGEX.test(name) ? name : null,
  );
}

export async function listTopicIdsInScope(
  rootDir: string,
  target: KnowledgeTarget,
): Promise<string[]> {
  const { exists, fullPath } = await assertSafeWalk(
    rootDir,
    [...getKnowledgeBaseSegments(target, "memory"), "memory"],
    "read",
    "dir",
  );
  if (!exists) return [];
  return listValidatedEntriesInDir(fullPath, "file", "topic file", (name) => {
    if (!name.endsWith(".md") || name.startsWith(".")) return null;
    const stem = name.slice(0, -3);
    return SCOPED_ID_REGEX.test(stem) ? stem : null;
  });
}

export interface LoadedSkillEntry {
  id: string;
  name: string;
  description: string;
  skillMdPath: string;
  rootRevision: string;
  files: string[];
}

/** Load and parse all valid skills in a scope in parallel, preserving deterministic sorted order. */
export async function loadSkillsInScope(
  rootDir: string,
  target: KnowledgeTarget,
  options?: { skipErrors?: boolean; logLabel?: string },
): Promise<LoadedSkillEntry[]> {
  let ids: string[];
  try {
    ids = await listSkillIdsInScope(rootDir, target);
  } catch (error) {
    if (!options?.skipErrors) throw error;
    console.error(`[paseo-engineers] Failed to list ${options.logLabel ?? target.scope} skills:`, error);
    return [];
  }

  const loaded = await Promise.all(
    ids.map(async (id): Promise<LoadedSkillEntry | null> => {
      try {
        const tree = await readSkillTreeFiles(rootDir, target, id);
        const skillMd = tree.get(SKILL_ROOT_FILENAME);
        if (skillMd === undefined) return null;
        const rootRevision = computeSkillRootRevision(tree);
        if (!rootRevision) return null;
        const fm = parseSkillFrontmatter(skillMd);
        return {
          id,
          name: fm.name || id,
          description: fm.description || "",
          skillMdPath: getKnowledgeFilePath(rootDir, target, {
            kind: "skill",
            id,
            path: SKILL_ROOT_FILENAME,
          }),
          rootRevision,
          files: Array.from(tree.keys()).sort(compareCodeUnits),
        };
      } catch (error) {
        if (!options?.skipErrors) throw error;
        console.error(
          `[paseo-engineers] Skipping unreadable ${options.logLabel ?? target.scope} skill "${id}":`,
          error,
        );
        return null;
      }
    }),
  );

  return loaded.filter((item): item is LoadedSkillEntry => item !== null);
}

/** Read core memory files (`memory.md`, `decisions.md`, optional `decisions-archive.md` & topic IDs) with a single ancestor walk and parallel leaf reads. */
export async function readMemoryCoreFiles(
  rootDir: string,
  target: KnowledgeTarget,
  options?: { includeArchive?: boolean; includeTopics?: boolean },
): Promise<{
  memory: string | null;
  decisions: string | null;
  archive: string | null;
  topicIds: string[];
}> {
  const baseWalk = await assertSafeWalk(
    rootDir,
    getKnowledgeBaseSegments(target, "memory"),
    "read",
    "dir",
  );
  if (!baseWalk.exists) {
    return { memory: null, decisions: null, archive: null, topicIds: [] };
  }

  const [memory, decisions, archive, topicIds] = await Promise.all([
    readVerifiedLeafTextFile(baseWalk.fullPath, "memory.md", MAX_MEMORY_FILE_BYTES),
    readVerifiedLeafTextFile(baseWalk.fullPath, "decisions.md", MAX_MEMORY_FILE_BYTES),
    options?.includeArchive
      ? readVerifiedLeafTextFile(baseWalk.fullPath, "decisions-archive.md", MAX_MEMORY_FILE_BYTES)
      : Promise.resolve(null),
    options?.includeTopics
      ? (async () => {
          const topicsPath = path.join(baseWalk.fullPath, "memory");
          assertContainedPath(baseWalk.fullPath, topicsPath);
          try {
            const st = await fs.lstat(topicsPath);
            if (st.isSymbolicLink()) {
              throw knowledgeError("INVALID", `Refusing to access symlinked path "${topicsPath}".`);
            }
            if (!st.isDirectory()) {
              throw knowledgeError("INVALID", `Expected directory at "${topicsPath}".`);
            }
          } catch (error) {
            if (isEnoent(error)) return [];
            throw error;
          }
          return listValidatedEntriesInDir(topicsPath, "file", "topic file", (name) => {
            if (!name.endsWith(".md") || name.startsWith(".")) return null;
            const stem = name.slice(0, -3);
            return SCOPED_ID_REGEX.test(stem) ? stem : null;
          });
        })()
      : Promise.resolve([]),
  ]);

  return { memory, decisions, archive, topicIds };
}

export async function readKnowledgeFileWithRevision(
  resolved: ResolvedKnowledgeTarget,
  file: KnowledgeFile,
): Promise<{ text: string | null; revision: string | null }> {
  validateKnowledgeFile(file);

  if (isSkillRootFile(file)) {
    const tree = await readSkillTreeFiles(resolved.rootDir, resolved.target, file.id);
    const text = tree.get(SKILL_ROOT_FILENAME) ?? null;
    const revision = computeSkillRootRevision(tree);
    return { text, revision };
  }

  const text = await readSafeTextFile(
    resolved.rootDir,
    getKnowledgeFileSegments(resolved.target, file),
    maxBytesForKnowledgeFile(file),
  );
  return text === null ? { text: null, revision: null } : { text, revision: sha256Text(text) };
}

export async function listKnowledgeItemsForTarget(
  resolved: ResolvedKnowledgeTarget,
): Promise<KnowledgeItem[]> {
  const [core, skillIds] = await Promise.all([
    readMemoryCoreFiles(resolved.rootDir, resolved.target, {
      includeArchive: true,
      includeTopics: true,
    }),
    listSkillIdsInScope(resolved.rootDir, resolved.target),
  ]);

  const topicsDir = path.join(
    resolved.rootDir,
    ...getKnowledgeBaseSegments(resolved.target, "memory"),
    "memory",
  );

  const [topicTexts, skillTrees] = await Promise.all([
    Promise.all(
      core.topicIds.map((id) =>
        readVerifiedLeafTextFile(topicsDir, `${id}.md`, MAX_MEMORY_FILE_BYTES),
      ),
    ),
    Promise.all(skillIds.map((id) => readSkillTreeFiles(resolved.rootDir, resolved.target, id))),
  ]);

  const items: KnowledgeItem[] = [];
  const pushTextItem = (file: KnowledgeFile, text: string | null) => {
    if (text === null) return;
    items.push({ file, revision: sha256Text(text), bytes: Buffer.byteLength(text, "utf8") });
  };

  pushTextItem({ kind: "memory" }, core.memory);
  pushTextItem({ kind: "decisions" }, core.decisions);
  pushTextItem({ kind: "archive" }, core.archive);

  for (let i = 0; i < core.topicIds.length; i += 1) {
    pushTextItem({ kind: "topic", id: core.topicIds[i]! }, topicTexts[i] ?? null);
  }

  for (let i = 0; i < skillIds.length; i += 1) {
    const id = skillIds[i]!;
    const tree = skillTrees[i]!;
    if (tree.size === 0) continue;
    const rootRevision = computeSkillRootRevision(tree);
    const skillMd = tree.get(SKILL_ROOT_FILENAME);

    if (skillMd !== undefined && rootRevision !== null) {
      const fm = parseSkillFrontmatter(skillMd);
      items.push({
        file: { kind: "skill", id, path: SKILL_ROOT_FILENAME },
        revision: rootRevision,
        bytes: Buffer.byteLength(skillMd, "utf8"),
        ...(fm.description ? { description: fm.description } : {}),
      });
    }

    for (const [relPath, content] of tree.entries()) {
      if (relPath === SKILL_ROOT_FILENAME) continue;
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
  if (text.length === 0) {
    return { lines: 0, bytes: 0, exceedsLimit: false };
  }
  const bytes = Buffer.byteLength(text, "utf8");
  let newlines = 0;
  let idx = -1;
  while ((idx = text.indexOf("\n", idx + 1)) !== -1) {
    newlines += 1;
  }
  const lines = text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1;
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
  const metrics = measureActiveFile(text);
  if (!metrics.exceedsLimit) {
    return {
      text,
      truncated: false,
      totalLines: metrics.lines,
      totalBytes: metrics.bytes,
      includedLines: metrics.lines,
      includedBytes: metrics.bytes,
    };
  }

  const rawParts = text.split("\n");
  const logicalLines = text.endsWith("\n") ? rawParts.slice(0, -1) : rawParts;
  const kept: string[] = [];
  let usedBytes = 0;
  for (let i = 0; i < logicalLines.length && kept.length < ACTIVE_FILE_MAX_LINES; i += 1) {
    const line = logicalLines[i]!;
    const lineBytes = Buffer.byteLength(line, "utf8");
    const sepBytes = kept.length > 0 ? 1 : 0;
    if (usedBytes + sepBytes + lineBytes > ACTIVE_FILE_MAX_BYTES) break;
    kept.push(line);
    usedBytes += sepBytes + lineBytes;
  }

  if (kept.length === 0 && logicalLines.length > 0) {
    // First line alone exceeds byte budget: emit a UTF-8-safe byte prefix so content is never silently blanked.
    const lineBuf = Buffer.from(logicalLines[0]!, "utf8");
    let end = Math.min(ACTIVE_FILE_MAX_BYTES, lineBuf.length);
    while (end > 0 && end < lineBuf.length && (lineBuf[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    const sliced = lineBuf.subarray(0, end).toString("utf8");
    return {
      text: sliced,
      truncated: true,
      totalLines: metrics.lines,
      totalBytes: metrics.bytes,
      includedLines: 1,
      includedBytes: Buffer.byteLength(sliced, "utf8"),
    };
  }

  return {
    text: kept.join("\n"),
    truncated: true,
    totalLines: metrics.lines,
    totalBytes: metrics.bytes,
    includedLines: kept.length,
    includedBytes: usedBytes,
  };
}
