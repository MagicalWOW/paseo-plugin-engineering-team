import type { SubscriptionEvent } from "@getpaseo/plugin";
import {
  type PluginClientContext,
  type PluginSubscriptionHandle,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  type QueryClient,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type ComponentType,
  createContext,
  createElement,
  useContext,
  useEffect,
} from "react";
import {
  deleteEngineerRpc,
  getProjectTeamRpc,
  listEngineersRpc,
  listProjectSummariesRpc,
  listWorkspaceTeamRpc,
  messageGuildRpc,
  saveEngineerRpc,
  saveProjectTeamRpc,
  startOrMessageEngineerRpc,
  teamChangedSubscription,
} from "../shared/rpc";
import {
  type EngineerConfig,
  formatProviderModelSpec,
  type ProviderOptionValue,
} from "../shared/types";
import { defaultEnglishT, type TeamTranslator } from "./i18n";

export const TEAM_QUERY_ROOT = ["paseo-engineers"] as const;
export const TEAM_DATA_ROOT = ["paseo-engineers", "data"] as const;
export const TEAM_CATALOG_ROOT = ["paseo-engineers", "catalog"] as const;
export const TEAM_KNOWLEDGE_ROOT = [...TEAM_DATA_ROOT, "knowledge"] as const;
export const TEAM_JOURNAL_ROOT = [...TEAM_DATA_ROOT, "journal"] as const;
export const TEAM_DREAM_SETTINGS_ROOT = [...TEAM_DATA_ROOT, "dream-settings"] as const;
export const TEAM_DRIFT_ROOT = [...TEAM_DATA_ROOT, "context-drift"] as const;
export const TEAM_ROLE_PREVIEW_ROOT = [...TEAM_DATA_ROOT, "role-preview"] as const;

export const TEAM_QUERY_KEYS = {
  engineers: [...TEAM_DATA_ROOT, "engineers"] as const,
  projectSummaries: [...TEAM_DATA_ROOT, "project-summaries"] as const,
  projectTeams: [...TEAM_DATA_ROOT, "project-team"] as const,
  projectTeam: (projectPath: string) =>
    [...TEAM_DATA_ROOT, "project-team", projectPath] as const,
  workspaceTeams: [...TEAM_DATA_ROOT, "workspace-team"] as const,
  workspaceTeam: (workspaceId: string) =>
    [...TEAM_DATA_ROOT, "workspace-team", workspaceId] as const,

  projects: (hostId = "") => [...TEAM_CATALOG_ROOT, hostId, "projects"] as const,
  agentProfiles: (hostId = "") =>
    [...TEAM_CATALOG_ROOT, hostId, "agent-profiles"] as const,
  providers: (hostId = "") =>
    [...TEAM_CATALOG_ROOT, hostId, "providers"] as const,
  providerModels: (provider: string, cwd: string, hostId = "") =>
    [...TEAM_CATALOG_ROOT, hostId, "provider-models", provider, cwd] as const,
  providerModes: (provider: string, cwd: string, hostId = "") =>
    [...TEAM_CATALOG_ROOT, hostId, "provider-modes", provider, cwd] as const,
  providerControls: (
    provider: string,
    model: string,
    modeId: string,
    thinkingOptionId: string,
    serializedOptions: string,
    cwd: string,
    hostId = "",
  ) =>
    [
      ...TEAM_CATALOG_ROOT,
      hostId,
      "provider-controls",
      provider,
      model,
      modeId,
      thinkingOptionId,
      serializedOptions,
      cwd,
    ] as const,
} as const;

const EMPTY_INPUT = {} as const;

export type TeamChangeEvent = SubscriptionEvent<typeof teamChangedSubscription>;

export interface TeamSyncHub {
  subscribe(listener: (event: TeamChangeEvent) => void): () => void;
  attachQueryClient(queryClient: QueryClient): () => void;
  dispose(): void;
}

function invalidateQueriesForTeamEvent(
  queryClient: QueryClient,
  event: TeamChangeEvent,
): void {
  switch (event.reason) {
    case "engineers":
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.engineers });
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.workspaceTeams });
      void queryClient.invalidateQueries({ queryKey: TEAM_KNOWLEDGE_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_ROLE_PREVIEW_ROOT });
      return;
    case "project":
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.projectTeams });
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.projectSummaries });
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.workspaceTeams });
      void queryClient.invalidateQueries({ queryKey: TEAM_KNOWLEDGE_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_ROLE_PREVIEW_ROOT });
      return;
    case "agent_lifecycle":
      if (event.workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: TEAM_QUERY_KEYS.workspaceTeam(event.workspaceId),
        });
      } else {
        void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.workspaceTeams });
      }
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
      return;
    case "knowledge":
    case "dream":
      void queryClient.invalidateQueries({ queryKey: TEAM_KNOWLEDGE_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_JOURNAL_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_ROLE_PREVIEW_ROOT });
      return;
    case "settings":
      void queryClient.invalidateQueries({ queryKey: TEAM_DREAM_SETTINGS_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_KNOWLEDGE_ROOT });
      void queryClient.invalidateQueries({ queryKey: TEAM_DRIFT_ROOT });
      return;
    case "sync":
    default:
      void queryClient.invalidateQueries({ queryKey: TEAM_DATA_ROOT });
      return;
  }
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Per-host ref-counted hub that keeps at most one `teamChangedSubscription`
 * open for all mounted React hooks and slash-command listeners on that host.
 */
export function createTeamSyncHub(client: PluginClientContext): TeamSyncHub {
  const listeners = new Set<(event: TeamChangeEvent) => void>();
  const queryClientRefs = new Map<
    QueryClient,
    { count: number; unsubscribe: () => void }
  >();
  let subscriptionHandle: PluginSubscriptionHandle | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let needsSyncOnConnect = false;
  let disposed = false;

  function dispatchEvent(event: TeamChangeEvent) {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures so other subscribers still receive events.
      }
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (disposed || listeners.size === 0 || subscriptionHandle || reconnectTimer !== null) {
      return;
    }
    needsSyncOnConnect = true;
    const delayMs = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * 2 ** Math.min(reconnectAttempt, 5),
    );
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureSubscribed();
    }, delayMs);
  }

  function ensureSubscribed() {
    if (disposed || subscriptionHandle || listeners.size === 0) return;
    clearReconnectTimer();

    let handle: PluginSubscriptionHandle;
    try {
      handle = client.subscribe(
        teamChangedSubscription,
        EMPTY_INPUT,
        (event) => {
          dispatchEvent(event);
        },
        {
          onClosed: () => {
            if (subscriptionHandle === handle) {
              subscriptionHandle = null;
            }
            if (!disposed && listeners.size > 0) {
              scheduleReconnect();
            }
          },
        },
      );
    } catch {
      subscriptionHandle = null;
      if (!disposed && listeners.size > 0) {
        scheduleReconnect();
      }
      return;
    }

    subscriptionHandle = handle;

    void handle.ready.then(
      () => {
        if (disposed || subscriptionHandle !== handle) return;
        const shouldEmitSync = needsSyncOnConnect;
        needsSyncOnConnect = true;
        reconnectAttempt = 0;
        if (shouldEmitSync) {
          dispatchEvent({
            reason: "sync",
            timestamp: Date.now(),
          });
        }
      },
      () => {
        if (subscriptionHandle === handle) {
          subscriptionHandle = null;
        }
        try {
          handle();
        } catch {
          // Ignore teardown errors on failed subscriptions.
        }
        if (!disposed && listeners.size > 0) {
          scheduleReconnect();
        }
      },
    );
  }

  function releaseIfIdle() {
    if (listeners.size > 0) return;
    clearReconnectTimer();
    reconnectAttempt = 0;
    if (!subscriptionHandle) return;
    const handle = subscriptionHandle;
    subscriptionHandle = null;
    try {
      handle();
    } catch {
      // Ignore teardown errors.
    }
  }

  function subscribe(listener: (event: TeamChangeEvent) => void): () => void {
    if (disposed) return () => {};
    listeners.add(listener);
    ensureSubscribed();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      releaseIfIdle();
    };
  }

  function attachQueryClient(queryClient: QueryClient): () => void {
    if (disposed) return () => {};
    let entry = queryClientRefs.get(queryClient);
    if (!entry) {
      const unsubscribe = subscribe((event) => {
        invalidateQueriesForTeamEvent(queryClient, event);
      });
      entry = { count: 0, unsubscribe };
      queryClientRefs.set(queryClient, entry);
    }
    entry.count += 1;

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = queryClientRefs.get(queryClient);
      if (!current) return;
      current.count -= 1;
      if (current.count <= 0) {
        queryClientRefs.delete(queryClient);
        current.unsubscribe();
      }
    };
  }

  function dispose() {
    disposed = true;
    clearReconnectTimer();
    for (const entry of queryClientRefs.values()) {
      entry.unsubscribe();
    }
    queryClientRefs.clear();
    listeners.clear();
    if (subscriptionHandle) {
      const handle = subscriptionHandle;
      subscriptionHandle = null;
      try {
        handle();
      } catch {
        // Ignore teardown errors.
      }
    }
  }

  return { subscribe, attachQueryClient, dispose };
}

const TeamSyncHubContext = createContext<TeamSyncHub | null>(null);

export function withTeamSyncHub<Props extends object>(
  hub: TeamSyncHub,
  Component: ComponentType<Props>,
): ComponentType<Props> {
  function TeamSyncWrapped(props: Props) {
    return createElement(
      TeamSyncHubContext.Provider,
      { value: hub },
      createElement(Component, props),
    );
  }
  TeamSyncWrapped.displayName = `WithTeamSyncHub(${Component.displayName || Component.name || "Component"})`;
  return TeamSyncWrapped;
}

/** Attach the current QueryClient to the host's single shared teamChangedSubscription. */
export function useTeamChangedSync(enabled = true) {
  const hub = useContext(TeamSyncHubContext);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled || !hub) return;
    return hub.attachQueryClient(queryClient);
  }, [enabled, hub, queryClient]);
}

export interface ProjectOption {
  id: string;
  name: string;
  path: string;
}

export interface AgentProfileOption {
  id: string;
  name: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  options?: Record<string, unknown>;
  systemPrompt?: string;
  notes?: string;
}

export interface ProviderModelOption {
  id: string;
  label: string;
  thinkingOptions: readonly { id: string; label: string }[];
  defaultThinkingOptionId?: string;
}

export interface ProviderModeOption {
  id: string;
  label: string;
}

export type ProviderControlItem =
  | {
      type: "toggle";
      key: string;
      label: string;
      description?: string;
      defaultValue?: boolean;
    }
  | {
      type: "select";
      key: string;
      label: string;
      description?: string;
      defaultValue?: string;
      choices: readonly {
        value: string;
        label: string;
        description?: string;
      }[];
    };

export interface ProviderControlsData {
  controls: ProviderControlItem[];
  effectiveOptions: Record<string, unknown>;
}

export function useEngineersList(enabled = true) {
  useTeamChangedSync(enabled);
  const listEngineers = useRpc(listEngineersRpc);

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.engineers,
    enabled,
    staleTime: 10_000,
    queryFn: () => listEngineers(EMPTY_INPUT),
  });
}

function invalidateEngineerQueries(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.engineers });
  void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.workspaceTeams });
}

export function useSaveEngineer() {
  const queryClient = useQueryClient();
  const saveEngineer = useRpc(saveEngineerRpc);

  return useMutation({
    mutationFn: (input: { engineer: EngineerConfig; previousSlug?: string }) =>
      saveEngineer(input),
    onSuccess: () => invalidateEngineerQueries(queryClient),
  });
}

export function useDeleteEngineer() {
  const queryClient = useQueryClient();
  const deleteEngineer = useRpc(deleteEngineerRpc);

  return useMutation({
    mutationFn: (slug: string) => deleteEngineer({ slug }),
    onSuccess: () => invalidateEngineerQueries(queryClient),
  });
}

export function useProjectsList(enabled = true, hostId = "") {
  const paseo = usePaseo();

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.projects(hostId),
    enabled,
    staleTime: 15_000,
    queryFn: async (): Promise<ProjectOption[]> => {
      const result = await paseo.projects.list();
      return result.projects
        .map((project) => ({
          id: project.projectId,
          name: project.projectCustomName?.trim() || project.projectDisplayName,
          path: project.projectRootPath,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
  });
}

export function useProjectSummaries(enabled = true) {
  useTeamChangedSync(enabled);
  const listProjectSummaries = useRpc(listProjectSummariesRpc);

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.projectSummaries,
    enabled,
    staleTime: 15_000,
    queryFn: () => listProjectSummaries(EMPTY_INPUT),
  });
}

export function useProjectTeam(projectPath: string | null | undefined, enabled = true) {
  const cleanPath = projectPath?.trim() ?? "";
  const isEnabled = enabled && cleanPath.length > 0;
  useTeamChangedSync(isEnabled);
  const getProjectTeam = useRpc(getProjectTeamRpc);

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.projectTeam(cleanPath),
    enabled: isEnabled,
    staleTime: 10_000,
    queryFn: () => getProjectTeam({ projectPath: cleanPath }),
  });
}

export function useSaveProjectTeam() {
  const queryClient = useQueryClient();
  const saveProjectTeam = useRpc(saveProjectTeamRpc);

  return useMutation({
    mutationFn: saveProjectTeam,
    onSuccess: (_data, variables) => {
      const cleanPath = variables.projectPath.trim();
      void queryClient.invalidateQueries({
        queryKey: TEAM_QUERY_KEYS.projectTeam(cleanPath),
      });
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.projectSummaries });
      void queryClient.invalidateQueries({ queryKey: TEAM_QUERY_KEYS.workspaceTeams });
    },
  });
}

export function useWorkspaceTeam(workspaceId: string | null | undefined, enabled = true) {
  const cleanWorkspaceId = workspaceId?.trim() ?? "";
  const isEnabled = enabled && cleanWorkspaceId.length > 0;
  useTeamChangedSync(isEnabled);
  const listWorkspaceTeam = useRpc(listWorkspaceTeamRpc);

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.workspaceTeam(cleanWorkspaceId),
    enabled: isEnabled,
    staleTime: 5_000,
    queryFn: () => listWorkspaceTeam({ workspaceId: cleanWorkspaceId }),
  });
}

export function useAgentProfiles(enabled = true, hostId = "") {
  const paseo = usePaseo();

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.agentProfiles(hostId),
    enabled,
    staleTime: 15_000,
    queryFn: async (): Promise<AgentProfileOption[]> => {
      const result = await paseo.config.get();
      const rawProfiles = result.config.agentProfiles ?? [];
      return rawProfiles.map((profile) => ({
        id: profile.id,
        name: profile.name,
        provider: profile.provider,
        model: profile.model,
        modeId: profile.modeId,
        thinkingOptionId: profile.thinkingOptionId,
        featureValues: profile.featureValues,
        options: {
          ...(profile.featureValues ?? {}),
          ...(profile.options ?? {}),
        },
        systemPrompt: profile.systemPrompt,
        notes: profile.notes,
      }));
    },
  });
}

export function useAvailableProviders(enabled = true, hostId = "") {
  const paseo = usePaseo();

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.providers(hostId),
    enabled,
    staleTime: 30_000,
    queryFn: async (): Promise<string[]> => {
      const result = await paseo.providers.listAvailable();
      return result.providers
        .filter((entry) => entry.available)
        .map((entry) => entry.provider);
    },
  });
}

export function useProviderModels(
  provider: string,
  cwd?: string,
  enabled = true,
  hostId = "",
) {
  const paseo = usePaseo();
  const cleanProvider = provider.trim();

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.providerModels(cleanProvider, cwd ?? "", hostId),
    enabled: enabled && cleanProvider.length > 0,
    staleTime: 30_000,
    queryFn: async (): Promise<ProviderModelOption[]> => {
      const result = await paseo.providers.listModels(
        cleanProvider,
        cwd ? { cwd } : undefined,
      );
      return (result.models ?? []).map((model) => ({
        id: model.id,
        label: model.label || model.id,
        thinkingOptions: (model.thinkingOptions ?? []).map((opt) => ({
          id: opt.id,
          label: opt.label || opt.id,
        })),
        defaultThinkingOptionId: model.defaultThinkingOptionId,
      }));
    },
  });
}

export function useProviderModes(
  provider: string,
  cwd?: string,
  enabled = true,
  hostId = "",
) {
  const paseo = usePaseo();
  const cleanProvider = provider.trim();

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.providerModes(cleanProvider, cwd ?? "", hostId),
    enabled: enabled && cleanProvider.length > 0,
    staleTime: 30_000,
    queryFn: async (): Promise<ProviderModeOption[]> => {
      const result = await paseo.providers.listModes(
        cleanProvider,
        cwd ? { cwd } : undefined,
      );
      return (result.modes ?? []).map((mode) => ({
        id: mode.id,
        label: mode.label || mode.id,
      }));
    },
  });
}

export function useProviderControls(
  provider: string,
  model: string,
  modeId: string,
  thinkingOptionId: string,
  options: Record<string, ProviderOptionValue>,
  cwd?: string,
  enabled = true,
  hostId = "",
) {
  const paseo = usePaseo();
  const cleanProvider = provider.trim();
  const cleanModel = model.trim();
  const cleanMode = modeId.trim();
  const cleanThinking = thinkingOptionId.trim();
  const providerOptions: Record<string, unknown> = {};
  for (const key of Object.keys(options).sort()) {
    const value = options[key];
    if (value !== null && value !== undefined) {
      providerOptions[key] = value;
    }
  }
  const hasProviderOptions = Object.keys(providerOptions).length > 0;
  const serializedOptions = hasProviderOptions
    ? JSON.stringify(providerOptions)
    : "";

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.providerControls(
      cleanProvider,
      cleanModel,
      cleanMode,
      cleanThinking,
      serializedOptions,
      cwd ?? "",
      hostId,
    ),
    enabled: enabled && cleanProvider.length > 0,
    staleTime: 15_000,
    retry: false,
    queryFn: async (): Promise<ProviderControlsData> => {
      try {
        const result = await paseo.providers.listControls({
          provider: formatProviderModelSpec(cleanProvider, cleanModel || undefined),
          cwd: cwd || ".",
          ...(cleanMode ? { modeId: cleanMode } : {}),
          ...(cleanThinking ? { thinkingOptionId: cleanThinking } : {}),
          ...(hasProviderOptions ? { providerOptions } : {}),
        });

        const controls: ProviderControlItem[] = [];
        for (const raw of result.controls ?? []) {
          if (raw.type === "toggle") {
            controls.push({
              type: "toggle",
              key: raw.key,
              label: raw.label,
              description: raw.description,
              defaultValue: raw.defaultValue,
            });
          } else if (raw.type === "select") {
            controls.push({
              type: "select",
              key: raw.key,
              label: raw.label,
              description: raw.description,
              defaultValue: raw.defaultValue,
              choices: raw.choices.map((choice) => ({
                value: choice.value,
                label: choice.label,
                description: choice.description,
              })),
            });
          }
        }

        return {
          controls,
          effectiveOptions: result.options ?? {},
        };
      } catch {
        return { controls: [], effectiveOptions: {} };
      }
    },
  });
}

function useWorkspaceTeamMutation<
  TInput extends { workspaceId: string },
  TResult,
>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: TEAM_QUERY_KEYS.workspaceTeam(variables.workspaceId.trim()),
      });
    },
  });
}

export function useStartOrMessageEngineer() {
  return useWorkspaceTeamMutation(useRpc(startOrMessageEngineerRpc));
}

export function useMessageGuild() {
  return useWorkspaceTeamMutation(useRpc(messageGuildRpc));
}

export const EMPTY_SELECT_VALUE = "__none__";

export interface SelectOption {
  value: string;
  label: string;
}

export function ensureOptionPresent(
  options: SelectOption[],
  currentValue: string,
  formatSavedLabel: (value: string) => string,
): SelectOption[] {
  if (!currentValue || currentValue === EMPTY_SELECT_VALUE) return options;
  if (options.some((entry) => entry.value === currentValue)) return options;
  return [
    ...options,
    { value: currentValue, label: formatSavedLabel(currentValue) },
  ];
}

export function formatAgentProfileOptionLabel(
  profile: AgentProfileOption,
): string {
  const spec = formatProviderModelSpec(profile.provider, profile.model);
  const suffix = profile.thinkingOptionId ? ` · ${profile.thinkingOptionId}` : "";
  return `${profile.name} (${spec}${suffix})`;
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface EngineerModelSummary {
  provider: string;
  label: string;
}

export function resolveEngineerModelSummary(
  engineer: EngineerConfig,
  profiles?: readonly AgentProfileOption[],
  t: TeamTranslator = defaultEnglishT,
): EngineerModelSummary {
  if (engineer.modelConfigMode === "profile") {
    const profile = profiles?.find((entry) => entry.id === engineer.agentProfileId);
    if (profile) {
      return {
        provider: profile.provider,
        label: formatAgentProfileOptionLabel(profile),
      };
    }
    if (engineer.agentProfileId) {
      return {
        provider: engineer.provider,
        label: t("common.profilePrefix", { id: engineer.agentProfileId }),
      };
    }
    return {
      provider: "",
      label: t("common.profileNotSelected"),
    };
  }

  if (!engineer.provider.trim()) {
    return {
      provider: "",
      label: t("common.defaultProvider"),
    };
  }

  const parts = [
    formatProviderModelSpec(engineer.provider, engineer.model || undefined),
    engineer.thinkingOptionId || null,
    engineer.modeId || null,
  ].filter((part): part is string => Boolean(part));

  return {
    provider: engineer.provider,
    label: parts.join(" · "),
  };
}
