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
  ModelConfigModeSchema,
  ProjectTeamConfigSchema,
  ProjectTeamResultSchema,
  ProjectTeamSummarySchema,
  RoutingDeliverySchema,
  WorkspaceEngineerEntrySchema,
} from "./types";

const EmptyInputSchema = z.object({});
const NonEmptyString = z.string().min(1);
const RoutingSourceSchema = z.enum(["mention", "slash", "tool", "ui"]);
const KnowledgeScopeSchema = z.enum(["project", "global"]);

const RoutingInputFields = {
  workspaceId: NonEmptyString,
  fromAgentId: z.string().optional(),
  fromLabel: z.string().optional(),
  source: RoutingSourceSchema.optional(),
};

const AgentTargetFields = { workspaceId: NonEmptyString, agentId: NonEmptyString };
const TargetInputSchema = z.object({ target: KnowledgeTargetSchema });
const KnowledgeFileInputFields = { target: KnowledgeTargetSchema, file: KnowledgeFileSchema };
const KnowledgeMutationResultSchema = z.object({
  revision: z.string().nullable(),
  journalId: z.string().nullable(),
});
const JournalEntryRefSchema = z.object({ target: KnowledgeTargetSchema, id: NonEmptyString });
const DreamSettingsOutputSchema = z.object({
  config: DreamConfigSchema,
  revision: z.string().nullable(),
});

export const listEngineersRpc = defineRpc({
  name: "engineers.list",
  input: EmptyInputSchema,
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
  input: EmptyInputSchema,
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
    ...RoutingInputFields,
    engineerSlug: z.string().min(1),
    message: z.string().optional(),
    forceNew: z.boolean().optional(),
    startOnly: z.boolean().optional(),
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
    ...RoutingInputFields,
    guild: z.string().min(1),
    message: z.string().min(1),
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
    ...RoutingInputFields,
    target: z.string().min(1),
    message: z.string().optional(),
    forceNew: z.boolean().optional(),
  }),
  output: z.object({
    deliveries: z.array(RoutingDeliverySchema),
    warnings: z.array(z.string()),
    summary: z.string(),
  }),
});

export const teamChangedSubscription = defineSubscription({
  name: "engineers.changed",
  input: EmptyInputSchema,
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
  input: TargetInputSchema,
  output: z.object({
    items: z.array(KnowledgeItemSchema),
    memoryEnabled: z.boolean(),
    skillsEnabled: z.boolean(),
    dream: DreamStateSchema.nullable(),
  }),
});

export const knowledgeReadRpc = defineRpc({
  name: "engineers.knowledge_read",
  input: z.object(KnowledgeFileInputFields),
  output: z.object({
    text: z.string().nullable(),
    revision: z.string().nullable(),
  }),
});

export const knowledgeWriteRpc = defineRpc({
  name: "engineers.knowledge_write",
  input: z.object({
    ...KnowledgeFileInputFields,
    expectedRevision: z.string().nullable(),
    text: z.string(),
  }),
  output: KnowledgeMutationResultSchema,
});

export const knowledgeDeleteRpc = defineRpc({
  name: "engineers.knowledge_delete",
  input: z.object({
    ...KnowledgeFileInputFields,
    expectedRevision: z.string().nullable(),
  }),
  output: KnowledgeMutationResultSchema,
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
  input: JournalEntryRefSchema,
  output: z.object({
    entry: JournalEntrySchema,
    changes: z.array(JournalChangeSchema),
  }),
});

export const journalUndoRpc = defineRpc({
  name: "engineers.journal_undo",
  input: JournalEntryRefSchema,
  output: z.object({
    journalId: z.string().nullable(),
  }),
});

export const dreamSettingsGetRpc = defineRpc({
  name: "engineers.dream_settings_get",
  input: EmptyInputSchema,
  output: DreamSettingsOutputSchema,
});

export const dreamSettingsSaveRpc = defineRpc({
  name: "engineers.dream_settings_save",
  input: z.object({
    config: DreamConfigSchema,
    expectedRevision: z.string().nullable(),
  }),
  output: DreamSettingsOutputSchema,
});

export const dreamStartRpc = defineRpc({
  name: "engineers.dream_start",
  input: z.union([
    TargetInputSchema,
    z.object({
      ...AgentTargetFields,
      scope: KnowledgeScopeSchema,
    }),
  ]),
  output: z.object({
    dream: DreamStateSchema,
  }),
});

export const learnRpc = defineRpc({
  name: "engineers.learn",
  input: z.object({
    ...AgentTargetFields,
    scope: KnowledgeScopeSchema,
    instructions: z.string(),
  }),
  output: z.object({
    sent: z.boolean(),
  }),
});

export const contextDriftRpc = defineRpc({
  name: "engineers.context_drift",
  input: z.object(AgentTargetFields),
  output: z.object({
    engineerSlug: z.string().nullable(),
    stale: z.boolean(),
  }),
});
