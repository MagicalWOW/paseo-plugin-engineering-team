import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DreamConfigSchema,
  DreamStateSchema,
  JournalChangeSchema,
  JournalEntrySchema,
  KnowledgeFileSchema,
  KnowledgeItemSchema,
  KnowledgeTargetSchema,
  ModelConfigModeSchema,
  ProjectWorkforceConfigSchema,
  ProjectWorkforceResultSchema,
  ProjectWorkforceSummarySchema,
  RoutingDeliverySchema,
  TeamSummarySchema,
  WorkerConfigSchema,
  WorkspaceWorkerEntrySchema,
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

export const listWorkersRpc = defineRpc({
  name: "factory.list",
  input: EmptyInputSchema,
  output: z.object({
    workers: z.array(WorkerConfigSchema),
    storageDir: z.string(),
  }),
});

export const saveWorkerRpc = defineRpc({
  name: "factory.save",
  input: z.object({
    worker: WorkerConfigSchema,
    previousSlug: z.string().optional(),
  }),
  output: z.object({
    worker: WorkerConfigSchema,
    filePath: z.string(),
  }),
});

export const deleteWorkerRpc = defineRpc({
  name: "factory.delete",
  input: z.object({
    slug: z.string().min(1),
  }),
  output: z.object({
    deleted: z.boolean(),
    slug: z.string(),
  }),
});

export const getProjectWorkforceRpc = defineRpc({
  name: "project_factory.get",
  input: z.object({
    projectPath: z.string().min(1),
  }),
  output: ProjectWorkforceResultSchema,
});

export const saveProjectWorkforceRpc = defineRpc({
  name: "project_factory.save",
  input: z.object({
    projectPath: z.string().min(1),
    config: ProjectWorkforceConfigSchema,
    force: z.boolean().optional(),
  }),
  output: z.object({
    config: ProjectWorkforceConfigSchema,
    configPath: z.string(),
  }),
});

export const listProjectSummariesRpc = defineRpc({
  name: "project_factory.list_summaries",
  input: EmptyInputSchema,
  output: z.object({
    summaries: z.array(ProjectWorkforceSummarySchema),
  }),
});

export const previewRoleContextRpc = defineRpc({
  name: "factory.preview_role_context",
  input: z.object({
    workerSlug: z.string().min(1),
    projectPath: z.string().optional(),
    workspaceId: z.string().optional(),
    provider: z.string().optional(),
    profileId: z.string().optional(),
    modelConfigMode: ModelConfigModeSchema.optional(),
  }),
  output: z.object({
    needsInlineContext: z.boolean(),
    contextBlock: z.string(),
    workerSlug: z.string(),
    assigned: z.boolean(),
    contextFingerprint: z.string(),
  }),
});

export const listWorkspaceWorkforceRpc = defineRpc({
  name: "workspace_factory.list",
  input: z.object({
    workspaceId: z.string().min(1),
  }),
  output: z.object({
    workspaceId: z.string(),
    projectId: z.string().nullable(),
    projectName: z.string().nullable(),
    projectPath: z.string().nullable(),
    assigned: z.array(WorkspaceWorkerEntrySchema),
    teams: z.array(TeamSummarySchema),
    parseError: z.string().optional(),
  }),
});

export const startOrMessageWorkerRpc = defineRpc({
  name: "workspace_factory.start_or_message",
  input: z.object({
    ...RoutingInputFields,
    workerSlug: z.string().min(1),
    message: z.string().optional(),
    forceNew: z.boolean().optional(),
    startOnly: z.boolean().optional(),
  }),
  output: z.object({
    action: z.enum(["started", "messaged", "existing"]),
    agentId: z.string(),
    workerSlug: z.string(),
    workerName: z.string(),
    workspaceId: z.string(),
  }),
});

export const messageTeamRpc = defineRpc({
  name: "workspace_factory.message_team",
  input: z.object({
    ...RoutingInputFields,
    team: z.string().min(1),
    message: z.string().min(1),
  }),
  output: z.object({
    team: z.string(),
    deliveries: z.array(RoutingDeliverySchema),
    warnings: z.array(z.string()),
  }),
});

export const dispatchTargetRpc = defineRpc({
  name: "workspace_factory.dispatch_target",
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

export const factoryChangedSubscription = defineSubscription({
  name: "factory.changed",
  input: EmptyInputSchema,
  event: z.object({
    reason: z.enum([
      "workers",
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
  name: "factory.knowledge_list",
  input: TargetInputSchema,
  output: z.object({
    items: z.array(KnowledgeItemSchema),
    memoryEnabled: z.boolean(),
    skillsEnabled: z.boolean(),
    dream: DreamStateSchema.nullable(),
  }),
});

export const knowledgeReadRpc = defineRpc({
  name: "factory.knowledge_read",
  input: z.object(KnowledgeFileInputFields),
  output: z.object({
    text: z.string().nullable(),
    revision: z.string().nullable(),
  }),
});

export const knowledgeWriteRpc = defineRpc({
  name: "factory.knowledge_write",
  input: z.object({
    ...KnowledgeFileInputFields,
    expectedRevision: z.string().nullable(),
    text: z.string(),
  }),
  output: KnowledgeMutationResultSchema,
});

export const knowledgeDeleteRpc = defineRpc({
  name: "factory.knowledge_delete",
  input: z.object({
    ...KnowledgeFileInputFields,
    expectedRevision: z.string().nullable(),
  }),
  output: KnowledgeMutationResultSchema,
});

export const journalListRpc = defineRpc({
  name: "factory.journal_list",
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
  name: "factory.journal_get",
  input: JournalEntryRefSchema,
  output: z.object({
    entry: JournalEntrySchema,
    changes: z.array(JournalChangeSchema),
  }),
});

export const journalUndoRpc = defineRpc({
  name: "factory.journal_undo",
  input: JournalEntryRefSchema,
  output: z.object({
    journalId: z.string().nullable(),
  }),
});

export const dreamSettingsGetRpc = defineRpc({
  name: "factory.dream_settings_get",
  input: EmptyInputSchema,
  output: DreamSettingsOutputSchema,
});

export const dreamSettingsSaveRpc = defineRpc({
  name: "factory.dream_settings_save",
  input: z.object({
    config: DreamConfigSchema,
    expectedRevision: z.string().nullable(),
  }),
  output: DreamSettingsOutputSchema,
});

export const dreamStartRpc = defineRpc({
  name: "factory.dream_start",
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
  name: "factory.learn",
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
  name: "factory.context_drift",
  input: z.object(AgentTargetFields),
  output: z.object({
    workerSlug: z.string().nullable(),
    stale: z.boolean(),
  }),
});
