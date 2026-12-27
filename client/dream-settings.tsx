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
  EMPTY_SELECT_VALUE,
  ensureOptionPresent,
  formatAgentProfileOptionLabel,
  useAgentProfiles,
  useAvailableProviders,
  useProviderModels,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import {
  getErrorMessage,
  isConflictError,
  useDreamSettings,
  useSaveDreamSettings,
} from "./knowledge-data";
import { TeamLoadingBox } from "./team-ui";

type DraftDreamConfig =
  | { mode: "inherit" }
  | { mode: "profile"; profileId: string }
  | { mode: "custom"; provider: string; model: string };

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
  const { t } = useTeamTranslation();
  const toast = useToast();
  const settingsQuery = useDreamSettings(hostId, active);
  const saveMutation = useSaveDreamSettings();

  const dreamModeOptions = useMemo<
    readonly { label: string; value: DreamConfig["mode"] }[]
  >(
    () => [
      { label: t("dreamSettings.modeInherit"), value: "inherit" },
      { label: t("common.paseoAgentProfile"), value: "profile" },
      { label: t("common.customProviderModel"), value: "custom" },
    ],
    [t],
  );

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

  function syncDraft(
    config: DreamConfig | undefined,
    revision: string | null,
    clearError = true,
  ) {
    const next = toDraft(config);
    syncedConfigRef.current = next;
    draftRef.current = next;
    setDraft(next);
    setLoadedRevision(revision);
    if (clearError) setSaveError(null);
    setIsConflict(false);
  }

  // Reset cleanly on host switch and apply dirty-aware sync on server refetches.
  useEffect(() => {
    const hostChanged = syncedHostRef.current !== hostId;
    if (hostChanged) {
      syncedHostRef.current = hostId;
      syncDraft(settingsQuery.data?.config, settingsQuery.data?.revision ?? null);
      return;
    }
    if (!settingsQuery.data) return;
    const incoming = toDraft(settingsQuery.data.config);
    const hasUnsavedEdits = !dreamConfigsEqual(
      draftRef.current,
      syncedConfigRef.current,
    );
    if (!hasUnsavedEdits || dreamConfigsEqual(draftRef.current, incoming)) {
      syncDraft(settingsQuery.data.config, settingsQuery.data.revision, false);
    }
  }, [hostId, settingsQuery.data]);

  const profilesQuery = useAgentProfiles(
    active && draft.mode === "profile",
    hostId,
  );
  const providersQuery = useAvailableProviders(
    active && draft.mode === "custom",
    hostId,
  );
  const currentProfileId = draft.mode === "profile" ? draft.profileId : "";
  const customProvider = draft.mode === "custom" ? draft.provider : "";
  const customModel = draft.mode === "custom" ? draft.model : "";
  const modelsQuery = useProviderModels(
    customProvider,
    defaultCwd,
    active && draft.mode === "custom" && customProvider.trim().length > 0,
    hostId,
  );

  const profileOptions = useMemo(() => {
    const list = [
      {
        label: profilesQuery.isLoading
          ? t("common.loadingProfiles")
          : t("common.selectProfile"),
        value: EMPTY_SELECT_VALUE,
      },
      ...(profilesQuery.data ?? []).map((profile) => ({
        label: formatAgentProfileOptionLabel(profile),
        value: profile.id,
      })),
    ];
    return ensureOptionPresent(list, currentProfileId, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [currentProfileId, profilesQuery.data, profilesQuery.isLoading, t]);

  const providerOptions = useMemo(() => {
    const list = [
      {
        label: providersQuery.isLoading
          ? t("common.loadingProviders")
          : t("common.selectProvider"),
        value: EMPTY_SELECT_VALUE,
      },
      ...(providersQuery.data ?? []).map((provider) => ({
        label: provider,
        value: provider,
      })),
    ];
    return ensureOptionPresent(list, customProvider, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [customProvider, providersQuery.data, providersQuery.isLoading, t]);

  const modelOptions = useMemo(() => {
    const list = [
      {
        label: modelsQuery.isLoading
          ? t("common.loadingModels")
          : t("common.providerDefault"),
        value: EMPTY_SELECT_VALUE,
      },
      ...(modelsQuery.data ?? []).map((model) => ({
        label: model.label,
        value: model.id,
      })),
    ];
    return ensureOptionPresent(list, customModel, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [customModel, modelsQuery.data, modelsQuery.isLoading, t]);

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
    syncDraft(settingsQuery.data?.config, settingsQuery.data?.revision ?? null);
  }

  async function handleReload() {
    const capturedHost = hostId;
    setSaveError(null);
    setIsConflict(false);
    const result = await settingsQuery.refetch();
    if (syncedHostRef.current !== capturedHost) return;
    if (result.data) {
      syncDraft(result.data.config, result.data.revision, false);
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
        setSaveError(t("dreamSettings.selectProfileError"));
        return;
      }
      payload = { mode: "profile", profileId };
    } else {
      const provider = draft.provider.trim();
      if (!provider) {
        setSaveError(t("dreamSettings.selectProviderError"));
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
      syncDraft(saved.config, saved.revision, false);
      toast.show(t("dreamSettings.savedToast"), { variant: "success" });
    } catch (error) {
      if (syncedHostRef.current !== capturedHost) return;
      const message = getErrorMessage(error);
      if (isConflictError(error)) {
        setIsConflict(true);
        setSaveError(t("dreamSettings.conflictError"));
      } else {
        setSaveError(message);
      }
      toast.error(message);
    }
  }

  return (
    <SettingsSection title={t("dreamSettings.sectionTitle")}>
      <SettingsCard>
        {settingsQuery.isLoading ? (
          <View style={styles.loadingRow}>
            <TeamLoadingBox theme={theme} label={t("dreamSettings.loading")} inline />
          </View>
        ) : settingsQuery.error ? (
          <View style={styles.bannerWrap}>
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              {t("dreamSettings.loadError", {
                error: getErrorMessage(settingsQuery.error),
              })}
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
                {t("common.retry")}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <SettingsSelect
              label={t("common.model")}
              hint={t("dreamSettings.modelHint")}
              value={draft.mode}
              options={dreamModeOptions}
              disabled={busy}
              onValueChange={handleModeChange}
            />

            {draft.mode === "profile" ? (
              <SettingsSelect
                label={t("common.paseoAgentProfile")}
                hint={
                  profilesQuery.data && profilesQuery.data.length === 0
                    ? t("dreamSettings.noProfilesHint")
                    : undefined
                }
                value={draft.profileId || EMPTY_SELECT_VALUE}
                options={profileOptions}
                disabled={busy}
                onValueChange={(nextId) => {
                  setSaveError(null);
                  setIsConflict(false);
                  setDraft({
                    mode: "profile",
                    profileId: nextId === EMPTY_SELECT_VALUE ? "" : nextId,
                  });
                }}
              />
            ) : draft.mode === "custom" ? (
              <>
                <SettingsSelect
                  label={t("common.provider")}
                  hint={
                    providersQuery.data && providersQuery.data.length === 0
                      ? t("common.noProvidersHint")
                      : undefined
                  }
                  value={draft.provider || EMPTY_SELECT_VALUE}
                  options={providerOptions}
                  disabled={busy}
                  onValueChange={(nextProvider) => {
                    setSaveError(null);
                    setIsConflict(false);
                    const provider =
                      nextProvider === EMPTY_SELECT_VALUE ? "" : nextProvider;
                    setDraft({
                      mode: "custom",
                      provider,
                      model: "",
                    });
                  }}
                />
                {draft.provider ? (
                  <SettingsSelect
                    label={t("common.model")}
                    value={draft.model || EMPTY_SELECT_VALUE}
                    options={modelOptions}
                    disabled={busy}
                    onValueChange={(nextModel) => {
                      setSaveError(null);
                      setIsConflict(false);
                      setDraft({
                        mode: "custom",
                        provider: draft.provider,
                        model: nextModel === EMPTY_SELECT_VALUE ? "" : nextModel,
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
                      {t("common.reload")}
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
                    {t("common.unsavedChanges")}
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
                        {t("common.reset")}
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
                      {t("common.save")}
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
