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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { previewRoleContextRpc } from "../shared/rpc";
import {
  ENGINEER_METADATA_KEY,
  EngineerAgentMetadataSchema,
  type EngineerConfig,
  getDefaultProjectEngineerSlug,
} from "../shared/types";
import {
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
const MAX_SCOPE_STATE_ENTRIES = 64;
const EMPTY_ENGINEERS: readonly EngineerConfig[] = [];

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

function buildReconcileSignature(
  slug: string,
  needsInlineContext: boolean,
  contextFingerprint: string,
  prefix: string,
): string {
  return `${slug}:${needsInlineContext}:${contextFingerprint}:${prefix}`;
}

// Track the last (sessionToken, hostId, projectId) for which the New workspace default
// was applied, shared across inline + overflow sheet instances so dual-mounted items
// never double-apply while re-opening New workspace gets a fresh sessionToken.
let lastAutoAppliedProjectKey: string | null = null;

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
  hasActiveOverrides: boolean;
  baseline: ComposerAgentSnapshot | null;
  lastRequestedProvider: string | null;
  pendingTarget: { kind: "apply"; slug: string } | { kind: "restore" } | null;
  touchedBaselineOptionKeys: Set<string>;
  optionKeys: string[];
  hadModel: boolean;
  hadMode: boolean;
  hadThinking: boolean;
  ownedPrefix: string | null;
  ownedEngineerSlug: string | null;
  lastReconciledSignature: string | null;
}

interface NewWorkspaceComposerSession {
  token: number;
  mountCount: number;
}

const newWorkspaceComposerSessions = new Map<string, NewWorkspaceComposerSession>();
let nextNewWorkspaceComposerSessionToken = 0;

const composerScopeStates = new Map<string, ComposerScopeState>();

function getComposerScopeState(scopeKey: string): ComposerScopeState {
  let state = composerScopeStates.get(scopeKey);
  if (!state) {
    state = {
      generation: 0,
      mountCount: 0,
      hasActiveOverrides: false,
      baseline: null,
      lastRequestedProvider: null,
      pendingTarget: null,
      touchedBaselineOptionKeys: new Set(),
      optionKeys: [],
      hadModel: false,
      hadMode: false,
      hadThinking: false,
      ownedPrefix: null,
      ownedEngineerSlug: null,
      lastReconciledSignature: null,
    };
    composerScopeStates.set(scopeKey, state);
  }
  return state;
}

function pruneStaleComposerScopeStates(hostId: string, activeSessionToken: number): void {
  const prefix = `${hostId}:new-workspace:`;
  for (const key of Array.from(composerScopeStates.keys())) {
    if (!key.startsWith(prefix)) continue;
    const token = Number(key.slice(prefix.length));
    if (Number.isFinite(token) && token < activeSessionToken) {
      composerScopeStates.delete(key);
    }
  }
  while (composerScopeStates.size > MAX_SCOPE_STATE_ENTRIES) {
    const oldestKey = composerScopeStates.keys().next().value;
    if (oldestKey === undefined) break;
    composerScopeStates.delete(oldestKey);
  }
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

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => jsonValuesEqual(item, b[idx]));
  }
  if (
    typeof a === "object" &&
    typeof b === "object" &&
    !Array.isArray(a) &&
    !Array.isArray(b)
  ) {
    const aObj = a as Record<string, unknown>;
    const bObj = b as Record<string, unknown>;
    const aKeys = Object.keys(aObj);
    if (aKeys.length !== Object.keys(bObj).length) return false;
    return aKeys.every(
      (key) => Object.hasOwn(bObj, key) && jsonValuesEqual(aObj[key], bObj[key]),
    );
  }
  return false;
}

function recordBaselineOptionDiffs(
  touchedKeys: Set<string>,
  currentOptions: Readonly<Record<string, ComposerOptionValue>>,
  baselineOptions: Readonly<Record<string, ComposerOptionValue>>,
): void {
  for (const [key, currentVal] of Object.entries(currentOptions)) {
    if (!Object.hasOwn(baselineOptions, key) || !jsonValuesEqual(currentVal, baselineOptions[key])) {
      touchedKeys.add(key);
    }
  }
  for (const key of Object.keys(baselineOptions)) {
    if (!Object.hasOwn(currentOptions, key)) {
      touchedKeys.add(key);
    }
  }
}

/**
 * Track the lifetime of a mounted New workspace composer per host.
 * Dual-mounted inline + overflow sheet instances share the same session token,
 * project switches keep the same token so pre-Engineer baseline state survives,
 * and closing New workspace deletes the scope state so re-opening starts fresh.
 */
function useNewWorkspaceComposerSession(hostId: string, isNewWorkspace: boolean): number {
  const [sessionToken, setSessionToken] = useState<number>(() => {
    if (!isNewWorkspace) return 0;
    const existing = newWorkspaceComposerSessions.get(hostId);
    return existing && existing.mountCount > 0 ? existing.token : 0;
  });

  useEffect(() => {
    if (!isNewWorkspace) {
      setSessionToken(0);
      return;
    }

    let session = newWorkspaceComposerSessions.get(hostId);
    if (!session || session.mountCount === 0) {
      nextNewWorkspaceComposerSessionToken += 1;
      session = { token: nextNewWorkspaceComposerSessionToken, mountCount: 0 };
      newWorkspaceComposerSessions.set(hostId, session);
    }
    session.mountCount += 1;
    const activeToken = session.token;
    setSessionToken(activeToken);
    pruneStaleComposerScopeStates(hostId, activeToken);

    return () => {
      const current = newWorkspaceComposerSessions.get(hostId);
      if (!current || current.token !== activeToken) return;
      current.mountCount = Math.max(0, current.mountCount - 1);
      if (current.mountCount === 0) {
        newWorkspaceComposerSessions.delete(hostId);
        composerScopeStates.delete(`${hostId}:new-workspace:${activeToken}`);
      }
    };
  }, [hostId, isNewWorkspace]);

  return sessionToken;
}

function buildOwnedPrefix(contextBlock: string): string {
  const trimmed = contextBlock.trim();
  return trimmed ? `${trimmed}\n\n` : "";
}

/**
 * Match an exact owned prefix at the start of `prompt`.
 * Returns the remaining user text verbatim, or `null` if the prefix was
 * manually edited or removed by the user.
 */
function stripOwnedPrefix(prompt: string, ownedPrefix: string | null): string | null {
  if (!ownedPrefix) return null;
  if (prompt.startsWith(ownedPrefix)) {
    return prompt.slice(ownedPrefix.length);
  }
  const trimmedPrefix = ownedPrefix.trimEnd();
  if (trimmedPrefix.length > 0 && prompt === trimmedPrefix) {
    return "";
  }
  return null;
}

/**
 * Detect whether an inline Engineering Team context block is currently present
 * anywhere in the prompt, even if trailing whitespace was trimmed or the draft
 * was reloaded from disk without in-memory `ownedPrefix`.
 */
function hasInlineContextBlock(prompt: string): boolean {
  const start = prompt.indexOf(INLINE_CONTEXT_START_MARKER);
  if (start === -1) return false;
  const end = prompt.indexOf(
    INLINE_CONTEXT_END_MARKER,
    start + INLINE_CONTEXT_START_MARKER.length,
  );
  return end !== -1;
}

function toJsonOptions(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      out[key] = value;
    }
  }
  return out;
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
  const nwSessionToken = useNewWorkspaceComposerSession(hostId, isNewWorkspace);
  const projectsQuery = useProjectsList(isNewWorkspace, hostId);
  const workspacesFilter = useMemo(
    () => ({ hosts: isDraft ? [hostId] : [] }),
    [hostId, isDraft],
  );
  const workspaceRefs = useWorkspaces(workspacesFilter);
  const previewRoleContext = useRpc(previewRoleContextRpc);

  // For draft composers inside an existing workspace, find which workspace
  // currently holds a focused (or open) draft tab on this host.
  const draftWorkspaceId = useMemo(() => {
    if (!isDraft) return null;
    let fallbackOpenDraftWsId: string | null = null;
    for (const ref of workspaceRefs) {
      if (ref.hostId !== hostId) continue;
      try {
        const layoutState = client.workspaceLayout(ref.id).get();
        const focusedTab = layoutState.focusedTabId
          ? layoutState.tabs.find((tab) => tab.id === layoutState.focusedTabId)
          : null;
        if (focusedTab?.panelId === "paseo/draft") {
          return ref.id;
        }
        if (
          !fallbackOpenDraftWsId &&
          layoutState.tabs.some((tab) => tab.panelId === "paseo/draft")
        ) {
          fallbackOpenDraftWsId = ref.id;
        }
      } catch {
        // Ignore workspaces without a local layout handle.
      }
    }
    return fallbackOpenDraftWsId;
  }, [client, hostId, isDraft, workspaceRefs]);

  // For New workspace screen, resolve the selected project's root path.
  const newWorkspaceProjectId =
    isNewWorkspace && trackedNewWs.hostId === hostId ? trackedNewWs.projectId : null;
  const newWorkspaceProjectPath = useMemo(() => {
    if (!isNewWorkspace || !newWorkspaceProjectId) return null;
    const matched = (projectsQuery.data ?? []).find(
      (project) => project.id === newWorkspaceProjectId,
    );
    return matched?.path ?? null;
  }, [isNewWorkspace, newWorkspaceProjectId, projectsQuery.data]);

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

  // Filter strictly to Engineers assigned to the active project.
  const { engineers, defaultEngineerSlug, scopeReady } = useMemo(() => {
    if (isNewWorkspace) {
      if (!newWorkspaceProjectId) {
        return {
          engineers: [] as EngineerConfig[],
          defaultEngineerSlug: null as string | null,
          scopeReady: true,
        };
      }
      if (
        projectsQuery.isLoading ||
        !newWorkspaceProjectPath ||
        newWorkspaceTeamQuery.isLoading ||
        engineersQuery.isLoading
      ) {
        return {
          engineers: [] as EngineerConfig[],
          defaultEngineerSlug: null as string | null,
          scopeReady: false,
        };
      }
      const config = newWorkspaceTeamQuery.data?.config;
      const assignedMap = config?.engineers ?? {};
      const filtered = allEngineers.filter((eng) => Boolean(assignedMap[eng.slug]));
      const rawDefault = config ? getDefaultProjectEngineerSlug(config) : null;
      const resolvedDefault =
        rawDefault && filtered.some((eng) => eng.slug === rawDefault) ? rawDefault : null;
      return {
        engineers: filtered,
        defaultEngineerSlug: resolvedDefault,
        scopeReady: true,
      };
    }

    if (isDraft) {
      if (draftWorkspaceId) {
        if (draftWorkspaceTeamQuery.isLoading) {
          return {
            engineers: [] as EngineerConfig[],
            defaultEngineerSlug: null as string | null,
            scopeReady: false,
          };
        }
        if (draftWorkspaceTeamQuery.data) {
          return {
            engineers: draftWorkspaceTeamQuery.data.assigned.map((entry) => entry.engineer),
            defaultEngineerSlug: null as string | null,
            scopeReady: true,
          };
        }
      }
      return {
        engineers: [] as EngineerConfig[],
        defaultEngineerSlug: null as string | null,
        scopeReady: true,
      };
    }

    return {
      engineers: [] as EngineerConfig[],
      defaultEngineerSlug: null as string | null,
      scopeReady: true,
    };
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
    const raw = composer.agent.metadata?.[ENGINEER_METADATA_KEY];
    const parsed = EngineerAgentMetadataSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }, [composer.agent.metadata]);

  const currentSlug = parsedMeta?.engineerSlug ?? "";
  const inlineInjectedInMeta = Boolean(parsedMeta?.inlineContextInjected);
  const composerProvider = composer.agent.provider ?? "";

  const selectedEngineer = useMemo(
    () => engineers.find((entry) => entry.slug === currentSlug) ?? null,
    [currentSlug, engineers],
  );

  const composerScopeKey = isNewWorkspace
    ? `${hostId}:new-workspace:${nwSessionToken}`
    : `${hostId}:draft:${draftWorkspaceId ?? "default"}`;

  // Release draft scope state when the last mounted instance for that draft closes.
  useEffect(() => {
    if (!isDraft) return;
    const scopeKey = composerScopeKey;
    const scopeState = getComposerScopeState(scopeKey);
    scopeState.mountCount += 1;
    return () => {
      scopeState.mountCount = Math.max(0, scopeState.mountCount - 1);
      if (scopeState.mountCount === 0 && composerScopeStates.get(scopeKey) === scopeState) {
        composerScopeStates.delete(scopeKey);
      }
    };
  }, [composerScopeKey, isDraft]);

  const activeProjectPath = isNewWorkspace
    ? newWorkspaceProjectPath
    : (draftWorkspaceTeamQuery.data?.projectPath ?? null);

  const effectivePreviewProvider =
    composerProvider.trim() ||
    (selectedEngineer?.modelConfigMode === "custom"
      ? selectedEngineer.provider.trim()
      : "");

  // Deduplicate previewRoleContext RPC calls across dual-mounted inline + overflow
  // sheet instances via TanStack Query; host-data invalidates TEAM_ROLE_PREVIEW_ROOT
  // on engineers/project/knowledge/dream/sync events.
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
          ...(selectedEngineer.modelConfigMode === "profile" &&
          selectedEngineer.agentProfileId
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

  const restorePreEngineerState = useCallback(async (): Promise<void> => {
    const initialComposer = composerRef.current;
    const scopeState = getComposerScopeState(composerScopeKey);
    const gen = ++scopeState.generation;
    scopeState.pendingTarget = { kind: "restore" };

    try {
      if (scopeState.ownedPrefix) {
        const remaining = stripOwnedPrefix(initialComposer.prompt, scopeState.ownedPrefix);
        if (remaining !== null) {
          initialComposer.setPrompt(remaining);
        }
        scopeState.ownedPrefix = null;
        scopeState.ownedEngineerSlug = null;
        scopeState.lastReconciledSignature = null;
      }

      const baseline = scopeState.baseline;
      const initialProvider = initialComposer.agent.provider ?? null;

      if (baseline) {
        const providerChanged =
          Boolean(baseline.provider) &&
          (baseline.provider !== initialProvider ||
            (scopeState.lastRequestedProvider !== null &&
              baseline.provider !== scopeState.lastRequestedProvider));
        const needsProviderReset =
          Boolean(baseline.provider) && (providerChanged || !baseline.model);

        if (needsProviderReset && baseline.provider) {
          scopeState.lastRequestedProvider = baseline.provider;
          try {
            await composerRef.current.setProvider(baseline.provider);
          } catch {
            // Ignore if provider cannot be restored in this state.
          }
          if (scopeState.generation !== gen) return;
        }

        if (baseline.model) {
          try {
            await composerRef.current.setModel(baseline.model);
          } catch {
            // Ignore if baseline model is unavailable.
          }
          if (scopeState.generation !== gen) return;
        }

        if (baseline.mode) {
          try {
            await composerRef.current.setMode(baseline.mode);
          } catch {
            // Ignore if baseline mode is unavailable.
          }
          if (scopeState.generation !== gen) return;
        }

        if (baseline.thinking) {
          try {
            await composerRef.current.setThinking(baseline.thinking);
          } catch {
            // Ignore if baseline thinking level is unavailable.
          }
          if (scopeState.generation !== gen) return;
        }

        const latestComposer = composerRef.current;
        const keysToRestore = new Set<string>(scopeState.touchedBaselineOptionKeys);
        if (latestComposer.agent.provider === baseline.provider) {
          recordBaselineOptionDiffs(
            keysToRestore,
            latestComposer.agent.options ?? {},
            baseline.options,
          );
        } else if (providerChanged) {
          for (const key of Object.keys(baseline.options)) {
            keysToRestore.add(key);
          }
        }

        if (keysToRestore.size > 0) {
          const restorePatch: Record<string, ComposerOptionValue> = {};
          for (const key of keysToRestore) {
            restorePatch[key] = Object.hasOwn(baseline.options, key)
              ? baseline.options[key]
              : null;
          }
          try {
            await latestComposer.setOptions(restorePatch);
          } catch {
            // Ignore unsupported option resets.
          }
          if (scopeState.generation !== gen) return;
        }
      } else if (scopeState.optionKeys.length > 0) {
        const clearPatch: Record<string, null> = {};
        for (const key of scopeState.optionKeys) {
          clearPatch[key] = null;
        }
        try {
          await composerRef.current.setOptions(clearPatch);
        } catch {
          // Ignore unsupported option resets.
        }
        if (scopeState.generation !== gen) return;
      }

      if (scopeState.generation !== gen) return;
      scopeState.baseline = null;
      scopeState.hasActiveOverrides = false;
      scopeState.lastRequestedProvider = null;
      scopeState.touchedBaselineOptionKeys.clear();
      scopeState.optionKeys = [];
      scopeState.hadModel = false;
      scopeState.hadMode = false;
      scopeState.hadThinking = false;

      await composerRef.current.setMetadata({ [ENGINEER_METADATA_KEY]: null });
    } finally {
      if (scopeState.generation === gen) {
        scopeState.pendingTarget = null;
      }
    }
  }, [composerScopeKey]);

  const applyEngineer = useCallback(
    async (engineer: EngineerConfig) => {
      const initialComposer = composerRef.current;
      const scopeState = getComposerScopeState(composerScopeKey);
      const gen = ++scopeState.generation;
      scopeState.pendingTarget = { kind: "apply", slug: engineer.slug };

      try {
        // Immediately strip a previous engineer's exact owned prefix (if still intact)
        // so switching to a native or different engineer never leaks the prior role block.
        const prevMeta = EngineerAgentMetadataSchema.safeParse(
          initialComposer.agent.metadata?.[ENGINEER_METADATA_KEY],
        );
        const prevEngineerSlug = prevMeta.success ? prevMeta.data.engineerSlug : "";
        if (!scopeState.hasActiveOverrides && !prevEngineerSlug) {
          scopeState.baseline = snapshotComposerAgent(initialComposer);
          scopeState.touchedBaselineOptionKeys.clear();
        }
        scopeState.hasActiveOverrides = true;

        const isSameEngineer = prevEngineerSlug === engineer.slug;
        let promptAfterSwitch = initialComposer.prompt;
        const switchingOwnedEngineer =
          scopeState.ownedEngineerSlug !== null &&
          scopeState.ownedEngineerSlug !== engineer.slug;
        if (switchingOwnedEngineer && scopeState.ownedPrefix) {
          const remaining = stripOwnedPrefix(promptAfterSwitch, scopeState.ownedPrefix);
          if (remaining !== null) {
            initialComposer.setPrompt(remaining);
            promptAfterSwitch = remaining;
          }
          scopeState.ownedPrefix = null;
          scopeState.ownedEngineerSlug = null;
          scopeState.lastReconciledSignature = null;
        }

        let provider = engineer.provider.trim();
        let model = engineer.model.trim();
        let modeId = engineer.modeId.trim();
        let thinkingOptionId = engineer.thinkingOptionId.trim();
        let providerOptions: Record<string, unknown> = engineer.providerOptions;

        if (engineer.modelConfigMode === "profile" && engineer.agentProfileId) {
          const profile = (profilesQuery.data ?? []).find(
            (entry) => entry.id === engineer.agentProfileId,
          );
          if (profile) {
            provider = profile.provider.trim();
            model = (profile.model ?? "").trim();
            modeId = (profile.modeId ?? "").trim();
            thinkingOptionId = (profile.thinkingOptionId ?? "").trim();
            providerOptions = {
              ...(profile.featureValues ?? {}),
              ...(profile.options ?? {}),
            };
          }
        }

        const previousProvider = initialComposer.agent.provider ?? "";
        const baseline = scopeState.baseline;
        const effectiveProvider = provider || baseline?.provider || previousProvider;
        const providerChanged =
          Boolean(effectiveProvider) &&
          (effectiveProvider !== previousProvider ||
            (scopeState.lastRequestedProvider !== null &&
              effectiveProvider !== scopeState.lastRequestedProvider));
        const matchesBaselineProvider = Boolean(
          baseline?.provider && baseline.provider === effectiveProvider,
        );
        const prevHadModel = scopeState.hadModel;
        const prevHadMode = scopeState.hadMode;
        const prevHadThinking = scopeState.hadThinking;
        const prevOptionKeys = [...scopeState.optionKeys];

        if (baseline?.provider && previousProvider === baseline.provider && providerChanged) {
          recordBaselineOptionDiffs(
            scopeState.touchedBaselineOptionKeys,
            initialComposer.agent.options ?? {},
            baseline.options,
          );
        }

        const needsProviderCall =
          providerChanged ||
          (!model &&
            prevHadModel &&
            Boolean(effectiveProvider) &&
            !(matchesBaselineProvider && baseline?.model));

        if (needsProviderCall && effectiveProvider) {
          scopeState.lastRequestedProvider = effectiveProvider;
          try {
            await composerRef.current.setProvider(effectiveProvider);
          } catch {
            // Ignore if provider cannot be switched in this state.
          }
          if (scopeState.generation !== gen) return;
        }

        const targetModel =
          model ||
          (matchesBaselineProvider && (providerChanged || prevHadModel || !provider)
            ? (baseline?.model ?? "")
            : "");
        if (
          targetModel &&
          (model || providerChanged || composerRef.current.agent.model !== targetModel)
        ) {
          if (model) scopeState.hadModel = true;
          try {
            await composerRef.current.setModel(targetModel);
          } catch {
            // Ignore if model is unavailable for the selected provider.
          }
          if (scopeState.generation !== gen) return;
        }

        const targetMode =
          modeId ||
          (matchesBaselineProvider && (providerChanged || prevHadMode || !provider)
            ? (baseline?.mode ?? "")
            : "");
        if (
          targetMode &&
          (modeId || providerChanged || composerRef.current.agent.mode !== targetMode)
        ) {
          if (modeId) scopeState.hadMode = true;
          try {
            await composerRef.current.setMode(targetMode);
          } catch {
            // Ignore unsupported mode.
          }
          if (scopeState.generation !== gen) return;
        }

        const effectiveModel =
          targetModel || (providerChanged ? "" : (composerRef.current.agent.model ?? ""));
        const matchesBaselineModel =
          matchesBaselineProvider &&
          (!baseline?.model || effectiveModel === baseline.model);
        const targetThinking =
          thinkingOptionId ||
          (matchesBaselineModel && (providerChanged || prevHadThinking || !provider)
            ? (baseline?.thinking ?? "")
            : "");
        if (
          targetThinking &&
          (thinkingOptionId ||
            providerChanged ||
            composerRef.current.agent.thinking !== targetThinking)
        ) {
          if (thinkingOptionId) scopeState.hadThinking = true;
          try {
            await composerRef.current.setThinking(targetThinking);
          } catch {
            // Ignore unsupported thinking level.
          }
          if (scopeState.generation !== gen) return;
        }

        const latestComposer = composerRef.current;
        const cleanOptions = toJsonOptions(providerOptions);
        const optionsPatch: Record<string, ComposerOptionValue> = {};
        if (!providerChanged) {
          for (const prevKey of prevOptionKeys) {
            if (!(prevKey in cleanOptions)) {
              optionsPatch[prevKey] =
                matchesBaselineProvider && baseline && Object.hasOwn(baseline.options, prevKey)
                  ? baseline.options[prevKey]
                  : null;
            }
          }
        }
        if (matchesBaselineProvider && baseline) {
          const baselineKeysToSync = new Set<string>(scopeState.touchedBaselineOptionKeys);
          if (latestComposer.agent.provider === baseline.provider) {
            recordBaselineOptionDiffs(
              baselineKeysToSync,
              latestComposer.agent.options ?? {},
              baseline.options,
            );
          } else if (providerChanged) {
            for (const key of Object.keys(baseline.options)) {
              baselineKeysToSync.add(key);
            }
          }
          for (const key of baselineKeysToSync) {
            if (!(key in cleanOptions) && !(key in optionsPatch)) {
              optionsPatch[key] = Object.hasOwn(baseline.options, key)
                ? baseline.options[key]
                : null;
            }
          }
        }
        for (const [key, value] of Object.entries(cleanOptions)) {
          optionsPatch[key] = value;
        }

        if (Object.keys(optionsPatch).length > 0) {
          scopeState.optionKeys = Object.keys(cleanOptions);
          if (matchesBaselineProvider) {
            for (const key of Object.keys(optionsPatch)) {
              scopeState.touchedBaselineOptionKeys.add(key);
            }
          }
          try {
            await latestComposer.setOptions(optionsPatch);
          } catch {
            // Ignore unsupported provider options.
          }
          if (scopeState.generation !== gen) return;
        }

        if (scopeState.generation !== gen) return;
        scopeState.optionKeys = Object.keys(cleanOptions);
        scopeState.hadModel = Boolean(model);
        scopeState.hadMode = Boolean(modeId);
        scopeState.hadThinking = Boolean(thinkingOptionId);

        const hasContextInPrompt =
          isSameEngineer && hasInlineContextBlock(promptAfterSwitch);
        const preservedFingerprint =
          hasContextInPrompt && prevMeta.success
            ? prevMeta.data.contextFingerprint
            : undefined;

        await composerRef.current.setMetadata(
          buildEngineerMetadataPayload(
            engineer,
            hasContextInPrompt,
            preservedFingerprint,
          ),
        );
      } finally {
        if (scopeState.generation === gen) {
          scopeState.pendingTarget = null;
        }
      }
    },
    [composerScopeKey, profilesQuery.data],
  );

  // Auto-select the project's default Engineer in the New workspace dialog,
  // and clear stale metadata if the user switches to a project where the current Engineer isn't assigned.
  useEffect(() => {
    if (!scopeReady) return;

    const scopeState = getComposerScopeState(composerScopeKey);

    if (isNewWorkspace && newWorkspaceProjectId) {
      if (nwSessionToken === 0) return;
      const projectKey = `${nwSessionToken}:${hostId}:${newWorkspaceProjectId}`;
      if (lastAutoAppliedProjectKey !== projectKey) {
        if (defaultEngineerSlug) {
          const target = engineers.find((eng) => eng.slug === defaultEngineerSlug);
          if (target) {
            if (!composerProvider) {
              return;
            }
            if (target.modelConfigMode === "profile" && profilesQuery.isLoading) {
              return;
            }
            lastAutoAppliedProjectKey = projectKey;
            if (currentSlug !== target.slug) {
              void applyEngineer(target).catch(() => {});
            }
            return;
          }
        }
        lastAutoAppliedProjectKey = projectKey;
      }
    }

    const effectiveSlug =
      scopeState.pendingTarget?.kind === "apply"
        ? scopeState.pendingTarget.slug
        : scopeState.pendingTarget?.kind === "restore"
          ? ""
          : currentSlug;

    if (effectiveSlug) {
      const stillAssigned = engineers.some((eng) => eng.slug === effectiveSlug);
      if (!stillAssigned) {
        void restorePreEngineerState().catch(() => {});
      }
    }
  }, [
    applyEngineer,
    composerProvider,
    composerScopeKey,
    currentSlug,
    defaultEngineerSlug,
    engineers,
    hostId,
    isNewWorkspace,
    newWorkspaceProjectId,
    nwSessionToken,
    profilesQuery.isLoading,
    restorePreEngineerState,
    scopeReady,
  ]);

  // Synchronize an already-inserted exact owned prefix when provider, project, or
  // role content changes for the same engineer. Deduplicated across dual-mounted
  // inline + overflow sheet instances via `scopeState.lastReconciledSignature`.
  useEffect(() => {
    if (!selectedEngineer || !rolePreview) return;
    if (rolePreview.engineerSlug !== selectedEngineer.slug) return;

    const scopeState = getComposerScopeState(composerScopeKey);
    if (!scopeState.ownedPrefix) return;

    const nextPrefix = rolePreview.needsInlineContext
      ? buildOwnedPrefix(rolePreview.contextBlock)
      : "";
    const nextFingerprint = rolePreview.contextFingerprint;
    const signature = buildReconcileSignature(
      selectedEngineer.slug,
      rolePreview.needsInlineContext,
      nextFingerprint,
      nextPrefix,
    );
    if (scopeState.lastReconciledSignature === signature) return;
    scopeState.lastReconciledSignature = signature;

    const currentComposer = composerRef.current;
    const userText = stripOwnedPrefix(currentComposer.prompt, scopeState.ownedPrefix);
    if (userText === null) {
      // User manually edited the inserted block; stop auto-replacing/stripping it.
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
      if (!inlineInjectedInMeta || parsedMeta?.contextFingerprint !== nextFingerprint) {
        void currentComposer
          .setMetadata(
            buildEngineerMetadataPayload(selectedEngineer, true, nextFingerprint),
          )
          .catch(() => {});
      }
    } else {
      currentComposer.setPrompt(userText);
      scopeState.ownedPrefix = null;
      scopeState.ownedEngineerSlug = null;
      void currentComposer
        .setMetadata(
          buildEngineerMetadataPayload(
            selectedEngineer,
            hasInlineContextBlock(userText),
          ),
        )
        .catch(() => {});
    }
  }, [
    composerScopeKey,
    inlineInjectedInMeta,
    parsedMeta?.contextFingerprint,
    rolePreview,
    selectedEngineer,
  ]);

  // Keep `inlineContextInjected` accurate based on marker presence (not fragile
  // whitespace matching) so trimming blank lines or reopening a persisted draft
  // never falsely clears `inlineContextInjected` while the context block remains.
  useEffect(() => {
    if (!selectedEngineer) return;
    const scopeState = getComposerScopeState(composerScopeKey);
    const tracksInline =
      inlineInjectedInMeta || Boolean(parsedMeta?.contextFingerprint);
    if (!scopeState.ownedPrefix && !tracksInline) return;

    if (
      scopeState.ownedPrefix &&
      stripOwnedPrefix(composer.prompt, scopeState.ownedPrefix) === null
    ) {
      // Stop claiming ownership for auto-removal once the user edits the block.
      scopeState.ownedPrefix = null;
      scopeState.ownedEngineerSlug = null;
      scopeState.lastReconciledSignature = null;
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

  const options = useMemo(() => {
    const list: { value: string; label: string; description?: string }[] = [
      {
        value: EMPTY_SELECT_VALUE,
        label: t("common.noneStandardSession"),
      },
    ];
    for (const engineer of engineers) {
      const modelSummary = resolveEngineerModelSummary(
        engineer,
        profilesQuery.data,
        t,
      );
      const descParts: string[] = [`@${engineer.slug}`];
      if (defaultEngineerSlug === engineer.slug) {
        descParts.push(t("common.default"));
      }
      if (engineer.guilds.length > 0) {
        descParts.push(engineer.guilds.join(", "));
      }
      if (modelSummary.label) {
        descParts.push(modelSummary.label);
      }
      list.push({
        value: engineer.slug,
        label: engineer.name,
        description: descParts.join(" · "),
      });
    }
    return list;
  }, [defaultEngineerSlug, engineers, profilesQuery.data, t]);

  if (!scopeReady || engineers.length === 0) {
    return null;
  }

  async function handleSelect(event: { value: string }) {
    const nextValue = event.value;
    if (isNewWorkspace && newWorkspaceProjectId && nwSessionToken > 0) {
      lastAutoAppliedProjectKey = `${nwSessionToken}:${hostId}:${newWorkspaceProjectId}`;
    }
    if (nextValue === EMPTY_SELECT_VALUE) {
      await restorePreEngineerState();
      return;
    }

    const engineer = engineers.find((entry) => entry.slug === nextValue);
    if (!engineer) return;

    await applyEngineer(engineer);
  }

  async function handleInsertRole() {
    if (!selectedEngineer || !rolePreview?.needsInlineContext) return;
    const nextPrefix = buildOwnedPrefix(rolePreview.contextBlock);
    if (!nextPrefix) return;

    const currentComposer = composerRef.current;
    const scopeState = getComposerScopeState(composerScopeKey);
    const existingRemainder = stripOwnedPrefix(
      currentComposer.prompt,
      scopeState.ownedPrefix,
    );

    const userText =
      existingRemainder !== null ? existingRemainder : currentComposer.prompt;
    const nextPrompt = userText.length > 0 ? `${nextPrefix}${userText}` : nextPrefix;

    currentComposer.setPrompt(nextPrompt);
    scopeState.ownedPrefix = nextPrefix;
    scopeState.ownedEngineerSlug = selectedEngineer.slug;
    scopeState.lastReconciledSignature = buildReconcileSignature(
      selectedEngineer.slug,
      true,
      rolePreview.contextFingerprint,
      nextPrefix,
    );

    await currentComposer.setMetadata(
      buildEngineerMetadataPayload(
        selectedEngineer,
        true,
        rolePreview.contextFingerprint,
      ),
    );
  }

  const activeValue = selectedEngineer ? selectedEngineer.slug : EMPTY_SELECT_VALUE;
  const canShowInsertRole = Boolean(
    selectedEngineer &&
      rolePreview &&
      rolePreview.engineerSlug === selectedEngineer.slug &&
      rolePreview.needsInlineContext &&
      rolePreview.contextBlock.trim().length > 0,
  );
  const isRoleContextPresent =
    inlineInjectedInMeta && hasInlineContextBlock(composer.prompt);

  return (
    <>
      <Select
        title={t("common.engineer")}
        icon="Users"
        value={activeValue}
        options={options}
        onValueChange={handleSelect}
      />
      {canShowInsertRole ? (
        <Action
          title={
            isRoleContextPresent
              ? t("composer.roleInserted")
              : t("composer.insertRole")
          }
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
    return (
      <DraftComposerEngineerPicker
        client={client}
        hostId={host.id}
        composer={composer}
      />
    );
  };
}
