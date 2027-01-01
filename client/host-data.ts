import type { SubscriptionEvent } from "@getpaseo/plugin";
import {
  type PluginClientContext,
  type PluginSubscriptionHandle,
  type PluginTabLocation,
  type PluginWorkspaceLayout,
  usePaseo,
  useRpc,
} from "@getpaseo/plugin/client";
import type { ToastApi } from "@getpaseo/plugin/client/ui";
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
  useState,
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

const KNOWLEDGE_INVALIDATIONS = [
  TEAM_KNOWLEDGE_ROOT,
  TEAM_JOURNAL_ROOT,
  TEAM_DRIFT_ROOT,
  TEAM_ROLE_PREVIEW_ROOT,
] as const;

const TEAM_EVENT_INVALIDATIONS: Record<string, readonly (readonly unknown[])[]> = {
  engineers: [
    TEAM_QUERY_KEYS.engineers,
    TEAM_QUERY_KEYS.workspaceTeams,
    TEAM_KNOWLEDGE_ROOT,
    TEAM_DRIFT_ROOT,
    TEAM_ROLE_PREVIEW_ROOT,
  ],
  project: [
    TEAM_QUERY_KEYS.projectTeams,
    TEAM_QUERY_KEYS.projectSummaries,
    TEAM_QUERY_KEYS.workspaceTeams,
    TEAM_KNOWLEDGE_ROOT,
    TEAM_DRIFT_ROOT,
    TEAM_ROLE_PREVIEW_ROOT,
  ],
  knowledge: KNOWLEDGE_INVALIDATIONS,
  dream: KNOWLEDGE_INVALIDATIONS,
  settings: [TEAM_DREAM_SETTINGS_ROOT, TEAM_KNOWLEDGE_ROOT, TEAM_DRIFT_ROOT],
};

export function invalidateQueriesForTeamEvent(
  queryClient: QueryClient,
  event: TeamChangeEvent,
): void {
  const keys =
    event.reason === "agent_lifecycle"
      ? [
          event.workspaceId
            ? TEAM_QUERY_KEYS.workspaceTeam(event.workspaceId)
            : TEAM_QUERY_KEYS.workspaceTeams,
          TEAM_DRIFT_ROOT,
        ]
      : (TEAM_EVENT_INVALIDATIONS[event.reason] ?? [TEAM_DATA_ROOT]);
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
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

  function closeSubscription(target?: PluginSubscriptionHandle) {
    const handle = target ?? subscriptionHandle;
    if (!handle) return;
    if (subscriptionHandle === handle) {
      subscriptionHandle = null;
    }
    try {
      handle();
    } catch {
      // Ignore teardown errors.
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
        dispatchEvent,
        {
          onClosed: () => {
            if (subscriptionHandle === handle) {
              subscriptionHandle = null;
            }
            scheduleReconnect();
          },
        },
      );
    } catch {
      subscriptionHandle = null;
      scheduleReconnect();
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
          dispatchEvent({ reason: "sync", timestamp: Date.now() });
        }
      },
      () => {
        closeSubscription(handle);
        scheduleReconnect();
      },
    );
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
      if (listeners.size === 0) {
        clearReconnectTimer();
        reconnectAttempt = 0;
        closeSubscription();
      }
    };
  }

  function attachQueryClient(queryClient: QueryClient): () => void {
    if (disposed) return () => {};
    let entry = queryClientRefs.get(queryClient);
    if (!entry) {
      entry = {
        count: 0,
        unsubscribe: subscribe((event) =>
          invalidateQueriesForTeamEvent(queryClient, event),
        ),
      };
      queryClientRefs.set(queryClient, entry);
    }
    entry.count += 1;

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = queryClientRefs.get(queryClient);
      if (!current) return;
      if (--current.count <= 0) {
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
    closeSubscription();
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
      void queryClient.invalidateQueries({
        queryKey: TEAM_QUERY_KEYS.projectTeam(variables.projectPath.trim()),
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
      return (result.config.agentProfiles ?? []).map((profile) => ({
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

function mapNamedId(entry: { id: string; label?: string }) {
  return { id: entry.id, label: entry.label || entry.id };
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
        ...mapNamedId(model),
        thinkingOptions: (model.thinkingOptions ?? []).map(mapNamedId),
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
      return (result.modes ?? []).map(mapNamedId);
    },
  });
}

function normalizeProviderOptions(
  options: Record<string, ProviderOptionValue>,
): { providerOptions: Record<string, unknown>; serialized: string } {
  const providerOptions: Record<string, unknown> = {};
  let hasEntries = false;
  for (const key of Object.keys(options).sort()) {
    const value = options[key];
    if (value !== null && value !== undefined) {
      providerOptions[key] = value;
      hasEntries = true;
    }
  }
  return {
    providerOptions,
    serialized: hasEntries ? JSON.stringify(providerOptions) : "",
  };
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
  const { providerOptions, serialized } = normalizeProviderOptions(options);

  return useQuery({
    queryKey: TEAM_QUERY_KEYS.providerControls(
      cleanProvider,
      cleanModel,
      cleanMode,
      cleanThinking,
      serialized,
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
          ...(serialized ? { providerOptions } : {}),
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
              choices: raw.choices.map((c) => ({
                value: c.value,
                label: c.label,
                description: c.description,
              })),
            });
          }
        }
        return { controls, effectiveOptions: result.options ?? {} };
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

function revealAgentTab(
  workspaceLayout: PluginWorkspaceLayout,
  targetAgentId: string,
): PluginTabLocation {
  const layoutState = workspaceLayout.get();
  const existingTab = layoutState.tabs.find(
    (tab) =>
      tab.panelId === "paseo/agent" && tab.params.agentId === targetAgentId,
  );
  if (
    existingTab &&
    (existingTab.paneId === null ||
      layoutState.panes.some((pane) => pane.id === existingTab.paneId))
  ) {
    workspaceLayout.focus(existingTab.id);
    return { tabId: existingTab.id, paneId: existingTab.paneId };
  }
  const location = workspaceLayout.open(
    {
      panelId: "paseo/agent",
      params: { agentId: targetAgentId },
    },
    { intent: "reveal" },
  );
  if (location?.tabId) {
    workspaceLayout.focus(location.tabId);
  }
  return location;
}

export interface WorkspaceEngineerActionsOptions {
  toast: Pick<ToastApi, "show" | "error">;
  t?: TeamTranslator;
  onFocused?: () => void;
}

export function useWorkspaceEngineerActions(
  workspaceId: string | null | undefined,
  workspaceLayout: PluginWorkspaceLayout,
  options: WorkspaceEngineerActionsOptions,
) {
  const { toast, onFocused } = options;
  const t = options.t ?? defaultEnglishT;
  const startOrMessage = useStartOrMessageEngineer();
  const messageGuild = useMessageGuild();
  const [pendingSlug, setPendingSlug] = useState<string | null>(null);

  useEffect(() => {
    setPendingSlug(null);
  }, [workspaceId]);

  function focusAgentTab(agentId: string): boolean {
    try {
      revealAgentTab(workspaceLayout, agentId);
      onFocused?.();
      return true;
    } catch (error) {
      toast.error(getErrorMessage(error));
      return false;
    }
  }

  async function runEngineerAction(
    engineerSlug: string,
    payload: { forceNew?: boolean; message?: string },
    opts: {
      trackPending: boolean;
      existingToastKey: "workspacePanel.focusedToast" | "workspacePanel.messagedToast";
      focusOnExisting: boolean;
    },
  ): Promise<boolean> {
    const cleanWorkspaceId = workspaceId?.trim();
    if (!cleanWorkspaceId) return false;
    try {
      if (opts.trackPending) setPendingSlug(engineerSlug);
      const result = await startOrMessage.mutateAsync({
        workspaceId: cleanWorkspaceId,
        engineerSlug,
        ...payload,
        source: "ui",
      });
      toast.show(
        t(
          result.action === "started"
            ? "workspacePanel.startedToast"
            : opts.existingToastKey,
          { name: result.engineerName },
        ),
        { variant: "success" },
      );
      if (opts.focusOnExisting || result.action === "started") {
        focusAgentTab(result.agentId);
      }
      return true;
    } catch (error) {
      toast.error(getErrorMessage(error));
      return false;
    } finally {
      if (opts.trackPending) setPendingSlug(null);
    }
  }

  function handleStartEngineer(
    engineerSlug: string,
    forceNew = false,
  ): Promise<boolean> {
    return runEngineerAction(
      engineerSlug,
      { forceNew },
      {
        trackPending: true,
        existingToastKey: "workspacePanel.focusedToast",
        focusOnExisting: true,
      },
    );
  }

  function handleMessageEngineer(
    engineerSlug: string,
    message = "",
  ): Promise<boolean> {
    const cleanMessage = message.trim();
    return runEngineerAction(
      engineerSlug,
      cleanMessage ? { message: cleanMessage } : {},
      {
        trackPending: false,
        existingToastKey: "workspacePanel.messagedToast",
        focusOnExisting: false,
      },
    );
  }

  async function handleSendGuildMessage(
    guildSlug: string,
    message: string,
    opts?: {
      guildLabel?: string;
      warnOnEmpty?: boolean;
      showWarningsWithDeliveries?: boolean;
    },
  ): Promise<boolean> {
    const cleanWorkspaceId = workspaceId?.trim();
    if (!cleanWorkspaceId) return false;
    const cleanMessage = message.trim();
    if (!cleanMessage) {
      if (opts?.warnOnEmpty) {
        toast.show(t("workspacePanel.enterGuildMessageWarning"), {
          variant: "warning",
        });
      }
      return false;
    }
    try {
      const result = await messageGuild.mutateAsync({
        workspaceId: cleanWorkspaceId,
        guild: guildSlug,
        message: cleanMessage,
        source: "ui",
      });
      if (result.deliveries.length > 0) {
        toast.show(
          t("workspacePanel.notifiedGuildToast", {
            count: result.deliveries.length,
            guild: opts?.guildLabel ?? result.guild,
          }),
          { variant: "success" },
        );
      }
      if (
        result.warnings.length > 0 &&
        (opts?.showWarningsWithDeliveries || result.deliveries.length === 0)
      ) {
        toast.show(result.warnings[0], { variant: "warning" });
      }
      return true;
    } catch (error) {
      toast.error(getErrorMessage(error));
      return false;
    }
  }

  return {
    pendingSlug,
    isStarting: startOrMessage.isPending,
    isMessagingGuild: messageGuild.isPending,
    isBusy: startOrMessage.isPending || messageGuild.isPending,
    focusAgentTab,
    handleStartEngineer,
    handleMessageEngineer,
    handleSendGuildMessage,
  };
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

export function buildSelectOptions(
  items: readonly SelectOption[],
  currentValue: string,
  emptyLabel: string,
  savedSuffixFormatter: (value: string) => string,
): SelectOption[] {
  return ensureOptionPresent(
    [{ label: emptyLabel, value: EMPTY_SELECT_VALUE }, ...items],
    currentValue,
    savedSuffixFormatter,
  );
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
