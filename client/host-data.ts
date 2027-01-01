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
  deleteWorkerRpc,
  factoryChangedSubscription,
  getProjectWorkforceRpc,
  listProjectSummariesRpc,
  listWorkersRpc,
  listWorkspaceWorkforceRpc,
  messageTeamRpc,
  saveProjectWorkforceRpc,
  saveWorkerRpc,
  startOrMessageWorkerRpc,
} from "../shared/rpc";
import {
  formatProviderModelSpec,
  type ProviderOptionValue,
  type WorkerConfig,
} from "../shared/types";
import { defaultEnglishT, type FactoryTranslator } from "./i18n";

export const FACTORY_QUERY_ROOT = ["factory"] as const;
export const FACTORY_DATA_ROOT = ["factory", "data"] as const;
export const FACTORY_CATALOG_ROOT = ["factory", "catalog"] as const;
export const FACTORY_KNOWLEDGE_ROOT = [...FACTORY_DATA_ROOT, "knowledge"] as const;
export const FACTORY_JOURNAL_ROOT = [...FACTORY_DATA_ROOT, "journal"] as const;
export const FACTORY_DREAM_SETTINGS_ROOT = [...FACTORY_DATA_ROOT, "dream-settings"] as const;
export const FACTORY_DRIFT_ROOT = [...FACTORY_DATA_ROOT, "context-drift"] as const;
export const FACTORY_ROLE_PREVIEW_ROOT = [...FACTORY_DATA_ROOT, "role-preview"] as const;

export const FACTORY_QUERY_KEYS = {
  workers: [...FACTORY_DATA_ROOT, "workers"] as const,
  projectSummaries: [...FACTORY_DATA_ROOT, "project-summaries"] as const,
  projectWorkforces: [...FACTORY_DATA_ROOT, "project-workforce"] as const,
  projectWorkforce: (projectPath: string) =>
    [...FACTORY_DATA_ROOT, "project-workforce", projectPath] as const,
  workspaceWorkforces: [...FACTORY_DATA_ROOT, "workspace-workforce"] as const,
  workspaceWorkforce: (workspaceId: string) =>
    [...FACTORY_DATA_ROOT, "workspace-workforce", workspaceId] as const,

  projects: (hostId = "") => [...FACTORY_CATALOG_ROOT, hostId, "projects"] as const,
  agentProfiles: (hostId = "") =>
    [...FACTORY_CATALOG_ROOT, hostId, "agent-profiles"] as const,
  providers: (hostId = "") =>
    [...FACTORY_CATALOG_ROOT, hostId, "providers"] as const,
  providerModels: (provider: string, cwd: string, hostId = "") =>
    [...FACTORY_CATALOG_ROOT, hostId, "provider-models", provider, cwd] as const,
  providerModes: (provider: string, cwd: string, hostId = "") =>
    [...FACTORY_CATALOG_ROOT, hostId, "provider-modes", provider, cwd] as const,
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
      ...FACTORY_CATALOG_ROOT,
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

export type FactoryChangeEvent = SubscriptionEvent<typeof factoryChangedSubscription>;

export interface FactorySyncHub {
  subscribe(listener: (event: FactoryChangeEvent) => void): () => void;
  attachQueryClient(queryClient: QueryClient): () => void;
  dispose(): void;
}

const KNOWLEDGE_INVALIDATIONS = [
  FACTORY_KNOWLEDGE_ROOT,
  FACTORY_JOURNAL_ROOT,
  FACTORY_DRIFT_ROOT,
  FACTORY_ROLE_PREVIEW_ROOT,
] as const;

const FACTORY_EVENT_INVALIDATIONS: Record<string, readonly (readonly unknown[])[]> = {
  workers: [
    FACTORY_QUERY_KEYS.workers,
    FACTORY_QUERY_KEYS.workspaceWorkforces,
    FACTORY_KNOWLEDGE_ROOT,
    FACTORY_DRIFT_ROOT,
    FACTORY_ROLE_PREVIEW_ROOT,
  ],
  project: [
    FACTORY_QUERY_KEYS.projectWorkforces,
    FACTORY_QUERY_KEYS.projectSummaries,
    FACTORY_QUERY_KEYS.workspaceWorkforces,
    FACTORY_KNOWLEDGE_ROOT,
    FACTORY_DRIFT_ROOT,
    FACTORY_ROLE_PREVIEW_ROOT,
  ],
  knowledge: KNOWLEDGE_INVALIDATIONS,
  dream: KNOWLEDGE_INVALIDATIONS,
  settings: [FACTORY_DREAM_SETTINGS_ROOT, FACTORY_KNOWLEDGE_ROOT, FACTORY_DRIFT_ROOT],
};

export function invalidateQueriesForFactoryEvent(
  queryClient: QueryClient,
  event: FactoryChangeEvent,
): void {
  const keys =
    event.reason === "agent_lifecycle"
      ? [
          event.workspaceId
            ? FACTORY_QUERY_KEYS.workspaceWorkforce(event.workspaceId)
            : FACTORY_QUERY_KEYS.workspaceWorkforces,
          FACTORY_DRIFT_ROOT,
        ]
      : (FACTORY_EVENT_INVALIDATIONS[event.reason] ?? [FACTORY_DATA_ROOT]);
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

/**
 * Per-host ref-counted hub that keeps at most one `factoryChangedSubscription`
 * open for all mounted React hooks and slash-command listeners on that host.
 */
export function createFactorySyncHub(client: PluginClientContext): FactorySyncHub {
  const listeners = new Set<(event: FactoryChangeEvent) => void>();
  const queryClientRefs = new Map<
    QueryClient,
    { count: number; unsubscribe: () => void }
  >();
  let subscriptionHandle: PluginSubscriptionHandle | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let needsSyncOnConnect = false;
  let disposed = false;

  function dispatchEvent(event: FactoryChangeEvent) {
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
        factoryChangedSubscription,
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

  function subscribe(listener: (event: FactoryChangeEvent) => void): () => void {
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
          invalidateQueriesForFactoryEvent(queryClient, event),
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

const FactorySyncHubContext = createContext<FactorySyncHub | null>(null);

export function withFactorySyncHub<Props extends object>(
  hub: FactorySyncHub,
  Component: ComponentType<Props>,
): ComponentType<Props> {
  function FactorySyncWrapped(props: Props) {
    return createElement(
      FactorySyncHubContext.Provider,
      { value: hub },
      createElement(Component, props),
    );
  }
  FactorySyncWrapped.displayName = `WithFactorySyncHub(${Component.displayName || Component.name || "Component"})`;
  return FactorySyncWrapped;
}

/** Attach the current QueryClient to the host's single shared factoryChangedSubscription. */
export function useFactoryChangedSync(enabled = true) {
  const hub = useContext(FactorySyncHubContext);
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

export function useWorkersQuery(enabled = true) {
  useFactoryChangedSync(enabled);
  const listWorkers = useRpc(listWorkersRpc);

  return useQuery({
    queryKey: FACTORY_QUERY_KEYS.workers,
    enabled,
    staleTime: 10_000,
    queryFn: () => listWorkers(EMPTY_INPUT),
  });
}

function invalidateWorkerQueries(queryClient: QueryClient) {
  void queryClient.invalidateQueries({ queryKey: FACTORY_QUERY_KEYS.workers });
  void queryClient.invalidateQueries({ queryKey: FACTORY_QUERY_KEYS.workspaceWorkforces });
}

export function useSaveWorker() {
  const queryClient = useQueryClient();
  const saveWorker = useRpc(saveWorkerRpc);

  return useMutation({
    mutationFn: (input: { worker: WorkerConfig; previousSlug?: string }) =>
      saveWorker(input),
    onSuccess: () => invalidateWorkerQueries(queryClient),
  });
}

export function useDeleteWorker() {
  const queryClient = useQueryClient();
  const deleteWorker = useRpc(deleteWorkerRpc);

  return useMutation({
    mutationFn: (slug: string) => deleteWorker({ slug }),
    onSuccess: () => invalidateWorkerQueries(queryClient),
  });
}

export function useProjectsList(enabled = true, hostId = "") {
  const paseo = usePaseo();

  return useQuery({
    queryKey: FACTORY_QUERY_KEYS.projects(hostId),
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
  useFactoryChangedSync(enabled);
  const listProjectSummaries = useRpc(listProjectSummariesRpc);

  return useQuery({
    queryKey: FACTORY_QUERY_KEYS.projectSummaries,
    enabled,
    staleTime: 15_000,
    queryFn: () => listProjectSummaries(EMPTY_INPUT),
  });
}

export function useProjectWorkforceQuery(projectPath: string | null | undefined, enabled = true) {
  const cleanPath = projectPath?.trim() ?? "";
  const isEnabled = enabled && cleanPath.length > 0;
  useFactoryChangedSync(isEnabled);
  const getProjectWorkforce = useRpc(getProjectWorkforceRpc);

  return useQuery({
    queryKey: FACTORY_QUERY_KEYS.projectWorkforce(cleanPath),
    enabled: isEnabled,
    staleTime: 10_000,
    queryFn: () => getProjectWorkforce({ projectPath: cleanPath }),
  });
}

export function useSaveProjectWorkforce() {
  const queryClient = useQueryClient();
  const saveProjectWorkforce = useRpc(saveProjectWorkforceRpc);

  return useMutation({
    mutationFn: saveProjectWorkforce,
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: FACTORY_QUERY_KEYS.projectWorkforce(variables.projectPath.trim()),
      });
      void queryClient.invalidateQueries({ queryKey: FACTORY_QUERY_KEYS.projectSummaries });
      void queryClient.invalidateQueries({ queryKey: FACTORY_QUERY_KEYS.workspaceWorkforces });
    },
  });
}

export function useWorkspaceWorkforceQuery(workspaceId: string | null | undefined, enabled = true) {
  const cleanWorkspaceId = workspaceId?.trim() ?? "";
  const isEnabled = enabled && cleanWorkspaceId.length > 0;
  useFactoryChangedSync(isEnabled);
  const listWorkspaceWorkforce = useRpc(listWorkspaceWorkforceRpc);

  return useQuery({
    queryKey: FACTORY_QUERY_KEYS.workspaceWorkforce(cleanWorkspaceId),
    enabled: isEnabled,
    staleTime: 5_000,
    queryFn: () => listWorkspaceWorkforce({ workspaceId: cleanWorkspaceId }),
  });
}

export function useAgentProfiles(enabled = true, hostId = "") {
  const paseo = usePaseo();

  return useQuery({
    queryKey: FACTORY_QUERY_KEYS.agentProfiles(hostId),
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
    queryKey: FACTORY_QUERY_KEYS.providers(hostId),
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
    queryKey: FACTORY_QUERY_KEYS.providerModels(cleanProvider, cwd ?? "", hostId),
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
    queryKey: FACTORY_QUERY_KEYS.providerModes(cleanProvider, cwd ?? "", hostId),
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
    queryKey: FACTORY_QUERY_KEYS.providerControls(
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

function useWorkspaceWorkforceMutation<
  TInput extends { workspaceId: string },
  TResult,
>(mutationFn: (input: TInput) => Promise<TResult>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: FACTORY_QUERY_KEYS.workspaceWorkforce(variables.workspaceId.trim()),
      });
    },
  });
}

export function useStartOrMessageWorker() {
  return useWorkspaceWorkforceMutation(useRpc(startOrMessageWorkerRpc));
}

export function useMessageTeam() {
  return useWorkspaceWorkforceMutation(useRpc(messageTeamRpc));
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

export interface WorkspaceWorkerActionsOptions {
  toast: Pick<ToastApi, "show" | "error">;
  t?: FactoryTranslator;
  onFocused?: () => void;
}

export function useWorkspaceWorkerActions(
  workspaceId: string | null | undefined,
  workspaceLayout: PluginWorkspaceLayout,
  options: WorkspaceWorkerActionsOptions,
) {
  const { toast, onFocused } = options;
  const t = options.t ?? defaultEnglishT;
  const startOrMessage = useStartOrMessageWorker();
  const messageTeam = useMessageTeam();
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

  async function runWorkerAction(
    workerSlug: string,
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
      if (opts.trackPending) setPendingSlug(workerSlug);
      const result = await startOrMessage.mutateAsync({
        workspaceId: cleanWorkspaceId,
        workerSlug,
        ...payload,
        source: "ui",
      });
      toast.show(
        t(
          result.action === "started"
            ? "workspacePanel.startedToast"
            : opts.existingToastKey,
          { name: result.workerName },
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

  function handleStartWorker(
    workerSlug: string,
    forceNew = false,
  ): Promise<boolean> {
    return runWorkerAction(
      workerSlug,
      { forceNew },
      {
        trackPending: true,
        existingToastKey: "workspacePanel.focusedToast",
        focusOnExisting: true,
      },
    );
  }

  function handleMessageWorker(
    workerSlug: string,
    message = "",
  ): Promise<boolean> {
    const cleanMessage = message.trim();
    return runWorkerAction(
      workerSlug,
      cleanMessage ? { message: cleanMessage } : {},
      {
        trackPending: false,
        existingToastKey: "workspacePanel.messagedToast",
        focusOnExisting: false,
      },
    );
  }

  async function handleSendTeamMessage(
    teamSlug: string,
    message: string,
    opts?: {
      teamLabel?: string;
      warnOnEmpty?: boolean;
      showWarningsWithDeliveries?: boolean;
    },
  ): Promise<boolean> {
    const cleanWorkspaceId = workspaceId?.trim();
    if (!cleanWorkspaceId) return false;
    const cleanMessage = message.trim();
    if (!cleanMessage) {
      if (opts?.warnOnEmpty) {
        toast.show(t("workspacePanel.enterTeamMessageWarning"), {
          variant: "warning",
        });
      }
      return false;
    }
    try {
      const result = await messageTeam.mutateAsync({
        workspaceId: cleanWorkspaceId,
        team: teamSlug,
        message: cleanMessage,
        source: "ui",
      });
      if (result.deliveries.length > 0) {
        toast.show(
          t("workspacePanel.notifiedTeamToast", {
            count: result.deliveries.length,
            team: opts?.teamLabel ?? result.team,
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
    isMessagingTeam: messageTeam.isPending,
    isBusy: startOrMessage.isPending || messageTeam.isPending,
    focusAgentTab,
    handleStartWorker,
    handleMessageWorker,
    handleSendTeamMessage,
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

export interface WorkerModelSummary {
  provider: string;
  label: string;
}

export function resolveWorkerModelSummary(
  worker: WorkerConfig,
  profiles?: readonly AgentProfileOption[],
  t: FactoryTranslator = defaultEnglishT,
): WorkerModelSummary {
  if (worker.modelConfigMode === "profile") {
    const profile = profiles?.find((entry) => entry.id === worker.agentProfileId);
    if (profile) {
      return {
        provider: profile.provider,
        label: formatAgentProfileOptionLabel(profile),
      };
    }
    if (worker.agentProfileId) {
      return {
        provider: worker.provider,
        label: t("common.profilePrefix", { id: worker.agentProfileId }),
      };
    }
    return {
      provider: "",
      label: t("common.profileNotSelected"),
    };
  }

  if (!worker.provider.trim()) {
    return {
      provider: "",
      label: t("common.defaultProvider"),
    };
  }

  const parts = [
    formatProviderModelSpec(worker.provider, worker.model || undefined),
    worker.thinkingOptionId || null,
    worker.modeId || null,
  ].filter((part): part is string => Boolean(part));

  return {
    provider: worker.provider,
    label: parts.join(" · "),
  };
}
