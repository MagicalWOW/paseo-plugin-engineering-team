import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  contextDriftRpc,
  dreamSettingsGetRpc,
  dreamSettingsSaveRpc,
  dreamStartRpc,
  journalGetRpc,
  journalListRpc,
  journalUndoRpc,
  knowledgeDeleteRpc,
  knowledgeListRpc,
  knowledgeReadRpc,
  knowledgeWriteRpc,
  sharedSkillSetEnabledRpc,
} from "../shared/rpc";
import type {
  DreamConfig,
  KnowledgeFile,
  KnowledgeTarget,
  MemoryTarget,
} from "../shared/types";
import {
  TEAM_DREAM_SETTINGS_ROOT,
  TEAM_DRIFT_ROOT,
  TEAM_JOURNAL_ROOT,
  TEAM_KNOWLEDGE_ROOT,
  useTeamChangedSync,
} from "./host-data";

const EMPTY_INPUT = {} as const;

export function canonicalProjectPath(projectPath: string): string {
  const trimmed = projectPath.trim();
  if (trimmed.length <= 1) return trimmed;
  // Preserve root paths like "/" or "C:\" while stripping trailing separators elsewhere.
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return trimmed.slice(0, 3);
  }
  return trimmed.replace(/[\\/]+$/, "");
}

export function normalizeKnowledgeTarget<T extends KnowledgeTarget>(target: T): T {
  if (target.scope === "project") {
    return {
      ...target,
      projectPath: canonicalProjectPath(target.projectPath),
      engineerSlug: target.engineerSlug.trim(),
    };
  }
  if (target.scope === "global") {
    return {
      ...target,
      engineerSlug: target.engineerSlug.trim(),
    };
  }
  return target;
}

export function knowledgeTargetKeyParts(target: KnowledgeTarget): readonly string[] {
  if (target.scope === "project") {
    return [
      "project",
      canonicalProjectPath(target.projectPath),
      target.engineerSlug.trim(),
    ];
  }
  if (target.scope === "global") {
    return ["global", target.engineerSlug.trim()];
  }
  return ["shared"];
}

export function knowledgeTargetSignature(
  hostId: string,
  target: KnowledgeTarget | null,
): string {
  if (!target) return `${hostId}:none`;
  return `${hostId}:${knowledgeTargetKeyParts(target).join("::")}`;
}

export function knowledgeFileKey(file: KnowledgeFile): string {
  if (file.kind === "topic") {
    return `topic:${file.id}`;
  }
  if (file.kind === "skill") {
    return `skill:${file.id}:${file.path}`;
  }
  return file.kind;
}

export function knowledgeFilesEqual(
  a: KnowledgeFile | null,
  b: KnowledgeFile | null,
): boolean {
  if (!a || !b) return a === b;
  return knowledgeFileKey(a) === knowledgeFileKey(b);
}

export function formatKnowledgeFileLabel(file: KnowledgeFile): string {
  switch (file.kind) {
    case "memory":
      return "memory.md";
    case "decisions":
      return "decisions.md";
    case "archive":
      return "decisions-archive.md";
    case "topic":
      return `memory/${file.id}.md`;
    case "skill":
      return `skills/${file.id}/${file.path}`;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function isConflictError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim().toUpperCase() === "CONFLICT") {
      return true;
    }
  }
  const message = getErrorMessage(error).trim();
  return /^CONFLICT(?::|\b)/i.test(message);
}

export const KNOWLEDGE_QUERY_KEYS = {
  targetRoot: (hostId: string, target: KnowledgeTarget) =>
    [...TEAM_KNOWLEDGE_ROOT, hostId, ...knowledgeTargetKeyParts(target)] as const,
  list: (hostId: string, target: KnowledgeTarget) =>
    [
      ...TEAM_KNOWLEDGE_ROOT,
      hostId,
      ...knowledgeTargetKeyParts(target),
      "list",
    ] as const,
  read: (hostId: string, target: KnowledgeTarget, file: KnowledgeFile) =>
    [
      ...TEAM_KNOWLEDGE_ROOT,
      hostId,
      ...knowledgeTargetKeyParts(target),
      "read",
      knowledgeFileKey(file),
    ] as const,
  journalRoot: (hostId: string, target: KnowledgeTarget) =>
    [...TEAM_JOURNAL_ROOT, hostId, ...knowledgeTargetKeyParts(target)] as const,
  journalList: (hostId: string, target: KnowledgeTarget, cursor?: string) =>
    [
      ...TEAM_JOURNAL_ROOT,
      hostId,
      ...knowledgeTargetKeyParts(target),
      "list",
      cursor ?? "",
    ] as const,
  journalEntry: (hostId: string, target: KnowledgeTarget, id: string) =>
    [
      ...TEAM_JOURNAL_ROOT,
      hostId,
      ...knowledgeTargetKeyParts(target),
      "entry",
      id,
    ] as const,
  dreamSettings: (hostId: string) =>
    [...TEAM_DREAM_SETTINGS_ROOT, hostId] as const,
  contextDrift: (hostId: string, workspaceId: string, agentId: string) =>
    [...TEAM_DRIFT_ROOT, hostId, workspaceId, agentId] as const,
} as const;

export function useKnowledgeList(
  hostId: string,
  target: KnowledgeTarget | null,
  enabled = true,
) {
  const normalizedTarget = target ? normalizeKnowledgeTarget(target) : null;
  const isEnabled = enabled && normalizedTarget !== null;
  useTeamChangedSync(isEnabled);
  const knowledgeList = useRpc(knowledgeListRpc);

  return useQuery({
    queryKey: normalizedTarget
      ? KNOWLEDGE_QUERY_KEYS.list(hostId, normalizedTarget)
      : ([...TEAM_KNOWLEDGE_ROOT, hostId, "none", "list"] as const),
    enabled: isEnabled,
    staleTime: 5_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      const status = query.state.data?.dream?.status;
      return status === "queued" || status === "running" ? 4_000 : false;
    },
    queryFn: () => {
      if (!normalizedTarget) {
        throw new Error("Knowledge target is required.");
      }
      return knowledgeList({ target: normalizedTarget });
    },
  });
}

export function useKnowledgeRead(
  hostId: string,
  target: KnowledgeTarget | null,
  file: KnowledgeFile | null,
  enabled = true,
) {
  const normalizedTarget = target ? normalizeKnowledgeTarget(target) : null;
  const isEnabled = enabled && normalizedTarget !== null && file !== null;
  const knowledgeRead = useRpc(knowledgeReadRpc);

  return useQuery({
    queryKey:
      normalizedTarget && file
        ? KNOWLEDGE_QUERY_KEYS.read(hostId, normalizedTarget, file)
        : ([...TEAM_KNOWLEDGE_ROOT, hostId, "none", "read"] as const),
    enabled: isEnabled,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: () => {
      if (!normalizedTarget || !file) {
        throw new Error("Knowledge target and file are required.");
      }
      return knowledgeRead({ target: normalizedTarget, file });
    },
  });
}

export function useKnowledgeWrite() {
  const queryClient = useQueryClient();
  const knowledgeWrite = useRpc(knowledgeWriteRpc);

  return useMutation({
    mutationFn: (input: {
      hostId: string;
      target: KnowledgeTarget;
      file: KnowledgeFile;
      expectedRevision: string | null;
      text: string;
    }) =>
      knowledgeWrite({
        target: normalizeKnowledgeTarget(input.target),
        file: input.file,
        expectedRevision: input.expectedRevision,
        text: input.text,
      }),
    onSuccess: (_data, variables) => {
      const normalized = normalizeKnowledgeTarget(variables.target);
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.targetRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.journalRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
    },
  });
}

export function useKnowledgeDelete() {
  const queryClient = useQueryClient();
  const knowledgeDelete = useRpc(knowledgeDeleteRpc);

  return useMutation({
    mutationFn: (input: {
      hostId: string;
      target: KnowledgeTarget;
      file: KnowledgeFile;
      expectedRevision: string | null;
    }) =>
      knowledgeDelete({
        target: normalizeKnowledgeTarget(input.target),
        file: input.file,
        expectedRevision: input.expectedRevision,
      }),
    onSuccess: (_data, variables) => {
      const normalized = normalizeKnowledgeTarget(variables.target);
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.targetRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.journalRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
    },
  });
}

export function useSharedSkillSetEnabled() {
  const queryClient = useQueryClient();
  const setEnabled = useRpc(sharedSkillSetEnabledRpc);

  return useMutation({
    mutationFn: (input: {
      hostId: string;
      id: string;
      enabled: boolean;
      expectedRevision: string;
    }) =>
      setEnabled({
        id: input.id,
        enabled: input.enabled,
        expectedRevision: input.expectedRevision,
      }),
    onSuccess: (_data, variables) => {
      const sharedTarget: KnowledgeTarget = { scope: "shared" };
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.targetRoot(variables.hostId, sharedTarget),
      });
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.journalRoot(variables.hostId, sharedTarget),
      });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
    },
  });
}

export function useJournalList(
  hostId: string,
  target: KnowledgeTarget | null,
  cursor?: string,
  enabled = true,
) {
  const normalizedTarget = target ? normalizeKnowledgeTarget(target) : null;
  const isEnabled = enabled && normalizedTarget !== null;
  useTeamChangedSync(isEnabled);
  const journalList = useRpc(journalListRpc);

  return useQuery({
    queryKey: normalizedTarget
      ? KNOWLEDGE_QUERY_KEYS.journalList(hostId, normalizedTarget, cursor)
      : ([...TEAM_JOURNAL_ROOT, hostId, "none", "list"] as const),
    enabled: isEnabled,
    staleTime: 5_000,
    refetchOnMount: "always",
    queryFn: () => {
      if (!normalizedTarget) {
        throw new Error("Knowledge target is required.");
      }
      return journalList({
        target: normalizedTarget,
        ...(cursor ? { cursor } : {}),
      });
    },
  });
}

export function useJournalEntry(
  hostId: string,
  target: KnowledgeTarget | null,
  id: string | null,
  enabled = true,
) {
  const normalizedTarget = target ? normalizeKnowledgeTarget(target) : null;
  const cleanId = id?.trim() ?? "";
  const isEnabled = enabled && normalizedTarget !== null && cleanId.length > 0;
  const journalGet = useRpc(journalGetRpc);

  return useQuery({
    queryKey:
      normalizedTarget && cleanId
        ? KNOWLEDGE_QUERY_KEYS.journalEntry(hostId, normalizedTarget, cleanId)
        : ([...TEAM_JOURNAL_ROOT, hostId, "none", "entry"] as const),
    enabled: isEnabled,
    staleTime: 30_000,
    queryFn: () => {
      if (!normalizedTarget || !cleanId) {
        throw new Error("Journal target and entry id are required.");
      }
      return journalGet({ target: normalizedTarget, id: cleanId });
    },
  });
}

export function useJournalUndo() {
  const queryClient = useQueryClient();
  const journalUndo = useRpc(journalUndoRpc);

  return useMutation({
    mutationFn: (input: {
      hostId: string;
      target: KnowledgeTarget;
      id: string;
    }) =>
      journalUndo({
        target: normalizeKnowledgeTarget(input.target),
        id: input.id,
      }),
    onSuccess: (_data, variables) => {
      const normalized = normalizeKnowledgeTarget(variables.target);
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.targetRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.journalRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
    },
  });
}

export function useDreamSettings(hostId: string, enabled = true) {
  useTeamChangedSync(enabled);
  const getDreamSettings = useRpc(dreamSettingsGetRpc);

  return useQuery({
    queryKey: KNOWLEDGE_QUERY_KEYS.dreamSettings(hostId),
    enabled,
    staleTime: 10_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    queryFn: () => getDreamSettings(EMPTY_INPUT),
  });
}

export function useSaveDreamSettings() {
  const queryClient = useQueryClient();
  const saveDreamSettings = useRpc(dreamSettingsSaveRpc);

  return useMutation({
    mutationFn: (input: {
      hostId: string;
      config: DreamConfig;
      expectedRevision: string | null;
    }) =>
      saveDreamSettings({
        config: input.config,
        expectedRevision: input.expectedRevision,
      }),
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.dreamSettings(variables.hostId),
      });
    },
  });
}

export function useDreamStart() {
  const queryClient = useQueryClient();
  const dreamStart = useRpc(dreamStartRpc);

  return useMutation({
    mutationFn: (input: { hostId: string; target: MemoryTarget }) =>
      dreamStart({ target: normalizeKnowledgeTarget(input.target) }),
    onSuccess: (_data, variables) => {
      const normalized = normalizeKnowledgeTarget(variables.target);
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.targetRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.journalRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
    },
  });
}

export function useContextDrift(
  hostId: string,
  workspaceId: string | null | undefined,
  agentId: string | null | undefined,
  enabled = true,
) {
  const cleanWorkspaceId = workspaceId?.trim() ?? "";
  const cleanAgentId = agentId?.trim() ?? "";
  const isEnabled =
    enabled && cleanWorkspaceId.length > 0 && cleanAgentId.length > 0;
  useTeamChangedSync(isEnabled);
  const checkDrift = useRpc(contextDriftRpc);

  return useQuery({
    queryKey: KNOWLEDGE_QUERY_KEYS.contextDrift(
      hostId,
      cleanWorkspaceId,
      cleanAgentId,
    ),
    enabled: isEnabled,
    staleTime: 5_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: (query) =>
      query.state.data?.stale === true ? false : 30_000,
    retry: false,
    queryFn: () =>
      checkDrift({
        workspaceId: cleanWorkspaceId,
        agentId: cleanAgentId,
      }),
  });
}
