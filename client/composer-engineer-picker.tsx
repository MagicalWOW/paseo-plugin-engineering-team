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
  resolveEngineerModelSummary,
  TEAM_ROLE_PREVIEW_ROOT,
  useAgentProfiles,
  useEngineersList,
  useProjectsList,
  useProjectTeam,
  useWorkspaceTeam,
} from "./host-data";
import { useTrackedNewWorkspaceProject } from "./project-context-store";

const NONE_VALUE = "__none__";
const INLINE_CONTEXT_START_MARKER = "[Engineering Team Context]";
const INLINE_CONTEXT_END_MARKER = "[/Engineering Team Context]";
const MAX_SCOPE_STATE_ENTRIES = 64;

// Track the last (mountToken, hostId, projectId) for which the New workspace default
// was applied, shared across inline + overflow sheet instances so dual-mounted items
// never double-apply while re-opening New workspace gets a fresh mountToken.
let lastAutoAppliedProjectKey: string | null = null;

interface ComposerScopeState {
  generation: number;
  optionKeys: string[];
  hadMode: boolean;
  hadThinking: boolean;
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
      optionKeys: [],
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

function pruneStaleComposerScopeStates(hostId: string, activeMountToken: number): void {
  const prefix = `${hostId}:new-workspace:`;
  for (const key of Array.from(composerScopeStates.keys())) {
    if (!key.startsWith(prefix)) continue;
    const token = Number(key.slice(prefix.length));
    if (Number.isFinite(token) && token < activeMountToken) {
      composerScopeStates.delete(key);
    }
  }
  while (composerScopeStates.size > MAX_SCOPE_STATE_ENTRIES) {
    const oldestKey = composerScopeStates.keys().next().value;
    if (oldestKey === undefined) break;
    composerScopeStates.delete(oldestKey);
  }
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
  const composerRef = useRef(composer);
  composerRef.current = composer;

  const isNewWorkspace = composer.context === "new-workspace";
  const isDraft = composer.context === "draft";

  const trackedNewWs = useTrackedNewWorkspaceProject();
  const projectsQuery = useProjectsList(isNewWorkspace, hostId);
  const workspacesFilter = useMemo(() => ({ hosts: [hostId] }), [hostId]);
  const workspaceRefs = useWorkspaces(workspacesFilter);
  const previewRoleContext = useRpc(previewRoleContextRpc);

  // Prune stale mountToken scope states whenever New Workspace opens a fresh session.
  useEffect(() => {
    if (isNewWorkspace && trackedNewWs.mountToken > 0) {
      pruneStaleComposerScopeStates(hostId, trackedNewWs.mountToken);
    }
  }, [hostId, isNewWorkspace, trackedNewWs.mountToken]);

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

  const engineersQuery = useEngineersList(true);
  const profilesQuery = useAgentProfiles(true, hostId);

  const newWorkspaceTeamQuery = useProjectTeam(
    newWorkspaceProjectPath,
    isNewWorkspace && Boolean(newWorkspaceProjectPath),
  );
  const draftWorkspaceTeamQuery = useWorkspaceTeam(
    draftWorkspaceId,
    isDraft && Boolean(draftWorkspaceId),
  );

  const allEngineers = engineersQuery.data?.engineers ?? [];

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
    ? `${hostId}:new-workspace:${trackedNewWs.mountToken}`
    : `${hostId}:draft:${draftWorkspaceId ?? "default"}`;

  const activeProjectPath = isNewWorkspace
    ? newWorkspaceProjectPath
    : (draftWorkspaceTeamQuery.data?.projectPath ?? null);

  const effectivePreviewProvider =
    composerProvider.trim() ||
    (selectedEngineer?.modelConfigMode === "custom"
      ? selectedEngineer.provider.trim()
      : "");

  const teamDataUpdatedAt = isNewWorkspace
    ? newWorkspaceTeamQuery.dataUpdatedAt
    : draftWorkspaceTeamQuery.dataUpdatedAt;

  // Deduplicate previewRoleContext RPC calls across dual-mounted inline + overflow
  // sheet instances via TanStack Query keyed by scope, engineer, provider, and team revision.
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
      teamDataUpdatedAt,
      engineersQuery.dataUpdatedAt,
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

  const clearAppliedOverrides = useCallback(
    async (removeOwnedRolePrefix: boolean): Promise<boolean> => {
      const currentComposer = composerRef.current;
      const scopeState = getComposerScopeState(composerScopeKey);
      const gen = ++scopeState.generation;

      if (removeOwnedRolePrefix && scopeState.ownedPrefix) {
        const remaining = stripOwnedPrefix(currentComposer.prompt, scopeState.ownedPrefix);
        if (remaining !== null) {
          currentComposer.setPrompt(remaining);
        }
        scopeState.ownedPrefix = null;
        scopeState.ownedEngineerSlug = null;
        scopeState.lastReconciledSignature = null;
      }

      const hadMode = scopeState.hadMode;
      const hadThinking = scopeState.hadThinking;
      const prevOptionKeys = [...scopeState.optionKeys];

      if (hadMode) {
        try {
          await currentComposer.setMode("");
        } catch {
          // Ignore if provider does not accept empty mode reset.
        }
        if (scopeState.generation !== gen) return false;
      }

      if (hadThinking) {
        try {
          await currentComposer.setThinking("");
        } catch {
          // Ignore if provider does not accept empty thinking reset.
        }
        if (scopeState.generation !== gen) return false;
      }

      if (prevOptionKeys.length > 0) {
        const clearPatch: Record<string, null> = {};
        for (const key of prevOptionKeys) {
          clearPatch[key] = null;
        }
        try {
          await currentComposer.setOptions(clearPatch);
        } catch {
          // Ignore unsupported option resets.
        }
        if (scopeState.generation !== gen) return false;
      }

      scopeState.optionKeys = [];
      scopeState.hadMode = false;
      scopeState.hadThinking = false;
      return true;
    },
    [composerScopeKey],
  );

  const applyEngineer = useCallback(
    async (engineer: EngineerConfig) => {
      const currentComposer = composerRef.current;
      const scopeState = getComposerScopeState(composerScopeKey);
      const gen = ++scopeState.generation;

      // Immediately strip a previous engineer's exact owned prefix (if still intact)
      // so switching to a native or different engineer never leaks the prior role block.
      const prevMeta = EngineerAgentMetadataSchema.safeParse(
        currentComposer.agent.metadata?.[ENGINEER_METADATA_KEY],
      );
      const prevEngineerSlug = prevMeta.success ? prevMeta.data.engineerSlug : "";
      const isSameEngineer = prevEngineerSlug === engineer.slug;
      let promptAfterSwitch = currentComposer.prompt;
      const switchingOwnedEngineer =
        scopeState.ownedEngineerSlug !== null &&
        scopeState.ownedEngineerSlug !== engineer.slug;
      if (switchingOwnedEngineer && scopeState.ownedPrefix) {
        const remaining = stripOwnedPrefix(promptAfterSwitch, scopeState.ownedPrefix);
        if (remaining !== null) {
          currentComposer.setPrompt(remaining);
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

      const previousProvider = currentComposer.agent.provider ?? "";
      const providerChanged = Boolean(provider) && provider !== previousProvider;
      const prevHadMode = scopeState.hadMode;
      const prevHadThinking = scopeState.hadThinking;
      const prevOptionKeys = [...scopeState.optionKeys];

      if (provider) {
        try {
          await currentComposer.setProvider(provider);
        } catch {
          // Ignore if provider cannot be switched in this state.
        }
        if (scopeState.generation !== gen) return;
      }
      if (model) {
        try {
          await currentComposer.setModel(model);
        } catch {
          // Ignore if model is unavailable for the selected provider.
        }
        if (scopeState.generation !== gen) return;
      }

      if (modeId) {
        try {
          await currentComposer.setMode(modeId);
        } catch {
          // Ignore unsupported mode.
        }
        if (scopeState.generation !== gen) return;
      } else if (!providerChanged && (prevHadMode || currentComposer.agent.mode)) {
        try {
          await currentComposer.setMode("");
        } catch {
          // Ignore if provider does not accept empty mode reset.
        }
        if (scopeState.generation !== gen) return;
      }

      if (thinkingOptionId) {
        try {
          await currentComposer.setThinking(thinkingOptionId);
        } catch {
          // Ignore unsupported thinking level.
        }
        if (scopeState.generation !== gen) return;
      } else if (
        !providerChanged &&
        (prevHadThinking || currentComposer.agent.thinking)
      ) {
        try {
          await currentComposer.setThinking("");
        } catch {
          // Ignore if provider does not accept empty thinking reset.
        }
        if (scopeState.generation !== gen) return;
      }

      const cleanOptions = toJsonOptions(providerOptions);
      const optionsPatch: Record<string, string | number | boolean | null> = {};
      for (const prevKey of prevOptionKeys) {
        if (!(prevKey in cleanOptions)) {
          optionsPatch[prevKey] = null;
        }
      }
      for (const [key, value] of Object.entries(cleanOptions)) {
        optionsPatch[key] = value;
      }

      if (Object.keys(optionsPatch).length > 0) {
        try {
          await currentComposer.setOptions(optionsPatch);
        } catch {
          // Ignore unsupported provider options.
        }
        if (scopeState.generation !== gen) return;
      }

      if (scopeState.generation !== gen) return;
      scopeState.optionKeys = Object.keys(cleanOptions);
      scopeState.hadMode = Boolean(modeId);
      scopeState.hadThinking = Boolean(thinkingOptionId);

      const hasContextInPrompt =
        isSameEngineer && hasInlineContextBlock(promptAfterSwitch);
      const preservedFingerprint =
        hasContextInPrompt && prevMeta.success
          ? prevMeta.data.contextFingerprint
          : undefined;

      await currentComposer.setMetadata({
        [ENGINEER_METADATA_KEY]: {
          engineerSlug: engineer.slug,
          engineerName: engineer.name,
          guilds: engineer.guilds,
          inlineContextInjected: hasContextInPrompt,
          ...(preservedFingerprint ? { contextFingerprint: preservedFingerprint } : {}),
        },
      });
    },
    [composerScopeKey, profilesQuery.data],
  );

  // Auto-select the project's default Engineer in the New workspace dialog,
  // and clear stale metadata if the user switches to a project where the current Engineer isn't assigned.
  useEffect(() => {
    if (!scopeReady) return;

    if (isNewWorkspace && newWorkspaceProjectId) {
      const projectKey = `${trackedNewWs.mountToken}:${hostId}:${newWorkspaceProjectId}`;
      if (lastAutoAppliedProjectKey !== projectKey) {
        if (defaultEngineerSlug) {
          const target = engineers.find((eng) => eng.slug === defaultEngineerSlug);
          if (target) {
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

    if (currentSlug) {
      const stillAssigned = engineers.some((eng) => eng.slug === currentSlug);
      if (!stillAssigned) {
        void (async () => {
          const stillCurrent = await clearAppliedOverrides(true);
          if (!stillCurrent) return;
          await composerRef.current.setMetadata({ [ENGINEER_METADATA_KEY]: null });
        })().catch(() => {});
      }
    }
  }, [
    applyEngineer,
    clearAppliedOverrides,
    currentSlug,
    defaultEngineerSlug,
    engineers,
    hostId,
    isNewWorkspace,
    newWorkspaceProjectId,
    profilesQuery.isLoading,
    scopeReady,
    trackedNewWs.mountToken,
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
    const signature = `${selectedEngineer.slug}:${rolePreview.needsInlineContext}:${nextFingerprint}:${nextPrefix}`;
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
          .setMetadata({
            [ENGINEER_METADATA_KEY]: {
              engineerSlug: selectedEngineer.slug,
              engineerName: selectedEngineer.name,
              guilds: selectedEngineer.guilds,
              inlineContextInjected: true,
              ...(nextFingerprint ? { contextFingerprint: nextFingerprint } : {}),
            },
          })
          .catch(() => {});
      }
    } else {
      currentComposer.setPrompt(userText);
      scopeState.ownedPrefix = null;
      scopeState.ownedEngineerSlug = null;
      void currentComposer
        .setMetadata({
          [ENGINEER_METADATA_KEY]: {
            engineerSlug: selectedEngineer.slug,
            engineerName: selectedEngineer.name,
            guilds: selectedEngineer.guilds,
            inlineContextInjected: hasInlineContextBlock(userText),
          },
        })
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
    const exactOwnedStillIntact =
      stripOwnedPrefix(composer.prompt, scopeState.ownedPrefix) !== null;
    if (scopeState.ownedPrefix && !exactOwnedStillIntact) {
      // Stop claiming ownership for auto-removal once the user edits the block.
      scopeState.ownedPrefix = null;
      scopeState.ownedEngineerSlug = null;
      scopeState.lastReconciledSignature = null;
    }

    const markerPresent = hasInlineContextBlock(composer.prompt);
    if ((inlineInjectedInMeta || parsedMeta?.contextFingerprint) && !markerPresent) {
      void composerRef.current
        .setMetadata({
          [ENGINEER_METADATA_KEY]: {
            engineerSlug: selectedEngineer.slug,
            engineerName: selectedEngineer.name,
            guilds: selectedEngineer.guilds,
            inlineContextInjected: false,
          },
        })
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
        value: NONE_VALUE,
        label: "None (standard session)",
      },
    ];
    for (const engineer of engineers) {
      const modelSummary = resolveEngineerModelSummary(engineer, profilesQuery.data);
      const descParts: string[] = [`@${engineer.slug}`];
      if (defaultEngineerSlug === engineer.slug) {
        descParts.push("Default");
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
  }, [defaultEngineerSlug, engineers, profilesQuery.data]);

  if (!scopeReady || engineers.length === 0) {
    return null;
  }

  async function handleSelect(event: { value: string }) {
    const nextValue = event.value;
    if (isNewWorkspace && newWorkspaceProjectId) {
      lastAutoAppliedProjectKey = `${trackedNewWs.mountToken}:${hostId}:${newWorkspaceProjectId}`;
    }
    if (nextValue === NONE_VALUE) {
      const stillCurrent = await clearAppliedOverrides(true);
      if (!stillCurrent) return;
      await composerRef.current.setMetadata({ [ENGINEER_METADATA_KEY]: null });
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
    scopeState.lastReconciledSignature = `${selectedEngineer.slug}:true:${rolePreview.contextFingerprint}:${nextPrefix}`;

    await currentComposer.setMetadata({
      [ENGINEER_METADATA_KEY]: {
        engineerSlug: selectedEngineer.slug,
        engineerName: selectedEngineer.name,
        guilds: selectedEngineer.guilds,
        inlineContextInjected: true,
        ...(rolePreview.contextFingerprint
          ? { contextFingerprint: rolePreview.contextFingerprint }
          : {}),
      },
    });
  }

  const activeValue = selectedEngineer ? selectedEngineer.slug : NONE_VALUE;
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
        title="Engineer"
        icon="Users"
        value={activeValue}
        options={options}
        onValueChange={handleSelect}
      />
      {canShowInsertRole ? (
        <Action
          title={isRoleContextPresent ? "Role inserted" : "Insert role"}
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
