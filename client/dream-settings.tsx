import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { DreamConfig } from "../shared/types";
import {
  useAgentProfiles,
  useAvailableProviders,
  useProviderModels,
} from "./host-data";
import {
  getErrorMessage,
  isConflictError,
  useDreamSettings,
  useSaveDreamSettings,
} from "./knowledge-data";

const EMPTY_VALUE = "__none__";

const DREAM_MODE_OPTIONS: readonly {
  label: string;
  value: DreamConfig["mode"];
}[] = [
  { label: "Inherit engineer model (default)", value: "inherit" },
  { label: "Paseo Agent Profile", value: "profile" },
  { label: "Custom provider & model", value: "custom" },
];

type DraftDreamConfig =
  | { mode: "inherit" }
  | { mode: "profile"; profileId: string }
  | { mode: "custom"; provider: string; model: string };

function ensureOptionPresent(
  options: { label: string; value: string }[],
  value: string,
  fallbackLabel: string,
) {
  if (!value || options.some((opt) => opt.value === value)) {
    return options;
  }
  return [...options, { label: fallbackLabel, value }];
}

function dreamConfigsEqual(a: DraftDreamConfig, b: DraftDreamConfig): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "inherit" && b.mode === "inherit") return true;
  if (a.mode === "profile" && b.mode === "profile") {
    return a.profileId.trim() === b.profileId.trim();
  }
  if (a.mode === "custom" && b.mode === "custom") {
    return (
      a.provider.trim() === b.provider.trim() &&
      a.model.trim() === b.model.trim()
    );
  }
  return false;
}

function toDraft(config: DreamConfig | undefined): DraftDreamConfig {
  if (!config || config.mode === "inherit") {
    return { mode: "inherit" };
  }
  if (config.mode === "profile") {
    return { mode: "profile", profileId: config.profileId };
  }
  return { mode: "custom", provider: config.provider, model: config.model };
}

export interface DreamSettingsCardProps {
  hostId: string;
  theme: PluginTheme;
  compact: boolean;
  defaultCwd?: string;
  active?: boolean;
}

export function DreamSettingsCard({
  hostId,
  theme,
  compact,
  defaultCwd,
  active = true,
}: DreamSettingsCardProps) {
  const toast = useToast();
  const settingsQuery = useDreamSettings(hostId, active);
  const saveMutation = useSaveDreamSettings();

  const [draft, setDraft] = useState<DraftDreamConfig>(() =>
    toDraft(settingsQuery.data?.config),
  );
  const [loadedRevision, setLoadedRevision] = useState<string | null>(
    () => settingsQuery.data?.revision ?? null,
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isConflict, setIsConflict] = useState(false);

  const syncedHostRef = useRef(hostId);
  const syncedConfigRef = useRef<DraftDreamConfig>(toDraft(settingsQuery.data?.config));
  const draftRef = useRef<DraftDreamConfig>(draft);
  draftRef.current = draft;

  // Reset cleanly on host switch.
  useEffect(() => {
    if (syncedHostRef.current !== hostId) {
      syncedHostRef.current = hostId;
      const fresh = toDraft(settingsQuery.data?.config);
      syncedConfigRef.current = fresh;
      draftRef.current = fresh;
      setDraft(fresh);
      setLoadedRevision(settingsQuery.data?.revision ?? null);
      setSaveError(null);
      setIsConflict(false);
    }
  }, [hostId, settingsQuery.data?.config, settingsQuery.data?.revision]);

  // Dirty-aware sync from server refetches (also refresh loadedRevision if
  // incoming server state matches the current draft so saving does not CAS-conflict).
  useEffect(() => {
    if (!settingsQuery.data) return;
    const incoming = toDraft(settingsQuery.data.config);
    const hasUnsavedEdits = !dreamConfigsEqual(
      draftRef.current,
      syncedConfigRef.current,
    );
    if (!hasUnsavedEdits || dreamConfigsEqual(draftRef.current, incoming)) {
      syncedConfigRef.current = incoming;
      draftRef.current = incoming;
      setDraft(incoming);
      setLoadedRevision(settingsQuery.data.revision);
      setIsConflict(false);
    }
  }, [settingsQuery.data]);

  const profilesQuery = useAgentProfiles(
    active && draft.mode === "profile",
    hostId,
  );
  const providersQuery = useAvailableProviders(
    active && draft.mode === "custom",
    hostId,
  );
  const customProvider = draft.mode === "custom" ? draft.provider : "";
  const modelsQuery = useProviderModels(
    customProvider,
    defaultCwd,
    active && draft.mode === "custom" && customProvider.trim().length > 0,
    hostId,
  );

  const profileOptions = useMemo(() => {
    const list: { label: string; value: string }[] = [
      {
        label: profilesQuery.isLoading
          ? "Loading profiles..."
          : "Select a Paseo Agent Profile...",
        value: EMPTY_VALUE,
      },
    ];
    for (const profile of profilesQuery.data ?? []) {
      const spec = profile.model
        ? `${profile.provider}/${profile.model}`
        : profile.provider;
      const thinking = profile.thinkingOptionId ? ` · ${profile.thinkingOptionId}` : "";
      list.push({ label: `${profile.name} (${spec}${thinking})`, value: profile.id });
    }
    const current = draft.mode === "profile" ? draft.profileId || EMPTY_VALUE : EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [draft, profilesQuery.data, profilesQuery.isLoading]);

  const providerOptions = useMemo(() => {
    const list: { label: string; value: string }[] = [
      {
        label: providersQuery.isLoading
          ? "Loading providers..."
          : "Select a provider...",
        value: EMPTY_VALUE,
      },
    ];
    for (const provider of providersQuery.data ?? []) {
      list.push({ label: provider, value: provider });
    }
    const current = draft.mode === "custom" ? draft.provider || EMPTY_VALUE : EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [draft, providersQuery.data, providersQuery.isLoading]);

  const modelOptions = useMemo(() => {
    const list: { label: string; value: string }[] = [
      {
        label: modelsQuery.isLoading ? "Loading models..." : "Provider default",
        value: EMPTY_VALUE,
      },
    ];
    for (const model of modelsQuery.data ?? []) {
      list.push({ label: model.label, value: model.id });
    }
    const current = draft.mode === "custom" ? draft.model || EMPTY_VALUE : EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [draft, modelsQuery.data, modelsQuery.isLoading]);

  const savedDraft = toDraft(settingsQuery.data?.config);
  const isDirty = !settingsQuery.isLoading && !dreamConfigsEqual(draft, savedDraft);
  const busy = saveMutation.isPending;

  function handleModeChange(nextMode: DreamConfig["mode"]) {
    setSaveError(null);
    setIsConflict(false);
    if (nextMode === "inherit") {
      setDraft({ mode: "inherit" });
    } else if (nextMode === "profile") {
      setDraft({
        mode: "profile",
        profileId: draft.mode === "profile" ? draft.profileId : "",
      });
    } else {
      setDraft({
        mode: "custom",
        provider: draft.mode === "custom" ? draft.provider : "",
        model: draft.mode === "custom" ? draft.model : "",
      });
    }
  }

  function handleReset() {
    const fresh = toDraft(settingsQuery.data?.config);
    syncedConfigRef.current = fresh;
    draftRef.current = fresh;
    setDraft(fresh);
    setLoadedRevision(settingsQuery.data?.revision ?? null);
    setSaveError(null);
    setIsConflict(false);
  }

  async function handleReload() {
    const capturedHost = hostId;
    setSaveError(null);
    setIsConflict(false);
    const result = await settingsQuery.refetch();
    if (syncedHostRef.current !== capturedHost) return;
    if (result.data) {
      const fresh = toDraft(result.data.config);
      syncedConfigRef.current = fresh;
      draftRef.current = fresh;
      setDraft(fresh);
      setLoadedRevision(result.data.revision);
    }
  }

  async function handleSave() {
    if (busy) return;
    const capturedHost = hostId;
    let payload: DreamConfig;
    if (draft.mode === "inherit") {
      payload = { mode: "inherit" };
    } else if (draft.mode === "profile") {
      const profileId = draft.profileId.trim();
      if (!profileId) {
        setSaveError("Select a Paseo Agent Profile before saving.");
        return;
      }
      payload = { mode: "profile", profileId };
    } else {
      const provider = draft.provider.trim();
      if (!provider) {
        setSaveError("Select a provider before saving.");
        return;
      }
      payload = { mode: "custom", provider, model: draft.model.trim() };
    }

    setSaveError(null);
    setIsConflict(false);
    try {
      const saved = await saveMutation.mutateAsync({
        hostId: capturedHost,
        config: payload,
        expectedRevision: loadedRevision,
      });
      if (syncedHostRef.current !== capturedHost) return;
      const confirmed = toDraft(saved.config);
      syncedConfigRef.current = confirmed;
      draftRef.current = confirmed;
      setDraft(confirmed);
      setLoadedRevision(saved.revision);
      toast.show("Saved dreaming model settings", { variant: "success" });
    } catch (error) {
      if (syncedHostRef.current !== capturedHost) return;
      const message = getErrorMessage(error);
      if (isConflictError(error)) {
        setIsConflict(true);
        setSaveError(
          "Conflict: dreaming settings changed since you loaded them. Reload to sync the latest settings before saving.",
        );
      } else {
        setSaveError(message);
      }
      toast.error(message);
    }
  }

  return (
    <SettingsSection title="Dreaming Model">
      <SettingsCard>
        {settingsQuery.isLoading ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
              Loading dreaming settings...
            </Text>
          </View>
        ) : settingsQuery.error ? (
          <View style={styles.bannerWrap}>
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              Could not load dreaming settings: {getErrorMessage(settingsQuery.error)}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void settingsQuery.refetch()}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.btnText, { color: theme.colors.foreground }]}>
                Retry
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <SettingsSelect
              label="Model"
              hint="Used when consolidating memory and archiving old decisions."
              value={draft.mode}
              options={DREAM_MODE_OPTIONS}
              disabled={busy}
              onValueChange={handleModeChange}
            />

            {draft.mode === "profile" ? (
              <SettingsSelect
                label="Paseo Agent Profile"
                hint={
                  profilesQuery.data && profilesQuery.data.length === 0
                    ? "No Agent Profiles configured on this host."
                    : undefined
                }
                value={draft.profileId || EMPTY_VALUE}
                options={profileOptions}
                disabled={busy}
                onValueChange={(nextId) => {
                  setSaveError(null);
                  setIsConflict(false);
                  setDraft({
                    mode: "profile",
                    profileId: nextId === EMPTY_VALUE ? "" : nextId,
                  });
                }}
              />
            ) : draft.mode === "custom" ? (
              <>
                <SettingsSelect
                  label="Provider"
                  hint={
                    providersQuery.data && providersQuery.data.length === 0
                      ? "No available providers found on this host. Configure a provider in Paseo settings first."
                      : undefined
                  }
                  value={draft.provider || EMPTY_VALUE}
                  options={providerOptions}
                  disabled={busy}
                  onValueChange={(nextProvider) => {
                    setSaveError(null);
                    setIsConflict(false);
                    const provider =
                      nextProvider === EMPTY_VALUE ? "" : nextProvider;
                    setDraft({
                      mode: "custom",
                      provider,
                      model: "",
                    });
                  }}
                />
                {draft.provider ? (
                  <SettingsSelect
                    label="Model"
                    value={draft.model || EMPTY_VALUE}
                    options={modelOptions}
                    disabled={busy}
                    onValueChange={(nextModel) => {
                      setSaveError(null);
                      setIsConflict(false);
                      setDraft({
                        mode: "custom",
                        provider: draft.provider,
                        model: nextModel === EMPTY_VALUE ? "" : nextModel,
                      });
                    }}
                  />
                ) : null}
              </>
            ) : null}

            {saveError ? (
              <View
                style={[
                  styles.errorBanner,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Icon
                  name="AlertTriangle"
                  size={14}
                  color={theme.colors.statusDanger}
                />
                <Text
                  style={[styles.errorText, { color: theme.colors.statusDanger }]}
                >
                  {saveError}
                </Text>
                {isConflict ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void handleReload()}
                    style={[
                      styles.secondaryBtn,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[styles.btnText, { color: theme.colors.foreground }]}
                    >
                      Reload
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}

            {isDirty || saveError ? (
              <View
                style={[
                  styles.footerRow,
                  compact ? styles.footerCompact : styles.footerWide,
                  { borderTopColor: theme.colors.border },
                ]}
              >
                {isDirty ? (
                  <Text
                    style={[styles.hintText, { color: theme.colors.foregroundMuted }]}
                  >
                    Unsaved changes
                  </Text>
                ) : (
                  <View />
                )}
                <View style={styles.footerActions}>
                  {isDirty ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      onPress={handleReset}
                      style={[
                        styles.secondaryBtn,
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[styles.btnText, { color: theme.colors.foreground }]}
                      >
                        Reset
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    disabled={!isDirty || busy}
                    onPress={() => void handleSave()}
                    style={[
                      styles.saveBtn,
                      {
                        backgroundColor: theme.colors.accent,
                        opacity: !isDirty || busy ? 0.55 : 1,
                      },
                    ]}
                  >
                    {busy ? (
                      <ActivityIndicator
                        size="small"
                        color={theme.colors.accentForeground}
                      />
                    ) : (
                      <Icon
                        name="Check"
                        size={14}
                        color={theme.colors.accentForeground}
                      />
                    )}
                    <Text
                      style={[
                        styles.btnText,
                        { color: theme.colors.accentForeground },
                      ]}
                    >
                      Save
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : null}
          </>
        )}
      </SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create({
  loadingRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 14,
  },
  bannerWrap: {
    padding: 14,
    gap: 8,
  },
  errorBanner: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    marginHorizontal: 14,
    marginBottom: 10,
    padding: 10,
  },
  errorText: {
    flex: 1,
    minWidth: 160,
    fontSize: 12,
  },
  footerRow: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 10,
  },
  footerCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  footerWide: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  footerActions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
  },
  hintText: {
    fontSize: 12,
  },
  secondaryBtn: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  saveBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 7,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  btnText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
