import {
  type PluginClientContext,
  type PluginComposer,
  type PluginComposerItemProps,
  useComposer,
  useRpc,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import { Action, Select } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { previewRoleContextRpc } from "../shared/rpc";
import {
  getDefaultProjectWorkerSlug,
  WORKER_METADATA_KEY,
  WorkerAgentMetadataSchema,
  type WorkerConfig,
} from "../shared/types";
import {
  type AgentProfileOption,
  EMPTY_SELECT_VALUE,
  FACTORY_ROLE_PREVIEW_ROOT,
  resolveWorkerModelSummary,
  useAgentProfiles,
  useProjectsList,
  useProjectWorkforceQuery,
  useWorkersQuery,
  useWorkspaceWorkforceQuery,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";
import { useTrackedNewWorkspaceProject } from "./project-context-store";

const INLINE_START = "[Factory Workforce Context]";
const INLINE_END = "[/Factory Workforce Context]";
const EMPTY_WORKERS: readonly WorkerConfig[] = [];

type ComposerOptionValue = PluginComposer["agent"]["options"][string];

interface ComposerAgentSnapshot {
  provider: string | null;
  model: string | null;
  mode: string | null;
  thinking: string | null;
  options: Record<string, ComposerOptionValue>;
}

interface ComposerScopeState {
  generation: number;
  mountCount: number;
  baseline: ComposerAgentSnapshot | null;
  lastRequestedProvider: string | null;
  pendingSlug: string | null | undefined;
  lastAutoAppliedProjectId: string | null;
  baselineTouchedOptionKeys: Set<string>;
  optionKeys: string[];
  hadModel: boolean;
  ownedPrefix: string | null;
  ownedWorkerSlug: string | null;
  lastReconciledSignature: string | null;
}

const composerScopeStates = new Map<string, ComposerScopeState>();

function getScopeState(scopeKey: string): ComposerScopeState {
  let state = composerScopeStates.get(scopeKey);
  if (!state) {
    state = {
      generation: 0,
      mountCount: 0,
      baseline: null,
      lastRequestedProvider: null,
      pendingSlug: undefined,
      lastAutoAppliedProjectId: null,
      baselineTouchedOptionKeys: new Set(),
      optionKeys: [],
      hadModel: false,
      ownedPrefix: null,
      ownedWorkerSlug: null,
      lastReconciledSignature: null,
    };
    composerScopeStates.set(scopeKey, state);
  }
  return state;
}

function parseWorkerMeta(metadata: PluginComposer["agent"]["metadata"]) {
  const parsed = WorkerAgentMetadataSchema.safeParse(metadata?.[WORKER_METADATA_KEY]);
  return parsed.success ? parsed.data : null;
}

function buildWorkerMetadataPayload(
  worker: WorkerConfig,
  inlineContextInjected: boolean,
  contextFingerprint?: string,
) {
  return {
    [WORKER_METADATA_KEY]: {
      workerSlug: worker.slug,
      workerName: worker.name,
      teams: worker.teams,
      inlineContextInjected,
      ...(contextFingerprint ? { contextFingerprint } : {}),
    },
  };
}

function snapshotComposerAgent(composer: PluginComposer): ComposerAgentSnapshot {
  const { provider, model, mode, thinking, options } = composer.agent;
  return {
    provider: provider ?? null,
    model: model ?? null,
    mode: mode ?? null,
    thinking: thinking ?? null,
    options: { ...(options ?? {}) },
  };
}

function resetBaselineState(scope: ComposerScopeState): void {
  scope.baseline = null;
  scope.lastRequestedProvider = null;
  scope.baselineTouchedOptionKeys.clear();
  scope.optionKeys = [];
  scope.hadModel = false;
}

function clearOwnedPrefix(scope: ComposerScopeState): void {
  scope.ownedPrefix = null;
  scope.ownedWorkerSlug = null;
  scope.lastReconciledSignature = null;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameJsonValue(v, b[i]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const keys = Object.keys(aObj);
  return (
    keys.length === Object.keys(bObj).length &&
    keys.every((k) => Object.hasOwn(bObj, k) && sameJsonValue(aObj[k], bObj[k]))
  );
}

function recordBaselineOptionDiffs(
  touched: Set<string>,
  current: Readonly<Record<string, ComposerOptionValue>>,
  baseline: Readonly<Record<string, ComposerOptionValue>>,
): void {
  for (const key of new Set([...Object.keys(current), ...Object.keys(baseline)])) {
    if (
      Object.hasOwn(current, key) !== Object.hasOwn(baseline, key) ||
      !sameJsonValue(current[key], baseline[key])
    ) {
      touched.add(key);
    }
  }
}

function resolveWorkerSettings(
  worker: WorkerConfig,
  profiles: readonly AgentProfileOption[] | undefined,
) {
  const profile =
    worker.modelConfigMode === "profile" && worker.agentProfileId
      ? profiles?.find((entry) => entry.id === worker.agentProfileId)
      : undefined;
  const rawOptions = profile
    ? { ...profile.featureValues, ...profile.options }
    : worker.providerOptions;
  const options: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of Object.entries(rawOptions ?? {})) {
    if (val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      options[key] = val;
    }
  }
  const src = profile ?? worker;
  return {
    provider: (src.provider ?? "").trim(),
    model: (src.model ?? "").trim(),
    modeId: (src.modeId ?? "").trim(),
    thinkingOptionId: (src.thinkingOptionId ?? "").trim(),
    options,
  };
}

function buildOptionsPatch(
  cleanOptions: Readonly<Record<string, ComposerOptionValue>>,
  baseline: ComposerAgentSnapshot | null,
  matchesBaseline: boolean,
  providerReset: boolean,
  scope: ComposerScopeState,
  composer: PluginComposer,
): Record<string, ComposerOptionValue> {
  const patch: Record<string, ComposerOptionValue> = {};
  const restoreVal = (key: string) =>
    matchesBaseline && baseline && Object.hasOwn(baseline.options, key)
      ? baseline.options[key]
      : null;

  if (!providerReset) {
    for (const prevKey of scope.optionKeys) {
      if (!(prevKey in cleanOptions)) patch[prevKey] = restoreVal(prevKey);
    }
  }
  if (matchesBaseline && baseline) {
    const syncKeys = new Set(scope.baselineTouchedOptionKeys);
    if (composer.agent.provider === baseline.provider) {
      recordBaselineOptionDiffs(syncKeys, composer.agent.options ?? {}, baseline.options);
    } else if (providerReset) {
      for (const key of Object.keys(baseline.options)) syncKeys.add(key);
    }
    for (const key of syncKeys) {
      if (!(key in cleanOptions) && !(key in patch)) patch[key] = restoreVal(key);
    }
  }
  return Object.assign(patch, cleanOptions);
}

function buildOwnedPrefix(contextBlock: string): string {
  const trimmed = contextBlock.trim();
  return trimmed ? `${trimmed}\n\n` : "";
}

function roleSignature(slug: string, inline: boolean, fp: string, prefix: string): string {
  return `${slug}:${inline}:${fp}:${prefix}`;
}

function stripOwnedPrefix(prompt: string, ownedPrefix: string | null): string | null {
  if (!ownedPrefix) return null;
  if (prompt.startsWith(ownedPrefix)) return prompt.slice(ownedPrefix.length);
  const trimmed = ownedPrefix.trimEnd();
  return trimmed.length > 0 && prompt === trimmed ? "" : null;
}

function hasInlineContextBlock(prompt: string): boolean {
  const start = prompt.indexOf(INLINE_START);
  return start !== -1 && prompt.indexOf(INLINE_END, start + INLINE_START.length) !== -1;
}

async function runComposerStep(
  scope: ComposerScopeState,
  gen: number,
  step: () => Promise<void>,
): Promise<boolean> {
  try {
    await step();
  } catch {
    // Ignore unsupported provider, model, mode, thinking, or option mutations.
  }
  return scope.generation === gen;
}

function DraftComposerWorkerPicker({
  client,
  hostId,
  composer,
}: {
  client: PluginClientContext;
  hostId: string;
  composer: PluginComposer;
}) {
  const { t } = useFactoryTranslation();
  const composerRef = useRef(composer);
  composerRef.current = composer;

  const isNewWorkspace = composer.context === "new-workspace";
  const isDraft = composer.context === "draft";

  const trackedNewWs = useTrackedNewWorkspaceProject();
  const projectsQuery = useProjectsList(isNewWorkspace, hostId);
  const workspacesFilter = useMemo(() => ({ hosts: isDraft ? [hostId] : [] }), [hostId, isDraft]);
  const workspaceRefs = useWorkspaces(workspacesFilter);
  const previewRoleContext = useRpc(previewRoleContextRpc);

  const draftWorkspaceId = useMemo(() => {
    if (!isDraft) return null;
    let fallbackId: string | null = null;
    for (const ref of workspaceRefs) {
      if (ref.hostId !== hostId) continue;
      try {
        const { focusedTabId, tabs } = client.workspaceLayout(ref.id).get();
        if (focusedTabId && tabs.find((tab) => tab.id === focusedTabId)?.panelId === "paseo/draft") {
          return ref.id;
        }
        if (!fallbackId && tabs.some((tab) => tab.panelId === "paseo/draft")) fallbackId = ref.id;
      } catch {
        // Ignore workspaces without a local layout handle.
      }
    }
    return fallbackId;
  }, [client, hostId, isDraft, workspaceRefs]);

  const newWsProjectId = isNewWorkspace && trackedNewWs.hostId === hostId ? trackedNewWs.projectId : null;
  const newWsProjectPath =
    isNewWorkspace && newWsProjectId
      ? ((projectsQuery.data ?? []).find((p) => p.id === newWsProjectId)?.path ?? null)
      : null;

  const workersQuery = useWorkersQuery(isNewWorkspace);
  const newWsWorkforceQuery = useProjectWorkforceQuery(newWsProjectPath, isNewWorkspace && Boolean(newWsProjectPath));
  const draftWsWorkforceQuery = useWorkspaceWorkforceQuery(draftWorkspaceId, isDraft && Boolean(draftWorkspaceId));
  const allWorkers = workersQuery.data?.workers ?? EMPTY_WORKERS;

  const { workers, defaultWorkerSlug, scopeReady } = useMemo(() => {
    const empty = (ready: boolean) => ({
      workers: EMPTY_WORKERS,
      defaultWorkerSlug: null as string | null,
      scopeReady: ready,
    });
    if (isNewWorkspace) {
      if (!newWsProjectId) return empty(true);
      if (projectsQuery.isLoading || !newWsProjectPath || newWsWorkforceQuery.isLoading || workersQuery.isLoading) {
        return empty(false);
      }
      const config = newWsWorkforceQuery.data?.config;
      const assigned = config?.workers ?? {};
      const filtered = allWorkers.filter((worker) => Boolean(assigned[worker.slug]));
      const rawDefault = config ? getDefaultProjectWorkerSlug(config) : null;
      return {
        workers: filtered,
        defaultWorkerSlug: rawDefault && filtered.some((w) => w.slug === rawDefault) ? rawDefault : null,
        scopeReady: true,
      };
    }
    if (isDraft && draftWorkspaceId) {
      if (draftWsWorkforceQuery.isLoading) return empty(false);
      if (draftWsWorkforceQuery.data) {
        return {
          workers: draftWsWorkforceQuery.data.assigned.map((entry) => entry.worker),
          defaultWorkerSlug: null as string | null,
          scopeReady: true,
        };
      }
    }
    return empty(true);
  }, [
    allWorkers,
    draftWorkspaceId,
    draftWsWorkforceQuery.data,
    draftWsWorkforceQuery.isLoading,
    workersQuery.isLoading,
    isDraft,
    isNewWorkspace,
    newWsProjectId,
    newWsProjectPath,
    newWsWorkforceQuery.data,
    newWsWorkforceQuery.isLoading,
    projectsQuery.isLoading,
  ]);

  const needsProfiles = workers.some((worker) => worker.modelConfigMode === "profile");
  const profilesQuery = useAgentProfiles(needsProfiles, hostId);

  const parsedMeta = parseWorkerMeta(composer.agent.metadata);
  const currentSlug = parsedMeta?.workerSlug ?? "";
  const inlineInjectedInMeta = Boolean(parsedMeta?.inlineContextInjected);
  const metaFingerprint = parsedMeta?.contextFingerprint;
  const composerProvider = composer.agent.provider ?? "";
  const selectedWorker = workers.find((w) => w.slug === currentSlug) ?? null;

  // One ref-counted scope state per host New workspace dialog or workspace draft tab.
  const composerScopeKey = isNewWorkspace
    ? `${hostId}:new-workspace`
    : `${hostId}:draft:${draftWorkspaceId ?? "default"}`;

  useEffect(() => {
    const scope = getScopeState(composerScopeKey);
    scope.mountCount += 1;
    return () => {
      scope.mountCount = Math.max(0, scope.mountCount - 1);
      if (scope.mountCount === 0 && composerScopeStates.get(composerScopeKey) === scope) {
        scope.generation += 1;
        composerScopeStates.delete(composerScopeKey);
      }
    };
  }, [composerScopeKey]);

  const activeProjectPath = isNewWorkspace
    ? newWsProjectPath
    : (draftWsWorkforceQuery.data?.projectPath ?? null);
  const effectivePreviewProvider =
    composerProvider.trim() ||
    (selectedWorker?.modelConfigMode === "custom" ? selectedWorker.provider.trim() : "");

  const rolePreviewQuery = useQuery({
    queryKey: [
      ...FACTORY_ROLE_PREVIEW_ROOT,
      composerScopeKey,
      selectedWorker?.slug ?? "",
      activeProjectPath ?? "",
      draftWorkspaceId ?? "",
      effectivePreviewProvider,
      selectedWorker?.modelConfigMode ?? "",
      selectedWorker?.agentProfileId ?? "",
    ] as const,
    enabled: Boolean(selectedWorker && (activeProjectPath || draftWorkspaceId)),
    staleTime: 10_000,
    retry: false,
    queryFn: async () => {
      if (!selectedWorker) return null;
      try {
        return await previewRoleContext({
          workerSlug: selectedWorker.slug,
          ...(activeProjectPath ? { projectPath: activeProjectPath } : {}),
          ...(draftWorkspaceId ? { workspaceId: draftWorkspaceId } : {}),
          ...(effectivePreviewProvider ? { provider: effectivePreviewProvider } : {}),
          ...(selectedWorker.modelConfigMode === "profile" && selectedWorker.agentProfileId
            ? { profileId: selectedWorker.agentProfileId }
            : {}),
          modelConfigMode: selectedWorker.modelConfigMode,
        });
      } catch {
        return null;
      }
    },
  });
  const rolePreview = rolePreviewQuery.data ?? null;

  const applySelection = useCallback(
    async (worker: WorkerConfig | null): Promise<void> => {
      const initial = composerRef.current;
      const scope = getScopeState(composerScopeKey);
      const gen = ++scope.generation;
      const run = (step: () => Promise<void>) => runComposerStep(scope, gen, step);
      scope.pendingSlug = worker ? worker.slug : null;

      try {
        const prevMeta = parseWorkerMeta(initial.agent.metadata);
        const prevSlug = prevMeta?.workerSlug ?? "";
        let prompt = initial.prompt;

        if (
          scope.ownedPrefix &&
          (!worker || (scope.ownedWorkerSlug !== null && scope.ownedWorkerSlug !== worker.slug))
        ) {
          const stripped = stripOwnedPrefix(prompt, scope.ownedPrefix);
          if (stripped !== null) {
            initial.setPrompt(stripped);
            prompt = stripped;
          }
          clearOwnedPrefix(scope);
        }

        if (worker && !scope.baseline && !prevSlug) {
          scope.baseline = snapshotComposerAgent(initial);
          scope.baselineTouchedOptionKeys.clear();
        }

        const baseline = scope.baseline;
        const prevProvider = initial.agent.provider ?? "";
        const resolved = worker ? resolveWorkerSettings(worker, profilesQuery.data) : null;
        const effectiveProvider =
          (resolved ? resolved.provider || baseline?.provider || prevProvider : baseline?.provider) ?? "";
        const matchesBaseline = Boolean(baseline?.provider && baseline.provider === effectiveProvider);
        const providerChanged =
          Boolean(effectiveProvider) &&
          (effectiveProvider !== prevProvider ||
            (scope.lastRequestedProvider !== null && effectiveProvider !== scope.lastRequestedProvider));

        if (baseline?.provider && prevProvider === baseline.provider && providerChanged) {
          recordBaselineOptionDiffs(scope.baselineTouchedOptionKeys, initial.agent.options ?? {}, baseline.options);
        }

        const targetModel = resolved?.model || (matchesBaseline ? (baseline?.model ?? "") : "");
        const needsProviderReset =
          Boolean(effectiveProvider) &&
          (providerChanged || (!targetModel && (worker ? scope.hadModel : Boolean(baseline && !baseline.model))));

        if (needsProviderReset) {
          scope.lastRequestedProvider = effectiveProvider;
          if (!(await run(() => composerRef.current.setProvider(effectiveProvider)))) return;
        }

        const effectiveModel = targetModel || (needsProviderReset ? "" : (composerRef.current.agent.model ?? ""));
        const matchesBaselineModel = matchesBaseline && (!baseline?.model || effectiveModel === baseline.model);
        const fieldUpdates = [
          ["model", targetModel, Boolean(resolved?.model), (v: string) => composerRef.current.setModel(v)],
          ["mode", resolved?.modeId || (matchesBaseline ? (baseline?.mode ?? "") : ""), Boolean(resolved?.modeId), (v: string) => composerRef.current.setMode(v)],
          ["thinking", resolved?.thinkingOptionId || (matchesBaselineModel ? (baseline?.thinking ?? "") : ""), Boolean(resolved?.thinkingOptionId), (v: string) => composerRef.current.setThinking(v)],
        ] as const;

        if (resolved?.model) scope.hadModel = true;
        for (const [field, value, explicit, apply] of fieldUpdates) {
          if (value && (needsProviderReset || !worker || explicit || composerRef.current.agent[field] !== value)) {
            if (!(await run(() => apply(value)))) return;
          }
        }

        const cleanOptions = resolved?.options ?? {};
        const latest = composerRef.current;
        const optionsPatch = buildOptionsPatch(cleanOptions, baseline, matchesBaseline, needsProviderReset, scope, latest);
        const optionKeys = Object.keys(cleanOptions);

        if (Object.keys(optionsPatch).length > 0) {
          scope.optionKeys = optionKeys;
          if (matchesBaseline) {
            for (const key of Object.keys(optionsPatch)) scope.baselineTouchedOptionKeys.add(key);
          }
          if (!(await run(() => latest.setOptions(optionsPatch)))) return;
        }

        if (scope.generation !== gen) return;
        if (worker) {
          scope.optionKeys = optionKeys;
          scope.hadModel = Boolean(resolved?.model);
          const hasContext = prevSlug === worker.slug && hasInlineContextBlock(prompt);
          await composerRef.current.setMetadata(
            buildWorkerMetadataPayload(worker, hasContext, hasContext ? prevMeta?.contextFingerprint : undefined),
          );
        } else {
          resetBaselineState(scope);
          await composerRef.current.setMetadata({ [WORKER_METADATA_KEY]: null });
        }
      } finally {
        if (scope.generation === gen) scope.pendingSlug = undefined;
      }
    },
    [composerScopeKey, profilesQuery.data],
  );

  // Auto-select default Worker in New workspace and clear unassigned active Workers.
  useEffect(() => {
    if (!scopeReady) return;
    const scope = getScopeState(composerScopeKey);

    if (isNewWorkspace && newWsProjectId && scope.lastAutoAppliedProjectId !== newWsProjectId) {
      const target = defaultWorkerSlug ? workers.find((w) => w.slug === defaultWorkerSlug) : undefined;
      if (target) {
        if (!composerProvider || (target.modelConfigMode === "profile" && profilesQuery.isLoading)) return;
        scope.lastAutoAppliedProjectId = newWsProjectId;
        if (currentSlug !== target.slug) void applySelection(target).catch(() => {});
        return;
      }
      scope.lastAutoAppliedProjectId = newWsProjectId;
    }

    const effectiveSlug = scope.pendingSlug !== undefined ? (scope.pendingSlug ?? "") : currentSlug;
    if (effectiveSlug && !workers.some((w) => w.slug === effectiveSlug)) {
      void applySelection(null).catch(() => {});
    }
  }, [
    applySelection,
    composerProvider,
    composerScopeKey,
    currentSlug,
    defaultWorkerSlug,
    workers,
    isNewWorkspace,
    newWsProjectId,
    profilesQuery.isLoading,
    scopeReady,
  ]);

  // Synchronize an already-inserted owned prefix when provider, project, or role content changes.
  useEffect(() => {
    if (!selectedWorker || !rolePreview || rolePreview.workerSlug !== selectedWorker.slug) return;
    const scope = getScopeState(composerScopeKey);
    if (!scope.ownedPrefix) return;

    const nextPrefix = rolePreview.needsInlineContext ? buildOwnedPrefix(rolePreview.contextBlock) : "";
    const sig = roleSignature(selectedWorker.slug, rolePreview.needsInlineContext, rolePreview.contextFingerprint, nextPrefix);
    if (scope.lastReconciledSignature === sig) return;
    scope.lastReconciledSignature = sig;

    const current = composerRef.current;
    const userText = stripOwnedPrefix(current.prompt, scope.ownedPrefix);
    if (userText === null) {
      scope.ownedPrefix = null;
      scope.ownedWorkerSlug = null;
      return;
    }

    if (nextPrefix) {
      if (nextPrefix !== scope.ownedPrefix) {
        current.setPrompt(`${nextPrefix}${userText}`);
        scope.ownedPrefix = nextPrefix;
        scope.ownedWorkerSlug = selectedWorker.slug;
      }
      if (!inlineInjectedInMeta || metaFingerprint !== rolePreview.contextFingerprint) {
        void current
          .setMetadata(buildWorkerMetadataPayload(selectedWorker, true, rolePreview.contextFingerprint))
          .catch(() => {});
      }
    } else {
      current.setPrompt(userText);
      scope.ownedPrefix = null;
      scope.ownedWorkerSlug = null;
      void current
        .setMetadata(buildWorkerMetadataPayload(selectedWorker, hasInlineContextBlock(userText)))
        .catch(() => {});
    }
  }, [composerScopeKey, inlineInjectedInMeta, metaFingerprint, rolePreview, selectedWorker]);

  // Keep inlineContextInjected accurate and drop ownership if the user manually edits the block.
  useEffect(() => {
    if (!selectedWorker) return;
    const scope = getScopeState(composerScopeKey);
    const tracksInline = inlineInjectedInMeta || Boolean(metaFingerprint);
    if (!scope.ownedPrefix && !tracksInline) return;

    if (scope.ownedPrefix && stripOwnedPrefix(composer.prompt, scope.ownedPrefix) === null) {
      clearOwnedPrefix(scope);
    }
    if (tracksInline && !hasInlineContextBlock(composer.prompt)) {
      void composerRef.current
        .setMetadata(buildWorkerMetadataPayload(selectedWorker, false))
        .catch(() => {});
    }
  }, [composer.prompt, composerScopeKey, inlineInjectedInMeta, metaFingerprint, selectedWorker]);

  const options = useMemo(
    () => [
      { value: EMPTY_SELECT_VALUE, label: t("common.noneStandardSession") },
      ...workers.map((worker) => {
        const modelSummary = resolveWorkerModelSummary(worker, profilesQuery.data, t);
        const descParts = [`@${worker.slug}`];
        if (defaultWorkerSlug === worker.slug) descParts.push(t("common.default"));
        if (worker.teams.length > 0) descParts.push(worker.teams.join(", "));
        if (modelSummary.label) descParts.push(modelSummary.label);
        return { value: worker.slug, label: worker.name, description: descParts.join(" · ") };
      }),
    ],
    [defaultWorkerSlug, workers, profilesQuery.data, t],
  );

  if (!scopeReady || workers.length === 0) return null;

  async function handleSelect({ value }: { value: string }) {
    if (isNewWorkspace && newWsProjectId) {
      getScopeState(composerScopeKey).lastAutoAppliedProjectId = newWsProjectId;
    }
    if (value === EMPTY_SELECT_VALUE) {
      await applySelection(null);
      return;
    }
    const worker = workers.find((entry) => entry.slug === value);
    if (worker) await applySelection(worker);
  }

  async function handleInsertRole() {
    if (!selectedWorker || !rolePreview?.needsInlineContext) return;
    const nextPrefix = buildOwnedPrefix(rolePreview.contextBlock);
    if (!nextPrefix) return;

    const current = composerRef.current;
    const scope = getScopeState(composerScopeKey);
    const userText = stripOwnedPrefix(current.prompt, scope.ownedPrefix) ?? current.prompt;
    current.setPrompt(userText.length > 0 ? `${nextPrefix}${userText}` : nextPrefix);
    scope.ownedPrefix = nextPrefix;
    scope.ownedWorkerSlug = selectedWorker.slug;
    scope.lastReconciledSignature = roleSignature(
      selectedWorker.slug,
      true,
      rolePreview.contextFingerprint,
      nextPrefix,
    );
    await current.setMetadata(
      buildWorkerMetadataPayload(selectedWorker, true, rolePreview.contextFingerprint),
    );
  }

  const canShowInsertRole = Boolean(
    selectedWorker &&
      rolePreview?.workerSlug === selectedWorker.slug &&
      rolePreview.needsInlineContext &&
      rolePreview.contextBlock.trim().length > 0,
  );
  const isRoleContextPresent = inlineInjectedInMeta && hasInlineContextBlock(composer.prompt);

  return (
    <>
      <Select
        title={t("common.worker")}
        icon="Factory"
        value={selectedWorker ? selectedWorker.slug : EMPTY_SELECT_VALUE}
        options={options}
        onValueChange={handleSelect}
      />
      {canShowInsertRole ? (
        <Action
          title={isRoleContextPresent ? t("composer.roleInserted") : t("composer.insertRole")}
          icon={isRoleContextPresent ? "Check" : "FileText"}
          disabled={isRoleContextPresent}
          onPress={handleInsertRole}
        />
      ) : null}
    </>
  );
}

export function createComposerWorkerPicker(client: PluginClientContext) {
  return function ComposerWorkerPicker({ host, layout }: PluginComposerItemProps) {
    const composer = useComposer();
    if (composer.context !== "draft" && (composer.context !== "new-workspace" || layout.compact)) {
      return null;
    }
    return <DraftComposerWorkerPicker client={client} hostId={host.id} composer={composer} />;
  };
}
