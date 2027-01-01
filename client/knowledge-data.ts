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
} from "../shared/rpc";
import type {
  DreamConfig,
  KnowledgeFile,
  KnowledgeTarget,
} from "../shared/types";
import {
  FACTORY_DREAM_SETTINGS_ROOT,
  FACTORY_DRIFT_ROOT,
  FACTORY_JOURNAL_ROOT,
  FACTORY_KNOWLEDGE_ROOT,
  getErrorMessage,
  useFactoryChangedSync,
} from "./host-data";

export { getErrorMessage };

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
      workerSlug: target.workerSlug.trim(),
    };
  }
  return {
    ...target,
    workerSlug: target.workerSlug.trim(),
  };
}

function normalizeOptionalTarget(
  target: KnowledgeTarget | null,
): KnowledgeTarget | null {
  return target ? normalizeKnowledgeTarget(target) : null;
}

function requireTarget(target: KnowledgeTarget | null): KnowledgeTarget {
  if (!target) {
    throw new Error("Knowledge target is required.");
  }
  return target;
}

export function knowledgeTargetKeyParts(target: KnowledgeTarget): readonly string[] {
  if (target.scope === "project") {
    return [
      "project",
      canonicalProjectPath(target.projectPath),
      target.workerSlug.trim(),
    ];
  }
  return ["global", target.workerSlug.trim()];
}

export function knowledgeTargetSignature(
  hostId: string,
  target: KnowledgeTarget | null,
): string {
  if (!target) return `${hostId}:none`;
  return `${hostId}:${knowledgeTargetKeyParts(target).join("::")}`;
}

export function knowledgeFileKey(file: KnowledgeFile): string {
  if (file.kind === "topic") return `topic:${file.id}`;
  if (file.kind === "skill") return `skill:${file.id}:${file.path}`;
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

export function isConflictError(error: unknown): boolean {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code.trim().toUpperCase() === "CONFLICT") {
      return true;
    }
  }
  return /^CONFLICT(?::|\b)/i.test(getErrorMessage(error).trim());
}

const targetRootKey = (hostId: string, target: KnowledgeTarget) =>
  [...FACTORY_KNOWLEDGE_ROOT, hostId, ...knowledgeTargetKeyParts(target)] as const;
const journalRootKey = (hostId: string, target: KnowledgeTarget) =>
  [...FACTORY_JOURNAL_ROOT, hostId, ...knowledgeTargetKeyParts(target)] as const;

export const KNOWLEDGE_QUERY_KEYS = {
  targetRoot: targetRootKey,
  list: (hostId: string, target: KnowledgeTarget) =>
    [...targetRootKey(hostId, target), "list"] as const,
  read: (hostId: string, target: KnowledgeTarget, file: KnowledgeFile) =>
    [...targetRootKey(hostId, target), "read", knowledgeFileKey(file)] as const,
  journalRoot: journalRootKey,
  journalList: (hostId: string, target: KnowledgeTarget, cursor?: string) =>
    [...journalRootKey(hostId, target), "list", cursor ?? ""] as const,
  journalEntry: (hostId: string, target: KnowledgeTarget, id: string) =>
    [...journalRootKey(hostId, target), "entry", id] as const,
  dreamSettings: (hostId: string) =>
    [...FACTORY_DREAM_SETTINGS_ROOT, hostId] as const,
  contextDrift: (hostId: string, workspaceId: string, agentId: string) =>
    [...FACTORY_DRIFT_ROOT, hostId, workspaceId, agentId] as const,
} as const;

function useKnowledgeTargetMutation<
  TInput extends { hostId: string; target: KnowledgeTarget },
  TResult,
>(
  mutationFn: (
    input: TInput,
    normalizedTarget: KnowledgeTarget,
  ) => Promise<TResult>,
) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: TInput) =>
      mutationFn(input, normalizeKnowledgeTarget(input.target)),
    onSuccess: (_data, variables) => {
      const normalized = normalizeKnowledgeTarget(variables.target);
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.targetRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({
        queryKey: KNOWLEDGE_QUERY_KEYS.journalRoot(variables.hostId, normalized),
      });
      void queryClient.invalidateQueries({ queryKey: FACTORY_DRIFT_ROOT });
    },
  });
}

export function useKnowledgeList(
  hostId: string,
  target: KnowledgeTarget | null,
  enabled = true,
  pollDream = true,
) {
  const normalizedTarget = normalizeOptionalTarget(target);
  const isEnabled = enabled && normalizedTarget !== null;
  useFactoryChangedSync(isEnabled);
  const knowledgeList = useRpc(knowledgeListRpc);

  return useQuery({
    queryKey: normalizedTarget
      ? KNOWLEDGE_QUERY_KEYS.list(hostId, normalizedTarget)
      : ([...FACTORY_KNOWLEDGE_ROOT, hostId, "none", "list"] as const),
    enabled: isEnabled,
    staleTime: 5_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
    refetchInterval: (query) => {
      if (!pollDream) return false;
      const status = query.state.data?.dream?.status;
      return status === "queued" || status === "running" ? 4_000 : false;
    },
    queryFn: () => knowledgeList({ target: requireTarget(normalizedTarget) }),
  });
}

export function useKnowledgeRead(
  hostId: string,
  target: KnowledgeTarget | null,
  file: KnowledgeFile | null,
  enabled = true,
) {
  const normalizedTarget = normalizeOptionalTarget(target);
  const isEnabled = enabled && normalizedTarget !== null && file !== null;
  const knowledgeRead = useRpc(knowledgeReadRpc);

  return useQuery({
    queryKey:
      normalizedTarget && file
        ? KNOWLEDGE_QUERY_KEYS.read(hostId, normalizedTarget, file)
        : ([...FACTORY_KNOWLEDGE_ROOT, hostId, "none", "read"] as const),
    enabled: isEnabled,
    staleTime: 0,
    refetchOnMount: "always",
    queryFn: () => {
      if (!file) throw new Error("Knowledge target and file are required.");
      return knowledgeRead({ target: requireTarget(normalizedTarget), file });
    },
  });
}

export function useKnowledgeWrite() {
  const knowledgeWrite = useRpc(knowledgeWriteRpc);

  return useKnowledgeTargetMutation(
    (
      input: {
        hostId: string;
        target: KnowledgeTarget;
        file: KnowledgeFile;
        expectedRevision: string | null;
        text: string;
      },
      target,
    ) =>
      knowledgeWrite({
        target,
        file: input.file,
        expectedRevision: input.expectedRevision,
        text: input.text,
      }),
  );
}

export function useKnowledgeDelete() {
  const knowledgeDelete = useRpc(knowledgeDeleteRpc);

  return useKnowledgeTargetMutation(
    (
      input: {
        hostId: string;
        target: KnowledgeTarget;
        file: KnowledgeFile;
        expectedRevision: string | null;
      },
      target,
    ) =>
      knowledgeDelete({
        target,
        file: input.file,
        expectedRevision: input.expectedRevision,
      }),
  );
}

export function useJournalList(
  hostId: string,
  target: KnowledgeTarget | null,
  cursor?: string,
  enabled = true,
) {
  const normalizedTarget = normalizeOptionalTarget(target);
  const isEnabled = enabled && normalizedTarget !== null;
  useFactoryChangedSync(isEnabled);
  const journalList = useRpc(journalListRpc);

  return useQuery({
    queryKey: normalizedTarget
      ? KNOWLEDGE_QUERY_KEYS.journalList(hostId, normalizedTarget, cursor)
      : ([...FACTORY_JOURNAL_ROOT, hostId, "none", "list"] as const),
    enabled: isEnabled,
    staleTime: 5_000,
    refetchOnMount: "always",
    queryFn: () =>
      journalList({
        target: requireTarget(normalizedTarget),
        ...(cursor ? { cursor } : {}),
      }),
  });
}

export function useJournalEntry(
  hostId: string,
  target: KnowledgeTarget | null,
  id: string | null,
  enabled = true,
) {
  const normalizedTarget = normalizeOptionalTarget(target);
  const cleanId = id?.trim() ?? "";
  const isEnabled = enabled && normalizedTarget !== null && cleanId.length > 0;
  const journalGet = useRpc(journalGetRpc);

  return useQuery({
    queryKey:
      normalizedTarget && cleanId
        ? KNOWLEDGE_QUERY_KEYS.journalEntry(hostId, normalizedTarget, cleanId)
        : ([...FACTORY_JOURNAL_ROOT, hostId, "none", "entry"] as const),
    enabled: isEnabled,
    staleTime: 30_000,
    queryFn: () => {
      if (!cleanId) throw new Error("Journal target and entry id are required.");
      return journalGet({
        target: requireTarget(normalizedTarget),
        id: cleanId,
      });
    },
  });
}

export function useJournalUndo() {
  const journalUndo = useRpc(journalUndoRpc);

  return useKnowledgeTargetMutation(
    (input: { hostId: string; target: KnowledgeTarget; id: string }, target) =>
      journalUndo({ target, id: input.id }),
  );
}

export function useDreamSettings(hostId: string, enabled = true) {
  useFactoryChangedSync(enabled);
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
  const dreamStart = useRpc(dreamStartRpc);

  return useKnowledgeTargetMutation(
    (_input: { hostId: string; target: KnowledgeTarget }, target) =>
      dreamStart({ target }),
  );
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
  useFactoryChangedSync(isEnabled);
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
