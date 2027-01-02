import type { PluginTheme } from "@getpaseo/plugin";
import {
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import type { DreamConfig } from "../shared/types";
import { FactoryButton, FactoryErrorBanner, FactoryLoadingBox } from "./factory-ui";
import {
  buildSelectOptions,
  EMPTY_SELECT_VALUE,
  formatAgentProfileOptionLabel,
  useAgentProfiles,
  useAvailableProviders,
  useProviderModels,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";
import {
  getErrorMessage,
  isConflictError,
  useDreamSettings,
  useSaveDreamSettings,
} from "./knowledge-data";

type DraftDreamConfig =
  | { mode: "inherit" }
  | { mode: "profile"; profileId: string }
  | { mode: "custom"; provider: string; model: string };

function dreamConfigsEqual(a: DraftDreamConfig, b: DraftDreamConfig): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === "profile" && b.mode === "profile") {
    return a.profileId.trim() === b.profileId.trim();
  }
  if (a.mode === "custom" && b.mode === "custom") {
    return a.provider.trim() === b.provider.trim() && a.model.trim() === b.model.trim();
  }
  return true;
}

function toDraft(config: DreamConfig | undefined): DraftDreamConfig {
  if (!config || config.mode === "inherit") return { mode: "inherit" };
  return config.mode === "profile"
    ? { mode: "profile", profileId: config.profileId }
    : { mode: "custom", provider: config.provider, model: config.model };
}

const fromSelectValue = (value: string) => (value === EMPTY_SELECT_VALUE ? "" : value);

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
  const { t } = useFactoryTranslation();
  const toast = useToast();
  const settingsQuery = useDreamSettings(hostId, active);
  const saveMutation = useSaveDreamSettings();

  const dreamModeOptions = useMemo<readonly { label: string; value: DreamConfig["mode"] }[]>(
    () => [
      { label: t("dreamSettings.modeInherit"), value: "inherit" },
      { label: t("common.paseoAgentProfile"), value: "profile" },
      { label: t("common.customProviderModel"), value: "custom" },
    ],
    [t],
  );
  const formatSaved = useMemo(
    () => (value: string) => t("common.savedSuffix", { value }),
    [t],
  );

  const [draft, setDraft] = useState<DraftDreamConfig>(() => toDraft(settingsQuery.data?.config));
  const [loadedRevision, setLoadedRevision] = useState<string | null>(
    () => settingsQuery.data?.revision ?? null,
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [isConflict, setIsConflict] = useState(false);

  const syncedHostRef = useRef(hostId);
  const syncedConfigRef = useRef<DraftDreamConfig>(toDraft(settingsQuery.data?.config));
  const draftRef = useRef<DraftDreamConfig>(draft);
  draftRef.current = draft;

  function syncDraft(config: DreamConfig | undefined, revision: string | null, clearError = true) {
    const next = toDraft(config);
    syncedConfigRef.current = next;
    draftRef.current = next;
    setDraft(next);
    setLoadedRevision(revision);
    if (clearError) setSaveError(null);
    setIsConflict(false);
  }

  function updateDraft(next: DraftDreamConfig) {
    setSaveError(null);
    setIsConflict(false);
    setDraft(next);
  }

  useEffect(() => {
    if (syncedHostRef.current !== hostId) {
      syncedHostRef.current = hostId;
      syncDraft(settingsQuery.data?.config, settingsQuery.data?.revision ?? null);
      return;
    }
    if (!settingsQuery.data) return;
    const incoming = toDraft(settingsQuery.data.config);
    const hasUnsavedEdits = !dreamConfigsEqual(draftRef.current, syncedConfigRef.current);
    if (!hasUnsavedEdits || dreamConfigsEqual(draftRef.current, incoming)) {
      syncDraft(settingsQuery.data.config, settingsQuery.data.revision, false);
    }
  }, [hostId, settingsQuery.data]);

  const currentProfileId = draft.mode === "profile" ? draft.profileId : "";
  const customProvider = draft.mode === "custom" ? draft.provider : "";
  const customModel = draft.mode === "custom" ? draft.model : "";

  const profilesQuery = useAgentProfiles(active && draft.mode === "profile", hostId);
  const providersQuery = useAvailableProviders(active && draft.mode === "custom", hostId);
  const modelsQuery = useProviderModels(
    customProvider,
    defaultCwd,
    active && draft.mode === "custom" && customProvider.trim().length > 0,
    hostId,
  );

  const profileOptions = useMemo(
    () =>
      buildSelectOptions(
        (profilesQuery.data ?? []).map((p) => ({ label: formatAgentProfileOptionLabel(p), value: p.id })),
        currentProfileId,
        t(profilesQuery.isLoading ? "common.loadingProfiles" : "common.selectProfile"),
        formatSaved,
      ),
    [currentProfileId, profilesQuery.data, profilesQuery.isLoading, t, formatSaved],
  );
  const providerOptions = useMemo(
    () =>
      buildSelectOptions(
        (providersQuery.data ?? []).map((p) => ({ label: p, value: p })),
        customProvider,
        t(providersQuery.isLoading ? "common.loadingProviders" : "common.selectProvider"),
        formatSaved,
      ),
    [customProvider, providersQuery.data, providersQuery.isLoading, t, formatSaved],
  );
  const modelOptions = useMemo(
    () =>
      buildSelectOptions(
        (modelsQuery.data ?? []).map((m) => ({ label: m.label, value: m.id })),
        customModel,
        t(modelsQuery.isLoading ? "common.loadingModels" : "common.providerDefault"),
        formatSaved,
      ),
    [customModel, modelsQuery.data, modelsQuery.isLoading, t, formatSaved],
  );

  const isDirty =
    !settingsQuery.isLoading && !dreamConfigsEqual(draft, toDraft(settingsQuery.data?.config));
  const busy = saveMutation.isPending;

  function handleModeChange(nextMode: DreamConfig["mode"]) {
    if (nextMode === "inherit") updateDraft({ mode: "inherit" });
    else if (nextMode === "profile") updateDraft({ mode: "profile", profileId: currentProfileId });
    else updateDraft({ mode: "custom", provider: customProvider, model: customModel });
  }

  async function handleReload() {
    const capturedHost = hostId;
    setSaveError(null);
    setIsConflict(false);
    const result = await settingsQuery.refetch();
    if (syncedHostRef.current === capturedHost && result.data) {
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
          <View style={styles.padded}>
            <FactoryLoadingBox theme={theme} label={t("dreamSettings.loading")} inline />
          </View>
        ) : settingsQuery.error ? (
          <View style={styles.padded}>
            <FactoryErrorBanner
              theme={theme}
              message={t("dreamSettings.loadError", { error: getErrorMessage(settingsQuery.error) })}
              actionLabel={t("common.retry")}
              onAction={() => void settingsQuery.refetch()}
            />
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
                hint={profilesQuery.data?.length === 0 ? t("dreamSettings.noProfilesHint") : undefined}
                value={draft.profileId || EMPTY_SELECT_VALUE}
                options={profileOptions}
                disabled={busy}
                onValueChange={(nextId) =>
                  updateDraft({ mode: "profile", profileId: fromSelectValue(nextId) })
                }
              />
            ) : draft.mode === "custom" ? (
              <>
                <SettingsSelect
                  label={t("common.provider")}
                  hint={providersQuery.data?.length === 0 ? t("common.noProvidersHint") : undefined}
                  value={draft.provider || EMPTY_SELECT_VALUE}
                  options={providerOptions}
                  disabled={busy}
                  onValueChange={(nextProvider) =>
                    updateDraft({ mode: "custom", provider: fromSelectValue(nextProvider), model: "" })
                  }
                />
                {draft.provider ? (
                  <SettingsSelect
                    label={t("common.model")}
                    value={draft.model || EMPTY_SELECT_VALUE}
                    options={modelOptions}
                    disabled={busy}
                    onValueChange={(nextModel) =>
                      updateDraft({
                        mode: "custom",
                        provider: draft.provider,
                        model: fromSelectValue(nextModel),
                      })
                    }
                  />
                ) : null}
              </>
            ) : null}

            {saveError ? (
              <View style={styles.bannerWrap}>
                <FactoryErrorBanner
                  theme={theme}
                  icon="AlertTriangle"
                  message={saveError}
                  actionLabel={isConflict ? t("common.reload") : undefined}
                  onAction={isConflict ? () => void handleReload() : undefined}
                />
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
                  <Text style={[styles.hintText, { color: theme.colors.foregroundMuted }]}>
                    {t("common.unsavedChanges")}
                  </Text>
                ) : (
                  <View />
                )}
                <View style={styles.footerActions}>
                  {isDirty ? (
                    <FactoryButton
                      theme={theme}
                      label={t("common.reset")}
                      variant="surface"
                      size="sm"
                      disabled={busy}
                      onPress={() =>
                        syncDraft(settingsQuery.data?.config, settingsQuery.data?.revision ?? null)
                      }
                    />
                  ) : null}
                  <FactoryButton
                    theme={theme}
                    label={t("common.save")}
                    icon="Check"
                    variant="primary"
                    size="sm"
                    loading={busy}
                    disabled={!isDirty || busy}
                    onPress={() => void handleSave()}
                  />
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
  padded: { padding: 14 },
  bannerWrap: { paddingHorizontal: 14, paddingBottom: 10 },
  footerRow: { borderTopWidth: 1, paddingHorizontal: 14, paddingVertical: 12, gap: 10 },
  footerCompact: { flexDirection: "column", alignItems: "stretch" },
  footerWide: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  footerActions: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8 },
  hintText: { fontSize: 12 },
});
