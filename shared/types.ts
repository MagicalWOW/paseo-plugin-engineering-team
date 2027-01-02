import { z } from "zod";
import {
  RESERVED_SLASH_COMMANDS,
  VALID_SLASH_COMMAND_NAME,
  toSlashCommandName,
} from "./slash-commands.mjs";

export { RESERVED_SLASH_COMMANDS, VALID_SLASH_COMMAND_NAME, toSlashCommandName };

export const WORKER_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export const WORKER_LABEL_KEY = "factory/worker";
export const WORKER_NAME_LABEL_KEY = "factory/name";
export const WORKER_TEAMS_LABEL_KEY = "factory/teams";
export const WORKER_METADATA_KEY = "factory";
export const INITIAL_WORKER_METADATA_KEY = "factory.initial";

export const ROUTING_TIMELINE_KIND = "worker-routing";
export const ROUTING_TIMELINE_VERSION = 1;

const ProviderOptionValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

export type ProviderOptionValue = z.infer<typeof ProviderOptionValueSchema>;

export const ModelConfigModeSchema = z.enum(["profile", "custom"]);
export type ModelConfigMode = z.infer<typeof ModelConfigModeSchema>;

export const WorkerConfigSchema = z.object({
  slug: z.string().min(1).regex(WORKER_SLUG_REGEX),
  name: z.string().min(1),
  teams: z.array(z.string().min(1)).default([]),
  goal: z.string().default(""),
  jobDescription: z.string().default(""),
  successCriteria: z.string().default(""),
  whenToCall: z.string().default(""),
  whatNotToDo: z.string().default(""),
  modelConfigMode: ModelConfigModeSchema.default("custom"),
  agentProfileId: z.string().default(""),
  provider: z.string().default(""),
  model: z.string().default(""),
  modeId: z.string().default(""),
  thinkingOptionId: z.string().default(""),
  providerOptions: z.record(z.string(), ProviderOptionValueSchema).default({}),
  globalMemoryEnabled: z.boolean().optional(),
  globalSkillsEnabled: z.boolean().optional(),
});

export type WorkerConfig = z.infer<typeof WorkerConfigSchema>;

export const ProjectWorkerAssignmentSchema = z.object({
  default: z.boolean().optional(),
  projectMemoryEnabled: z.boolean().optional(),
  muteGlobalMemory: z.boolean().optional(),
  projectSkillsEnabled: z.boolean().optional(),
});

export type ProjectWorkerAssignment = z.infer<typeof ProjectWorkerAssignmentSchema>;

export const ProjectWorkforceConfigSchema = z.object({
  version: z.literal(1).default(1),
  workers: z.record(z.string(), ProjectWorkerAssignmentSchema).default({}),
});

export type ProjectWorkforceConfig = z.infer<typeof ProjectWorkforceConfigSchema>;

export const ProjectWorkforceResultSchema = z.object({
  config: ProjectWorkforceConfigSchema,
  configPath: z.string(),
  exists: z.boolean(),
  parseError: z.string().optional(),
});

export type ProjectWorkforceResult = z.infer<typeof ProjectWorkforceResultSchema>;

export const ProjectWorkforceSummarySchema = z.object({
  projectId: z.string(),
  projectPath: z.string(),
  assignedCount: z.number().int().nonnegative().nullable(),
  defaultSlug: z.string().nullable(),
  status: z.enum(["ok", "invalid", "unavailable"]),
});
export type ProjectWorkforceSummary = z.infer<typeof ProjectWorkforceSummarySchema>;

/** Return the slug of the default Worker for a project, or null if none is set. */
export function getDefaultProjectWorkerSlug(config: ProjectWorkforceConfig): string | null {
  for (const [slug, assignment] of Object.entries(config.workers)) {
    if (assignment.default === true) {
      return slug;
    }
  }
  return null;
}

/** Return true unless global memory is explicitly disabled (`false`). */
export function isGlobalMemoryEnabled(
  worker: Pick<WorkerConfig, "globalMemoryEnabled">,
): boolean {
  return worker.globalMemoryEnabled !== false;
}

/** Return true unless global skills are explicitly disabled (`false`). */
export function isGlobalSkillsEnabled(
  worker: Pick<WorkerConfig, "globalSkillsEnabled">,
): boolean {
  return worker.globalSkillsEnabled !== false;
}

/** Return true unless project memory is explicitly disabled (`false`). */
export function isProjectMemoryEnabled(
  assignment: Pick<ProjectWorkerAssignment, "projectMemoryEnabled">,
): boolean {
  return assignment.projectMemoryEnabled !== false;
}

/** Return true unless global memory is explicitly muted (`true`) in this project. */
export function isGlobalMemoryIncluded(
  assignment: Pick<ProjectWorkerAssignment, "muteGlobalMemory">,
): boolean {
  return assignment.muteGlobalMemory !== true;
}

/** Return true unless project skills are explicitly disabled (`false`). */
export function isProjectSkillsEnabled(
  assignment: Pick<ProjectWorkerAssignment, "projectSkillsEnabled">,
): boolean {
  return assignment.projectSkillsEnabled !== false;
}

const ActiveWorkerInstanceSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string().nullable().optional(),
  title: z.string().nullable(),
  status: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
});

export type ActiveWorkerInstance = z.infer<typeof ActiveWorkerInstanceSchema>;

export const WorkspaceWorkerEntrySchema = z.object({
  worker: WorkerConfigSchema,
  isDefault: z.boolean().optional(),
  activeInstances: z.array(ActiveWorkerInstanceSchema),
});

export type WorkspaceWorkerEntry = z.infer<typeof WorkspaceWorkerEntrySchema>;

export const TeamSummarySchema = z.object({
  name: z.string(),
  slug: z.string(),
  workerSlugs: z.array(z.string()),
  activeCount: z.number().int().nonnegative(),
});

export type TeamSummary = z.infer<typeof TeamSummarySchema>;

export const RoutingDeliverySchema = z.object({
  targetType: z.enum(["worker", "team"]),
  targetHandle: z.string(),
  workerSlug: z.string(),
  workerName: z.string(),
  agentId: z.string(),
  action: z.enum(["started", "messaged"]),
});

export type RoutingDelivery = z.infer<typeof RoutingDeliverySchema>;

export const RoutingTimelineDataSchema = z.object({
  source: z.enum(["mention", "slash", "tool", "ui"]),
  summary: z.string(),
  deliveries: z.array(RoutingDeliverySchema),
  warnings: z.array(z.string()).default([]),
});

export type RoutingTimelineData = z.infer<typeof RoutingTimelineDataSchema>;

export const WorkerAgentMetadataSchema = z.object({
  workerSlug: z.string().min(1),
  workerName: z.string().min(1).optional(),
  teams: z.array(z.string()).optional(),
  projectId: z.string().nullable().optional(),
  inlineContextInjected: z.boolean().optional(),
  pendingInlineContext: z.boolean().optional(),
  contextFingerprint: z.string().optional(),
});

export const KnowledgeTargetSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("project"),
    projectPath: z.string().min(1),
    workerSlug: z.string().min(1),
  }),
  z.object({
    scope: z.literal("global"),
    workerSlug: z.string().min(1),
  }),
]);

export type KnowledgeTarget = z.infer<typeof KnowledgeTargetSchema>;

export const KnowledgeFileSchema = z.union([
  z.object({
    kind: z.enum(["memory", "decisions", "archive"]),
  }),
  z.object({
    kind: z.literal("topic"),
    id: z.string().min(1),
  }),
  z.object({
    kind: z.literal("skill"),
    id: z.string().min(1),
    path: z.string().min(1),
  }),
]);

export type KnowledgeFile = z.infer<typeof KnowledgeFileSchema>;

export const KnowledgeItemSchema = z.object({
  file: KnowledgeFileSchema,
  revision: z.string(),
  bytes: z.number().int().nonnegative(),
  description: z.string().optional(),
});

export type KnowledgeItem = z.infer<typeof KnowledgeItemSchema>;

export const DreamConfigSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("inherit"),
  }),
  z.object({
    mode: z.literal("profile"),
    profileId: z.string().min(1),
  }),
  z.object({
    mode: z.literal("custom"),
    provider: z.string().min(1),
    model: z.string(),
  }),
]);

export type DreamConfig = z.infer<typeof DreamConfigSchema>;

export const DreamStateSchema = z.object({
  status: z.enum(["idle", "queued", "running", "completed", "failed", "canceled"]),
  jobId: z.string().nullable(),
  error: z.string().nullable(),
});

export type DreamState = z.infer<typeof DreamStateSchema>;

export const JournalEntrySchema = z.object({
  id: z.string(),
  at: z.number(),
  source: z.enum(["ui", "agent", "disk", "dream", "undo"]),
  agentId: z.string().nullable(),
  files: z.array(KnowledgeFileSchema),
  canUndo: z.boolean(),
});

export type JournalEntry = z.infer<typeof JournalEntrySchema>;

export const JournalChangeSchema = z.object({
  file: KnowledgeFileSchema,
  before: z.string().nullable(),
  after: z.string().nullable(),
});

export type JournalChange = z.infer<typeof JournalChangeSchema>;

/** Convert any display name or team name into a clean lowercase slug. */
export function slugify(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

/** Deduplicate and trim a list of team labels while keeping first-seen display casing. */
export function normalizeTeams(teams: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of teams) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = slugify(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Return unique lowercase team slugs for a worker. */
export function workerTeamSlugs(worker: Pick<WorkerConfig, "teams">): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const team of worker.teams) {
    const slug = slugify(team);
    if (slug && !seen.has(slug)) {
      seen.add(slug);
      out.push(slug);
    }
  }
  return out;
}

/** Format provider and optional model as `provider/model`. */
export function formatProviderModelSpec(provider: string, model?: string): string {
  const cleanProvider = provider.trim();
  const cleanModel = model?.trim();
  return cleanModel ? `${cleanProvider}/${cleanModel}` : cleanProvider;
}

/**
 * Create a non-colliding copy of a global Worker definition.
 * Generates `<Name> Copy` / `<slug>-copy` (or `<Name> Copy 2` / `<slug>-copy-2`, ...).
 */
export function buildDuplicateWorker(
  source: WorkerConfig,
  existingSlugs: readonly string[],
): WorkerConfig {
  const used = new Set(existingSlugs.map((s) => s.toLowerCase()));
  const baseSlug = source.slug.replace(/-copy(?:-\d+)?$/, "") || source.slug;
  const baseName = source.name.replace(/\s+Copy(?:\s+\d+)?$/, "").trim() || source.name;

  let index = 1;
  let nextSlug = `${baseSlug}-copy`;
  let nextName = `${baseName} Copy`;

  while (used.has(nextSlug.toLowerCase())) {
    index += 1;
    nextSlug = `${baseSlug}-copy-${index}`;
    nextName = `${baseName} Copy ${index}`;
  }

  return {
    ...source,
    slug: nextSlug,
    name: nextName,
    teams: [...source.teams],
    providerOptions: { ...source.providerOptions },
  };
}

const CODE_BLOCK_REGEX = /```[\s\S]*?```|`[^`\n]+`/g;
const MENTION_REGEX =
  /(?:^|[\s([{<"'.,;:!?])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})(?=$|[\s)\]}>"'.,;:!?/])/g;

/** Strip fenced code blocks and inline code spans in a single pass. */
export function stripCodeBlocks(text: string): string {
  return text.includes("`") ? text.replace(CODE_BLOCK_REGEX, " ") : text;
}

/**
 * Extract unique lowercase `@handle` mentions from anywhere in a message
 * (beginning, middle, or end), ignoring fenced code blocks, inline code,
 * and email addresses like `name@example.com`.
 */
export function extractMentions(
  text: string,
  options?: { codeStripped?: boolean },
): string[] {
  if (!text || !text.includes("@")) return [];

  const sanitized = options?.codeStripped ? text : stripCodeBlocks(text);
  if (sanitized !== text && !sanitized.includes("@")) return [];

  const seen = new Set<string>();
  const handles: string[] = [];
  MENTION_REGEX.lastIndex = 0;
  for (let match: RegExpExecArray | null; (match = MENTION_REGEX.exec(sanitized)) !== null; ) {
    const raw = match[1]?.toLowerCase();
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      handles.push(raw);
    }
  }
  return handles;
}
