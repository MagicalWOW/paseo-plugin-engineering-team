import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DreamConfigSchema,
  DreamStateSchema,
  EngineerConfigSchema,
  GuildSummarySchema,
  JournalChangeSchema,
  JournalEntrySchema,
  KnowledgeFileSchema,
  KnowledgeItemSchema,
  KnowledgeTargetSchema,
  MemoryTargetSchema,
  ModelConfigModeSchema,
  ProjectTeamConfigSchema,
  ProjectTeamResultSchema,
  ProjectTeamSummarySchema,
  RoutingDeliverySchema,
  WorkspaceEngineerEntrySchema,
} from "./types";

export const listEngineersRpc = defineRpc({
  name: "engineers.list",
  input: z.object({}),
  output: z.object({
    engineers: z.array(EngineerConfigSchema),
    storageDir: z.string(),
  }),
});

export const saveEngineerRpc = defineRpc({
  name: "engineers.save",
  input: z.object({
    engineer: EngineerConfigSchema,
    previousSlug: z.string().optional(),
  }),
  output: z.object({
    engineer: EngineerConfigSchema,
    filePath: z.string(),
  }),
});

export const deleteEngineerRpc = defineRpc({
  name: "engineers.delete",
  input: z.object({
    slug: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
    slug: z.string(),
  }),
});

export const getProjectTeamRpc = defineRpc({
  name: "project_engineers.get",
  input: z.object({
    projectPath: z.string().min(1),
  }),
  output: ProjectTeamResultSchema,
});

export const saveProjectTeamRpc = defineRpc({
  name: "project_engineers.save",
  input: z.object({
    projectPath: z.string().min(1),
    config: ProjectTeamConfigSchema,
    force: z.boolean().optional(),
  }),
  output: z.object({
    config: ProjectTeamConfigSchema,
    configPath: z.string(),
  }),
});

export const listProjectSummariesRpc = defineRpc({
  name: "project_engineers.list_summaries",
  input: z.object({}),
  output: z.object({
    summaries: z.array(ProjectTeamSummarySchema),
  }),
});

export const previewRoleContextRpc = defineRpc({
  name: "paseo_engineers_preview_role_context",
  input: z.object({
    engineerSlug: z.string().min(1),
    projectPath: z.string().optional(),
    workspaceId: z.string().optional(),
    provider: z.string().optional(),
    profileId: z.string().optional(),
    modelConfigMode: ModelConfigModeSchema.optional(),
  }),
  output: z.object({
    needsInlineContext: z.boolean(),
    contextBlock: z.string(),
    engineerSlug: z.string(),
    assigned: z.boolean(),
    contextFingerprint: z.string(),
  }),
});

export const listWorkspaceTeamRpc = defineRpc({
  name: "workspace_engineers.list",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    workspaceId: z.string(),
    projectId: z.string().nullable(),
    projectName: z.string().nullable(),
    projectPath: z.string().nullable(),
    assigned: z.array(WorkspaceEngineerEntrySchema),
    guilds: z.array(GuildSummarySchema),
    parseError: z.string().optional(),
  }),
});

export const startOrMessageEngineerRpc = defineRpc({
  name: "workspace_engineers.start_or_message",
  input: z.object({
    workspaceId: z.string().min(1),
    engineerSlug: z.string().min(1),
    message: z.string().optional(),
    fromAgentId: z.string().optional(),
    fromLabel: z.string().optional(),
    forceNew: z.boolean().optional(),
    startOnly: z.boolean().optional(),
    source: z.enum(["mention", "slash", "tool", "ui"]).optional(),
  }),
  output: z.object({
    action: z.enum(["started", "messaged", "existing"]),
    agentId: z.string(),
    engineerSlug: z.string(),
    engineerName: z.string(),
    workspaceId: z.string(),
  }),
});

export const messageGuildRpc = defineRpc({
  name: "workspace_engineers.message_guild",
  input: z.object({
    workspaceId: z.string().min(1),
    guild: z.string().min(1),
    message: z.string().min(1),
    fromAgentId: z.string().optional(),
    fromLabel: z.string().optional(),
    source: z.enum(["mention", "slash", "tool", "ui"]).optional(),
  }),
  output: z.object({
    guild: z.string(),
    deliveries: z.array(RoutingDeliverySchema),
    warnings: z.array(z.string()),
  }),
});

export const dispatchTargetRpc = defineRpc({
  name: "workspace_engineers.dispatch_target",
  input: z.object({
    workspaceId: z.string().min(1),
    target: z.string().min(1),
    message: z.string().optional(),
    fromAgentId: z.string().optional(),
    fromLabel: z.string().optional(),
    forceNew: z.boolean().optional(),
    source: z.enum(["mention", "slash", "tool", "ui"]).optional(),
  }),
  output: z.object({
    deliveries: z.array(RoutingDeliverySchema),
    warnings: z.array(z.string()),
    summary: z.string(),
  }),
});

export const teamChangedSubscription = defineSubscription({
  name: "engineers.changed",
  input: z.object({}),
  event: z.object({
    reason: z.enum([
      "engineers",
      "project",
      "sync",
      "agent_lifecycle",
      "knowledge",
      "dream",
      "settings",
    ]),
    timestamp: z.number(),
    workspaceId: z.string().optional(),
  }),
});

export const knowledgeListRpc = defineRpc({
  name: "engineers.knowledge_list",
  input: z.object({
    target: KnowledgeTargetSchema,
  }),
  output: z.object({
    items: z.array(KnowledgeItemSchema),
    memoryEnabled: z.boolean(),
    skillsEnabled: z.boolean(),
    dream: DreamStateSchema.nullable(),
  }),
});

export const knowledgeReadRpc = defineRpc({
  name: "engineers.knowledge_read",
  input: z.object({
    target: KnowledgeTargetSchema,
    file: KnowledgeFileSchema,
  }),
  output: z.object({
    text: z.string().nullable(),
    revision: z.string().nullable(),
    enabled: z.boolean().optional(),
  }),
});

export const knowledgeWriteRpc = defineRpc({
  name: "engineers.knowledge_write",
  input: z.object({
    target: KnowledgeTargetSchema,
    file: KnowledgeFileSchema,
    expectedRevision: z.string().nullable(),
    text: z.string(),
  }),
  output: z.object({
    revision: z.string().nullable(),
    journalId: z.string().nullable(),
  }),
});

export const knowledgeDeleteRpc = defineRpc({
  name: "engineers.knowledge_delete",
  input: z.object({
    target: KnowledgeTargetSchema,
    file: KnowledgeFileSchema,
    expectedRevision: z.string().nullable(),
  }),
  output: z.object({
    revision: z.string().nullable(),
    journalId: z.string().nullable(),
  }),
});

export const sharedSkillSetEnabledRpc = defineRpc({
  name: "engineers.shared_skill_set_enabled",
  input: z.object({
    id: z.string().min(1),
    enabled: z.boolean(),
    expectedRevision: z.string(),
  }),
  output: z.object({
    revision: z.string().nullable(),
    journalId: z.string().nullable(),
  }),
});

export const journalListRpc = defineRpc({
  name: "engineers.journal_list",
  input: z.object({
    target: KnowledgeTargetSchema,
    cursor: z.string().optional(),
  }),
  output: z.object({
    entries: z.array(JournalEntrySchema),
    nextCursor: z.string().nullable(),
  }),
});

export const journalGetRpc = defineRpc({
  name: "engineers.journal_get",
  input: z.object({
    target: KnowledgeTargetSchema,
    id: z.string().min(1),
  }),
  output: z.object({
    entry: JournalEntrySchema,
    changes: z.array(JournalChangeSchema),
  }),
});

export const journalUndoRpc = defineRpc({
  name: "engineers.journal_undo",
  input: z.object({
    target: KnowledgeTargetSchema,
    id: z.string().min(1),
  }),
  output: z.object({
    journalId: z.string().nullable(),
  }),
});

export const dreamSettingsGetRpc = defineRpc({
  name: "engineers.dream_settings_get",
  input: z.object({}),
  output: z.object({
    config: DreamConfigSchema,
    revision: z.string().nullable(),
  }),
});

export const dreamSettingsSaveRpc = defineRpc({
  name: "engineers.dream_settings_save",
  input: z.object({
    config: DreamConfigSchema,
    expectedRevision: z.string().nullable(),
  }),
  output: z.object({
    config: DreamConfigSchema,
    revision: z.string().nullable(),
  }),
});

export const dreamStartRpc = defineRpc({
  name: "engineers.dream_start",
  input: z.union([
    z.object({
      target: MemoryTargetSchema,
    }),
    z.object({
      workspaceId: z.string().min(1),
      agentId: z.string().min(1),
      scope: z.enum(["project", "global"]),
    }),
  ]),
  output: z.object({
    dream: DreamStateSchema,
  }),
});

export const learnRpc = defineRpc({
  name: "engineers.learn",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    scope: z.enum(["project", "global", "shared"]),
    instructions: z.string(),
  }),
  output: z.object({
    sent: z.boolean(),
  }),
});

export const contextDriftRpc = defineRpc({
  name: "engineers.context_drift",
  input: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  output: z.object({
    engineerSlug: z.string().nullable(),
    stale: z.boolean(),
  }),
});
