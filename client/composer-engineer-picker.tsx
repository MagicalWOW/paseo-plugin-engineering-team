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
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  type EngineerConfig,
  getDefaultProjectEngineerSlug,
} from "../shared/types";
import {
  type AgentProfileOption,
  EMPTY_SELECT_VALUE,
  resolveEngineerModelSummary,
  TEAM_ROLE_PREVIEW_ROOT,
  useAgentProfiles,
  useEngineersList,
  useProjectsList,
  useProjectTeam,
  useWorkspaceTeam,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import { useTrackedNewWorkspaceProject } from "./project-context-store";

const INLINE_CONTEXT_START_MARKER = "[Engineering Team Context]";
const INLINE_CONTEXT_END_MARKER = "[/Engineering Team Context]";
const EMPTY_ENGINEERS: readonly EngineerConfig[] = [];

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
  ownedEngineerSlug: string | null;
  lastReconciledSignature: string | null;
}

const composerScopeStates = new Map<string, ComposerScopeState>();

function getComposerScopeState(scopeKey: string): ComposerScopeState {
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
      ownedEngineerSlug: null,
      lastReconciledSignature: null,
    };
    composerScopeStates.set(scopeKey, state);
  }
  return state;
}

function buildEngineerMetadataPayload(
  engineer: EngineerConfig,
  inlineContextInjected: boolean,
  contextFingerprint?: string,
) {
  return {
    [ENGINEER_METADATA_KEY]: {
      engineerSlug: engineer.slug,
      engineerName: engineer.name,
      guilds: engineer.guilds,
      inlineContextInjected,
      ...(contextFingerprint ? { contextFingerprint } : {}),
    },
  };
}

function snapshotComposerAgent(composer: PluginComposer): ComposerAgentSnapshot {
  return {
    provider: composer.agent.provider ?? null,
    model: composer.agent.model ?? null,
    mode: composer.agent.mode ?? null,
    thinking: composer.agent.thinking ?? null,
    options: { ...(composer.agent.options ?? {}) },
  };
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, idx) => sameJsonValue(item, b[idx]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj);
  return (
    aKeys.length === Object.keys(bObj).length &&
    aKeys.every((key) => Object.hasOwn(bObj, key) && sameJsonValue(aObj[key], bObj[key]))
  );
}

function recordBaselineOptionDiffs(
  touchedKeys: Set<string>,
  currentOptions: Readonly<Record<string, ComposerOptionValue>>,
  baselineOptions: Readonly<Record<string, ComposerOptionValue>>,
): void {
  for (const key of Object.keys(currentOptions)) {
    if (!Object.hasOwn(baselineOptions, key) || !sameJsonValue(currentOptions[key], baselineOptions[key])) {
      touchedKeys.add(key);
    }
  }
  for (const key of Object.keys(baselineOptions)) {
    if (!Object.hasOwn(currentOptions, key)) touchedKeys.add(key);
  }
}

function resolveEngineerSettings(
  engineer: EngineerConfig,
  profiles: readonly AgentProfileOption[] | undefined,
) {
  const profile =
    engineer.modelConfigMode === "profile" && engineer.agentProfileId
      ? profiles?.find((entry) => entry.id === engineer.agentProfileId)
      : undefined;
  const rawOptions = profile
    ? { ...(profile.featureValues ?? {}), ...(profile.options ?? {}) }
    : engineer.providerOptions;
  const options: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(rawOptions ?? {})) {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      options[key] = value;
    }
  }
  return {
    provider: (profile ? profile.provider : engineer.provider).trim(),
    model: (profile ? (profile.model ?? "") : engineer.model).trim(),
    modeId: (profile ? (profile.modeId ?? "") : engineer.modeId).trim(),
    thinkingOptionId: (profile ? (profile.thinkingOptionId ?? "") : engineer.thinkingOptionId).trim(),
    options,
  };
}

function buildOptionsPatch(
  cleanOptions: Readonly<Record<string, ComposerOptionValue>>,
  baseline: ComposerAgentSnapshot | null,
  matchesBaseline: boolean,
  providerReset: boolean,
  scopeState: ComposerScopeState,
  latestComposer: PluginComposer,
): Record<string, ComposerOptionValue> {
  const patch: Record<string, ComposerOptionValue> = {};
  const restoreVal = (key: string) =>
    matchesBaseline && baseline && Object.hasOwn(baseline.options, key)
      ? baseline.options[key]
      : null;

  if (!providerReset) {
    for (const prevKey of scopeState.optionKeys) {
      if (!(prevKey in cleanOptions)) patch[prevKey] = restoreVal(prevKey);
    }
  }
  if (matchesBaseline && baseline) {
    const syncKeys = new Set(scopeState.baselineTouchedOptionKeys);
    if (latestComposer.agent.provider === baseline.provider) {
      recordBaselineOptionDiffs(syncKeys, latestComposer.agent.options ?? {}, baseline.options);
    } else if (providerReset) {
      for (const key of Object.keys(baseline.options)) syncKeys.add(key);
    }
    for (const key of syncKeys) {
      if (!(key in cleanOptions) && !(key in patch)) patch[key] = restoreVal(key);
    }
  }
  return Object.assign(patch, cleanOptions);
}

function clearOwnedPrefix(scopeState: ComposerScopeState): void {
  scopeState.ownedPrefix = null;
  scopeState.ownedEngineerSlug = null;
  scopeState.lastReconciledSignature = null;
}

function buildOwnedPrefix(contextBlock: string): string {
  const trimmed = contextBlock.trim();
  return trimmed ? `${trimmed}\n\n` : "";
}

function stripOwnedPrefix(prompt: string, ownedPrefix: string | null): string | null {
  if (!ownedPrefix) return null;
  if (prompt.startsWith(ownedPrefix)) return prompt.slice(ownedPrefix.length);
  const trimmedPrefix = ownedPrefix.trimEnd();
  return trimmedPrefix.length > 0 && prompt === trimmedPrefix ? "" : null;
}

function hasInlineContextBlock(prompt: string): boolean {
  const start = prompt.indexOf(INLINE_CONTEXT_START_MARKER);
  return (
    start !== -1 &&
    prompt.indexOf(INLINE_CONTEXT_END_MARKER, start + INLINE_CONTEXT_START_MARKER.length) !== -1
  );
}

async function runComposerStep(
  scopeState: ComposerScopeState,
  gen: number,
  step: () => Promise<void>,
): Promise<boolean> {
  try {
    await step();
  } catch {
    // Ignore unsupported provider, model, mode, thinking, or option mutations.
  }
  return scopeState.generation === gen;
}

interface DraftComposerEngineerPickerProps {
  client: PluginClientContext;
  hostId: string;
  composer: PluginComposer;
}

function DraftComposerEngineerPicker({
  client,
  hostId,
  composer,
}: DraftComposerEngineerPickerProps) {
  const { t } = useTeamTranslation();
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
        if (!fallbackId && tabs.some((tab) => tab.panelId === "paseo/draft")) {
          fallbackId = ref.id;
        }
      } catch {
        // Ignore workspaces without a local layout handle.
      }
    }
    return fallbackId;
  }, [client, hostId, isDraft, workspaceRefs]);

  const newWorkspaceProjectId =
    isNewWorkspace && trackedNewWs.hostId === hostId ? trackedNewWs.projectId : null;
  const newWorkspaceProjectPath = useMemo(
    () =>
      isNewWorkspace && newWorkspaceProjectId
        ? ((projectsQuery.data ?? []).find((p) => p.id === newWorkspaceProjectId)?.path ?? null)
        : null,
    [isNewWorkspace, newWorkspaceProjectId, projectsQuery.data],
  );

  const engineersQuery = useEngineersList(isNewWorkspace);
  const profilesQuery = useAgentProfiles(true, hostId);
  const newWorkspaceTeamQuery = useProjectTeam(
    newWorkspaceProjectPath,
    isNewWorkspace && Boolean(newWorkspaceProjectPath),
  );
  const draftWorkspaceTeamQuery = useWorkspaceTeam(
    draftWorkspaceId,
    isDraft && Boolean(draftWorkspaceId),
  );

  const allEngineers = engineersQuery.data?.engineers ?? EMPTY_ENGINEERS;

  const { engineers, defaultEngineerSlug, scopeReady } = useMemo(() => {
    const empty = (ready: boolean) => ({
      engineers: EMPTY_ENGINEERS,
      defaultEngineerSlug: null as string | null,
      scopeReady: ready,
    });
    if (isNewWorkspace) {
      if (!newWorkspaceProjectId) return empty(true);
      if (
        projectsQuery.isLoading ||
        !newWorkspaceProjectPath ||
        newWorkspaceTeamQuery.isLoading ||
        engineersQuery.isLoading
      ) {
        return empty(false);
      }
      const config = newWorkspaceTeamQuery.data?.config;
      const assigned = config?.engineers ?? {};
      const filtered = allEngineers.filter((eng) => Boolean(assigned[eng.slug]));
      const rawDefault = config ? getDefaultProjectEngineerSlug(config) : null;
      return {
        engineers: filtered,
        defaultEngineerSlug:
          rawDefault && filtered.some((eng) => eng.slug === rawDefault) ? rawDefault : null,
        scopeReady: true,
      };
    }
    if (isDraft && draftWorkspaceId) {
      if (draftWorkspaceTeamQuery.isLoading) return empty(false);
      if (draftWorkspaceTeamQuery.data) {
        return {
          engineers: draftWorkspaceTeamQuery.data.assigned.map((entry) => entry.engineer),
          defaultEngineerSlug: null as string | null,
          scopeReady: true,
        };
      }
    }
    return empty(true);
  }, [
    allEngineers,
    draftWorkspaceId,
    draftWorkspaceTeamQuery.data,
    draftWorkspaceTeamQuery.isLoading,
    engineersQuery.isLoading,
    isDraft,
    isNewWorkspace,
    newWorkspaceProjectId,
    newWorkspaceProjectPath,
    newWorkspaceTeamQuery.data,
    newWorkspaceTeamQuery.isLoading,
    projectsQuery.isLoading,
  ]);

  const parsedMeta = useMemo(() => {
    const parsed = EngineerAgentMetadataSchema.safeParse(
      composer.agent.metadata?.[ENGINEER_METADATA_KEY],
    );
    return parsed.success ? parsed.data : null;
  }, [composer.agent.metadata]);

  const currentSlug = parsedMeta?.engineerSlug ?? "";
  const inlineInjectedInMeta = Boolean(parsedMeta?.inlineContextInjected);
  const composerProvider = composer.agent.provider ?? "";

  const selectedEngineer = useMemo(
    () => engineers.find((entry) => entry.slug === currentSlug) ?? null,
    [currentSlug, engineers],
  );

  // One ref-counted scope state per host New workspace dialog or workspace draft tab.
  // Dual-mounted inline + overflow sheet instances share it; closing the last instance resets it.
  const composerScopeKey = isNewWorkspace
    ? `${hostId}:new-workspace`
    : `${hostId}:draft:${draftWorkspaceId ?? "default"}`;

  useEffect(() => {
    const scopeState = getComposerScopeState(composerScopeKey);
    scopeState.mountCount += 1;
    return () => {
      scopeState.mountCount = Math.max(0, scopeState.mountCount - 1);
      if (scopeState.mountCount === 0 && composerScopeStates.get(composerScopeKey) === scopeState) {
        scopeState.generation += 1;
        composerScopeStates.delete(composerScopeKey);
      }
    };
  }, [composerScopeKey]);

  const activeProjectPath = isNewWorkspace
    ? newWorkspaceProjectPath
    : (draftWorkspaceTeamQuery.data?.projectPath ?? null);

  const effectivePreviewProvider =
    composerProvider.trim() ||
    (selectedEngineer?.modelConfigMode === "custom" ? selectedEngineer.provider.trim() : "");

  const rolePreviewQuery = useQuery({
    queryKey: [
      ...TEAM_ROLE_PREVIEW_ROOT,
      composerScopeKey,
      selectedEngineer?.slug ?? "",
      activeProjectPath ?? "",
      draftWorkspaceId ?? "",
      effectivePreviewProvider,
      selectedEngineer?.modelConfigMode ?? "",
      selectedEngineer?.agentProfileId ?? "",
    ] as const,
    enabled: Boolean(selectedEngineer && (activeProjectPath || draftWorkspaceId)),
    staleTime: 10_000,
    retry: false,
    queryFn: async () => {
      if (!selectedEngineer) return null;
      try {
        return await previewRoleContext({
          engineerSlug: selectedEngineer.slug,
          ...(activeProjectPath ? { projectPath: activeProjectPath } : {}),
          ...(draftWorkspaceId ? { workspaceId: draftWorkspaceId } : {}),
          ...(effectivePreviewProvider ? { provider: effectivePreviewProvider } : {}),
          ...(selectedEngineer.modelConfigMode === "profile" && selectedEngineer.agentProfileId
            ? { profileId: selectedEngineer.agentProfileId }
            : {}),
          modelConfigMode: selectedEngineer.modelConfigMode,
        });
      } catch {
        return null;
      }
    },
  });

  const rolePreview = rolePreviewQuery.data ?? null;

  const applySelection = useCallback(
    async (engineer: EngineerConfig | null): Promise<void> => {
      const initialComposer = composerRef.current;
      const scopeState = getComposerScopeState(composerScopeKey);
      const gen = ++scopeState.generation;
      scopeState.pendingSlug = engineer ? engineer.slug : null;

      try {
        const prevMeta = EngineerAgentMetadataSchema.safeParse(
          initialComposer.agent.metadata?.[ENGINEER_METADATA_KEY],
        );
        const prevSlug = prevMeta.success ? prevMeta.data.engineerSlug : "";
        let promptAfterSwitch = initialComposer.prompt;

        if (
          scopeState.ownedPrefix &&
          (!engineer ||
            (scopeState.ownedEngineerSlug !== null &&
              scopeState.ownedEngineerSlug !== engineer.slug))
        ) {
          const remaining = stripOwnedPrefix(promptAfterSwitch, scopeState.ownedPrefix);
          if (remaining !== null) {
            initialComposer.setPrompt(remaining);
            promptAfterSwitch = remaining;
          }
          clearOwnedPrefix(scopeState);
        }

        if (engineer && !scopeState.baseline && !prevSlug) {
          scopeState.baseline = snapshotComposerAgent(initialComposer);
          scopeState.baselineTouchedOptionKeys.clear();
        }

        const baseline = scopeState.baseline;
        const previousProvider = initialComposer.agent.provider ?? "";
        const resolved = engineer ? resolveEngineerSettings(engineer, profilesQuery.data) : null;
        const effectiveProvider =
          (resolved ? resolved.provider || baseline?.provider || previousProvider : baseline?.provider) ?? "";
        const matchesBaseline = Boolean(baseline?.provider && baseline.provider === effectiveProvider);
        const providerChanged =
          Boolean(effectiveProvider) &&
          (effectiveProvider !== previousProvider ||
            (scopeState.lastRequestedProvider !== null &&
              effectiveProvider !== scopeState.lastRequestedProvider));

        if (baseline?.provider && previousProvider === baseline.provider && providerChanged) {
          recordBaselineOptionDiffs(
            scopeState.baselineTouchedOptionKeys,
            initialComposer.agent.options ?? {},
            baseline.options,
          );
        }

        const targetModel = resolved?.model || (matchesBaseline ? (baseline?.model ?? "") : "");
        const needsProviderReset =
          Boolean(effectiveProvider) &&
          (providerChanged ||
            (!targetModel && (engineer ? scopeState.hadModel : Boolean(baseline && !baseline.model))));

        if (needsProviderReset) {
          scopeState.lastRequestedProvider = effectiveProvider;
          if (!(await runComposerStep(scopeState, gen, () => composerRef.current.setProvider(effectiveProvider)))) {
            return;
          }
        }

        const effectiveModel =
          targetModel || (needsProviderReset ? "" : (composerRef.current.agent.model ?? ""));
        const matchesBaselineModel =
          matchesBaseline && (!baseline?.model || effectiveModel === baseline.model);
        const targetMode = resolved?.modeId || (matchesBaseline ? (baseline?.mode ?? "") : "");
        const targetThinking =
          resolved?.thinkingOptionId || (matchesBaselineModel ? (baseline?.thinking ?? "") : "");

        if (resolved?.model) scopeState.hadModel = true;
        for (const [field, value, explicit, apply] of [
          ["model", targetModel, Boolean(resolved?.model), (v: string) => composerRef.current.setModel(v)],
          ["mode", targetMode, Boolean(resolved?.modeId), (v: string) => composerRef.current.setMode(v)],
          ["thinking", targetThinking, Boolean(resolved?.thinkingOptionId), (v: string) => composerRef.current.setThinking(v)],
        ] as const) {
          if (value && (needsProviderReset || !engineer || explicit || composerRef.current.agent[field] !== value)) {
            if (!(await runComposerStep(scopeState, gen, () => apply(value)))) return;
          }
        }

        const cleanOptions = resolved?.options ?? {};
        const latestComposer = composerRef.current;
        const optionsPatch = buildOptionsPatch(
          cleanOptions,
          baseline,
          matchesBaseline,
          needsProviderReset,
          scopeState,
          latestComposer,
        );
        const optionKeys = Object.keys(cleanOptions);

        if (Object.keys(optionsPatch).length > 0) {
          scopeState.optionKeys = optionKeys;
          if (matchesBaseline) {
            for (const key of Object.keys(optionsPatch)) {
              scopeState.baselineTouchedOptionKeys.add(key);
            }
          }
          if (!(await runComposerStep(scopeState, gen, () => latestComposer.setOptions(optionsPatch)))) {
            return;
          }
        }

        if (scopeState.generation !== gen) return;

        if (engineer) {
          scopeState.optionKeys = optionKeys;
          scopeState.hadModel = Boolean(resolved?.model);
          const hasContext = prevSlug === engineer.slug && hasInlineContextBlock(promptAfterSwitch);
          await composerRef.current.setMetadata(
            buildEngineerMetadataPayload(
              engineer,
              hasContext,
              hasContext && prevMeta.success ? prevMeta.data.contextFingerprint : undefined,
            ),
          );
        } else {
          scopeState.baseline = null;
          scopeState.lastRequestedProvider = null;
          scopeState.baselineTouchedOptionKeys.clear();
          scopeState.optionKeys = [];
          scopeState.hadModel = false;
          await composerRef.current.setMetadata({ [ENGINEER_METADATA_KEY]: null });
        }
      } finally {
        if (scopeState.generation === gen) scopeState.pendingSlug = undefined;
      }
    },
    [composerScopeKey, profilesQuery.data],
  );

  // Auto-select the project's default Engineer in New workspace,
  // and restore defaults if the user switches to a project where the active Engineer isn't assigned.
  useEffect(() => {
    if (!scopeReady) return;
    const scopeState = getComposerScopeState(composerScopeKey);

    if (
      isNewWorkspace &&
      newWorkspaceProjectId &&
      scopeState.lastAutoAppliedProjectId !== newWorkspaceProjectId
    ) {
      const target = defaultEngineerSlug
        ? engineers.find((eng) => eng.slug === defaultEngineerSlug)
        : undefined;
      if (target) {
        if (!composerProvider || (target.modelConfigMode === "profile" && profilesQuery.isLoading)) {
          return;
        }
        scopeState.lastAutoAppliedProjectId = newWorkspaceProjectId;
        if (currentSlug !== target.slug) {
          void applySelection(target).catch(() => {});
        }
        return;
      }
      scopeState.lastAutoAppliedProjectId = newWorkspaceProjectId;
    }

    const effectiveSlug =
      scopeState.pendingSlug !== undefined ? (scopeState.pendingSlug ?? "") : currentSlug;
    if (effectiveSlug && !engineers.some((eng) => eng.slug === effectiveSlug)) {
      void applySelection(null).catch(() => {});
    }
  }, [
    applySelection,
    composerProvider,
    composerScopeKey,
    currentSlug,
    defaultEngineerSlug,
    engineers,
    isNewWorkspace,
    newWorkspaceProjectId,
    profilesQuery.isLoading,
    scopeReady,
  ]);

  // Synchronize an already-inserted owned prefix when provider, project, or role content changes.
  useEffect(() => {
    if (!selectedEngineer || !rolePreview || rolePreview.engineerSlug !== selectedEngineer.slug) {
      return;
    }
    const scopeState = getComposerScopeState(composerScopeKey);
    if (!scopeState.ownedPrefix) return;

    const nextPrefix = rolePreview.needsInlineContext
      ? buildOwnedPrefix(rolePreview.contextBlock)
      : "";
    const signature = `${selectedEngineer.slug}:${rolePreview.needsInlineContext}:${rolePreview.contextFingerprint}:${nextPrefix}`;
    if (scopeState.lastReconciledSignature === signature) return;
    scopeState.lastReconciledSignature = signature;

    const currentComposer = composerRef.current;
    const userText = stripOwnedPrefix(currentComposer.prompt, scopeState.ownedPrefix);
    if (userText === null) {
      scopeState.ownedPrefix = null;
      scopeState.ownedEngineerSlug = null;
      return;
    }

    if (nextPrefix) {
      if (nextPrefix !== scopeState.ownedPrefix) {
        currentComposer.setPrompt(`${nextPrefix}${userText}`);
        scopeState.ownedPrefix = nextPrefix;
        scopeState.ownedEngineerSlug = selectedEngineer.slug;
      }
      if (!inlineInjectedInMeta || parsedMeta?.contextFingerprint !== rolePreview.contextFingerprint) {
        void currentComposer
          .setMetadata(
            buildEngineerMetadataPayload(selectedEngineer, true, rolePreview.contextFingerprint),
          )
          .catch(() => {});
      }
    } else {
      currentComposer.setPrompt(userText);
      scopeState.ownedPrefix = null;
      scopeState.ownedEngineerSlug = null;
      void currentComposer
        .setMetadata(buildEngineerMetadataPayload(selectedEngineer, hasInlineContextBlock(userText)))
        .catch(() => {});
    }
  }, [
    composerScopeKey,
    inlineInjectedInMeta,
    parsedMeta?.contextFingerprint,
    rolePreview,
    selectedEngineer,
  ]);

  // Keep inlineContextInjected accurate based on marker presence and drop ownership on manual edit.
  useEffect(() => {
    if (!selectedEngineer) return;
    const scopeState = getComposerScopeState(composerScopeKey);
    const tracksInline = inlineInjectedInMeta || Boolean(parsedMeta?.contextFingerprint);
    if (!scopeState.ownedPrefix && !tracksInline) return;

    if (
      scopeState.ownedPrefix &&
      stripOwnedPrefix(composer.prompt, scopeState.ownedPrefix) === null
    ) {
      clearOwnedPrefix(scopeState);
    }
    if (tracksInline && !hasInlineContextBlock(composer.prompt)) {
      void composerRef.current
        .setMetadata(buildEngineerMetadataPayload(selectedEngineer, false))
        .catch(() => {});
    }
  }, [
    composer.prompt,
    composerScopeKey,
    inlineInjectedInMeta,
    parsedMeta?.contextFingerprint,
    selectedEngineer,
  ]);

  const options = useMemo(
    () => [
      { value: EMPTY_SELECT_VALUE, label: t("common.noneStandardSession") },
      ...engineers.map((engineer) => {
        const modelSummary = resolveEngineerModelSummary(engineer, profilesQuery.data, t);
        const descParts = [`@${engineer.slug}`];
        if (defaultEngineerSlug === engineer.slug) descParts.push(t("common.default"));
        if (engineer.guilds.length > 0) descParts.push(engineer.guilds.join(", "));
        if (modelSummary.label) descParts.push(modelSummary.label);
        return { value: engineer.slug, label: engineer.name, description: descParts.join(" · ") };
      }),
    ],
    [defaultEngineerSlug, engineers, profilesQuery.data, t],
  );

  if (!scopeReady || engineers.length === 0) return null;

  async function handleSelect({ value }: { value: string }) {
    if (isNewWorkspace && newWorkspaceProjectId) {
      getComposerScopeState(composerScopeKey).lastAutoAppliedProjectId = newWorkspaceProjectId;
    }
    if (value === EMPTY_SELECT_VALUE) {
      await applySelection(null);
      return;
    }
    const engineer = engineers.find((entry) => entry.slug === value);
    if (engineer) await applySelection(engineer);
  }

  async function handleInsertRole() {
    if (!selectedEngineer || !rolePreview?.needsInlineContext) return;
    const nextPrefix = buildOwnedPrefix(rolePreview.contextBlock);
    if (!nextPrefix) return;

    const currentComposer = composerRef.current;
    const scopeState = getComposerScopeState(composerScopeKey);
    const userText = stripOwnedPrefix(currentComposer.prompt, scopeState.ownedPrefix) ?? currentComposer.prompt;

    currentComposer.setPrompt(userText.length > 0 ? `${nextPrefix}${userText}` : nextPrefix);
    scopeState.ownedPrefix = nextPrefix;
    scopeState.ownedEngineerSlug = selectedEngineer.slug;
    scopeState.lastReconciledSignature = `${selectedEngineer.slug}:true:${rolePreview.contextFingerprint}:${nextPrefix}`;

    await currentComposer.setMetadata(
      buildEngineerMetadataPayload(selectedEngineer, true, rolePreview.contextFingerprint),
    );
  }

  const canShowInsertRole = Boolean(
    selectedEngineer &&
      rolePreview?.engineerSlug === selectedEngineer.slug &&
      rolePreview.needsInlineContext &&
      rolePreview.contextBlock.trim().length > 0,
  );
  const isRoleContextPresent = inlineInjectedInMeta && hasInlineContextBlock(composer.prompt);

  return (
    <>
      <Select
        title={t("common.engineer")}
        icon="Users"
        value={selectedEngineer ? selectedEngineer.slug : EMPTY_SELECT_VALUE}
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

export function createComposerEngineerPicker(client: PluginClientContext) {
  return function ComposerEngineerPicker({ host, layout }: PluginComposerItemProps) {
    const composer = useComposer();
    if (composer.context !== "draft" && (composer.context !== "new-workspace" || layout.compact)) {
      return null;
    }
    return <DraftComposerEngineerPicker client={client} hostId={host.id} composer={composer} />;
  };
}
