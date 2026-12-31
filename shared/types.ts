import { z } from "zod";
import {
  RESERVED_SLASH_COMMANDS,
  VALID_SLASH_COMMAND_NAME,
  toSlashCommandName,
} from "./slash-commands.mjs";

export { RESERVED_SLASH_COMMANDS, VALID_SLASH_COMMAND_NAME, toSlashCommandName };

export const ENGINEER_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export const ENGINEER_LABEL_KEY = "paseo-engineers/engineer";
export const ENGINEER_NAME_LABEL_KEY = "paseo-engineers/name";
export const ENGINEER_GUILDS_LABEL_KEY = "paseo-engineers/guilds";
export const ENGINEER_METADATA_KEY = "paseo-engineers";
export const INITIAL_ENGINEER_METADATA_KEY = "paseo-engineers.initial";

export const ROUTING_TIMELINE_KIND = "engineer-routing";
export const ROUTING_TIMELINE_VERSION = 1;

export const ProviderOptionValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

export type ProviderOptionValue = z.infer<typeof ProviderOptionValueSchema>;

export const ModelConfigModeSchema = z.enum(["profile", "custom"]);
export type ModelConfigMode = z.infer<typeof ModelConfigModeSchema>;

export const EngineerConfigSchema = z.object({
  slug: z.string().min(1).regex(ENGINEER_SLUG_REGEX),
  name: z.string().min(1),
  guilds: z.array(z.string().min(1)).default([]),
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

export type EngineerConfig = z.infer<typeof EngineerConfigSchema>;

export const ProjectEngineerAssignmentSchema = z.object({
  instructions: z.string().default(""),
  default: z.boolean().optional(),
  projectMemoryEnabled: z.boolean().optional(),
  muteGlobalMemory: z.boolean().optional(),
  projectSkillsEnabled: z.boolean().optional(),
});

export type ProjectEngineerAssignment = z.infer<typeof ProjectEngineerAssignmentSchema>;

export const ProjectTeamConfigSchema = z.object({
  version: z.literal(1).default(1),
  engineers: z.record(z.string(), ProjectEngineerAssignmentSchema).default({}),
});

export type ProjectTeamConfig = z.infer<typeof ProjectTeamConfigSchema>;

export const ProjectTeamResultSchema = z.object({
  config: ProjectTeamConfigSchema,
  configPath: z.string(),
  exists: z.boolean(),
  parseError: z.string().optional(),
});

export type ProjectTeamResult = z.infer<typeof ProjectTeamResultSchema>;

export const ProjectTeamSummaryStatusSchema = z.enum(["ok", "invalid", "unavailable"]);
export type ProjectTeamSummaryStatus = z.infer<typeof ProjectTeamSummaryStatusSchema>;

export const ProjectTeamSummarySchema = z.object({
  projectId: z.string(),
  projectPath: z.string(),
  assignedCount: z.number().int().nonnegative().nullable(),
  defaultSlug: z.string().nullable(),
  status: ProjectTeamSummaryStatusSchema,
});
export type ProjectTeamSummary = z.infer<typeof ProjectTeamSummarySchema>;

/** Return the slug of the default Engineer for a project, or null if none is set. */
export function getDefaultProjectEngineerSlug(config: ProjectTeamConfig): string | null {
  for (const [slug, assignment] of Object.entries(config.engineers)) {
    if (assignment.default === true) {
      return slug;
    }
  }
  return null;
}

/** Return true unless global memory is explicitly disabled (`false`). */
export function isGlobalMemoryEnabled(
  engineer: Pick<EngineerConfig, "globalMemoryEnabled">,
): boolean {
  return engineer.globalMemoryEnabled !== false;
}

/** Return true unless global skills are explicitly disabled (`false`). */
export function isGlobalSkillsEnabled(
  engineer: Pick<EngineerConfig, "globalSkillsEnabled">,
): boolean {
  return engineer.globalSkillsEnabled !== false;
}

/** Return true unless project memory is explicitly disabled (`false`). */
export function isProjectMemoryEnabled(
  assignment: Pick<ProjectEngineerAssignment, "projectMemoryEnabled">,
): boolean {
  return assignment.projectMemoryEnabled !== false;
}

/** Return true unless global memory is explicitly muted (`true`) in this project. */
export function isGlobalMemoryIncluded(
  assignment: Pick<ProjectEngineerAssignment, "muteGlobalMemory">,
): boolean {
  return assignment.muteGlobalMemory !== true;
}

/** Return true unless project skills are explicitly disabled (`false`). */
export function isProjectSkillsEnabled(
  assignment: Pick<ProjectEngineerAssignment, "projectSkillsEnabled">,
): boolean {
  return assignment.projectSkillsEnabled !== false;
}

export const ActiveEngineerInstanceSchema = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string().nullable().optional(),
  title: z.string().nullable(),
  status: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
});

export type ActiveEngineerInstance = z.infer<typeof ActiveEngineerInstanceSchema>;

export const WorkspaceEngineerEntrySchema = z.object({
  engineer: EngineerConfigSchema,
  projectInstructions: z.string(),
  isDefault: z.boolean().optional(),
  activeInstances: z.array(ActiveEngineerInstanceSchema),
});

export type WorkspaceEngineerEntry = z.infer<typeof WorkspaceEngineerEntrySchema>;

export const GuildSummarySchema = z.object({
  name: z.string(),
  slug: z.string(),
  engineerSlugs: z.array(z.string()),
  activeCount: z.number().int().nonnegative(),
});

export type GuildSummary = z.infer<typeof GuildSummarySchema>;

export const RoutingDeliverySchema = z.object({
  targetType: z.enum(["engineer", "guild"]),
  targetHandle: z.string(),
  engineerSlug: z.string(),
  engineerName: z.string(),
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

export const EngineerAgentMetadataSchema = z.object({
  engineerSlug: z.string().min(1),
  engineerName: z.string().min(1).optional(),
  guilds: z.array(z.string()).optional(),
  projectId: z.string().nullable().optional(),
  inlineContextInjected: z.boolean().optional(),
  pendingInlineContext: z.boolean().optional(),
  contextFingerprint: z.string().optional(),
});

export type EngineerAgentMetadata = z.infer<typeof EngineerAgentMetadataSchema>;

export const KnowledgeTargetSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("project"),
    projectPath: z.string().min(1),
    engineerSlug: z.string().min(1),
  }),
  z.object({
    scope: z.literal("global"),
    engineerSlug: z.string().min(1),
  }),
  z.object({
    scope: z.literal("shared"),
  }),
]);

export type KnowledgeTarget = z.infer<typeof KnowledgeTargetSchema>;

export const MemoryTargetSchema = z.discriminatedUnion("scope", [
  z.object({
    scope: z.literal("project"),
    projectPath: z.string().min(1),
    engineerSlug: z.string().min(1),
  }),
  z.object({
    scope: z.literal("global"),
    engineerSlug: z.string().min(1),
  }),
]);

export type MemoryTarget = z.infer<typeof MemoryTargetSchema>;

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
  enabled: z.boolean().optional(),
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
  beforeEnabled: z.boolean().optional(),
  afterEnabled: z.boolean().optional(),
});

export type JournalChange = z.infer<typeof JournalChangeSchema>;

/** Convert any display name or guild name into a clean lowercase slug. */
export function slugify(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  return normalized;
}

/** Deduplicate and trim a list of guild labels while keeping first-seen display casing. */
export function normalizeGuilds(guilds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of guilds) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = slugify(trimmed);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** Return unique lowercase guild slugs for an engineer. */
export function engineerGuildSlugs(engineer: Pick<EngineerConfig, "guilds">): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const guild of engineer.guilds) {
    const slug = slugify(guild);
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
 * Create a non-colliding copy of a global Engineer definition.
 * Generates `<Name> Copy` / `<slug>-copy` (or `<Name> Copy 2` / `<slug>-copy-2`, ...).
 */
export function buildDuplicateEngineer(
  source: EngineerConfig,
  existingSlugs: readonly string[],
): EngineerConfig {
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
    guilds: [...source.guilds],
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
