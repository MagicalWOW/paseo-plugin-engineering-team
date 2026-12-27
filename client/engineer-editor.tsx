import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  ENGINEER_SLUG_REGEX,
  type EngineerConfig,
  isGlobalMemoryEnabled,
  isGlobalSkillsEnabled,
  type KnowledgeTarget,
  type ModelConfigMode,
  normalizeGuilds,
  type ProviderOptionValue,
  slugify,
} from "../shared/types";
import {
  EMPTY_SELECT_VALUE,
  ensureOptionPresent,
  formatAgentProfileOptionLabel,
  getErrorMessage,
  useAgentProfiles,
  useAvailableProviders,
  useProviderControls,
  useProviderModels,
  useProviderModes,
  useSaveEngineer,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import { KnowledgeManagerDialog } from "./knowledge-manager";
import { DiscardConfirmation, TeamDialog } from "./team-dialog";
import { CollapsibleSectionHeader } from "./team-ui";

export interface EngineerEditorModalProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  engineer: EngineerConfig | null;
  initialDraft?: EngineerConfig | null;
  existingGuilds: readonly string[];
  existingSlugs: readonly string[];
  hostId: string;
  theme: PluginTheme;
  compact: boolean;
  platform: PluginHostProps["layout"]["platform"];
  defaultCwd?: string;
}

function createEmptyEngineer(): EngineerConfig {
  return {
    slug: "",
    name: "",
    guilds: [],
    goal: "",
    jobDescription: "",
    successCriteria: "",
    whenToCall: "",
    whatNotToDo: "",
    modelConfigMode: "custom",
    agentProfileId: "",
    provider: "",
    model: "",
    modeId: "",
    thinkingOptionId: "",
    providerOptions: {},
  };
}

function cloneEngineerDraft(
  source: EngineerConfig | null | undefined,
): EngineerConfig {
  if (!source) {
    return createEmptyEngineer();
  }
  return {
    ...source,
    successCriteria: source.successCriteria ?? "",
    guilds: [...source.guilds],
    providerOptions: { ...source.providerOptions },
  };
}

function providerOptionsEqual(
  left: Record<string, ProviderOptionValue>,
  right: Record<string, ProviderOptionValue>,
): boolean {
  const leftEntries = Object.entries(left).filter(
    ([, value]) => value !== undefined,
  );
  const rightEntries = Object.entries(right).filter(
    ([, value]) => value !== undefined,
  );
  if (leftEntries.length !== rightEntries.length) return false;
  for (const [key, value] of leftEntries) {
    if (
      !Object.prototype.hasOwnProperty.call(right, key) ||
      right[key] !== value
    ) {
      return false;
    }
  }
  return true;
}

export function isEngineerDraftDirty(
  draft: EngineerConfig,
  initialDraft: EngineerConfig,
  guildInput = "",
): boolean {
  if (guildInput.trim().length > 0) return true;
  if (draft.name !== initialDraft.name) return true;
  if (draft.slug !== initialDraft.slug) return true;
  if (draft.goal !== initialDraft.goal) return true;
  if (draft.jobDescription !== initialDraft.jobDescription) return true;
  if ((draft.successCriteria ?? "") !== (initialDraft.successCriteria ?? "")) {
    return true;
  }
  if (draft.whenToCall !== initialDraft.whenToCall) return true;
  if (draft.whatNotToDo !== initialDraft.whatNotToDo) return true;
  if (draft.modelConfigMode !== initialDraft.modelConfigMode) return true;
  if (draft.modelConfigMode === "profile") {
    if (draft.agentProfileId !== initialDraft.agentProfileId) return true;
  } else {
    if (draft.provider !== initialDraft.provider) return true;
    if (draft.model !== initialDraft.model) return true;
    if (draft.modeId !== initialDraft.modeId) return true;
    if (draft.thinkingOptionId !== initialDraft.thinkingOptionId) return true;
    if (
      !providerOptionsEqual(draft.providerOptions, initialDraft.providerOptions)
    ) {
      return true;
    }
  }
  if (isGlobalMemoryEnabled(draft) !== isGlobalMemoryEnabled(initialDraft)) {
    return true;
  }
  if (isGlobalSkillsEnabled(draft) !== isGlobalSkillsEnabled(initialDraft)) {
    return true;
  }

  if (draft.guilds === initialDraft.guilds) {
    return false;
  }
  const draftGuilds = normalizeGuilds(draft.guilds);
  const initialGuilds = normalizeGuilds(initialDraft.guilds);
  if (draftGuilds.length !== initialGuilds.length) return true;
  for (let i = 0; i < draftGuilds.length; i++) {
    if (draftGuilds[i] !== initialGuilds[i]) return true;
  }

  return false;
}

export function EngineerEditorModal({
  open,
  onOpenChange,
  engineer,
  initialDraft = null,
  existingGuilds,
  existingSlugs,
  hostId,
  theme,
  compact,
  platform,
  defaultCwd,
}: EngineerEditorModalProps) {
  const { t } = useTeamTranslation();
  const toast = useToast();
  const saveMutation = useSaveEngineer();

  const modelConfigModeOptions = useMemo<
    readonly { label: string; value: ModelConfigMode }[]
  >(
    () => [
      { label: t("common.paseoAgentProfile"), value: "profile" },
      { label: t("common.customProviderModel"), value: "custom" },
    ],
    [t],
  );

  const isEditing = engineer !== null;
  const isDuplicating = !isEditing && initialDraft !== null;
  const [openingDraft, setOpeningDraft] = useState<EngineerConfig>(() =>
    cloneEngineerDraft(engineer ?? initialDraft),
  );
  const [draft, setDraft] = useState<EngineerConfig>(() =>
    cloneEngineerDraft(engineer ?? initialDraft),
  );
  const [slugTouched, setSlugTouched] = useState(isEditing);
  const [guildInput, setGuildInput] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const [knowledgeSectionExpanded, setKnowledgeSectionExpanded] = useState(false);

  useEffect(() => {
    setConfirmingDiscard(false);
    setKnowledgeOpen(false);
    setKnowledgeSectionExpanded(false);
    if (!open) return;
    const seed = cloneEngineerDraft(engineer ?? initialDraft);
    setOpeningDraft(seed);
    setDraft(cloneEngineerDraft(seed));
    setSlugTouched(engineer !== null);
    setGuildInput("");
    setValidationError(null);
  }, [open, engineer, initialDraft]);

  const profilesQuery = useAgentProfiles(
    open && draft.modelConfigMode === "profile",
    hostId,
  );
  const providersQuery = useAvailableProviders(
    open && draft.modelConfigMode === "custom",
    hostId,
  );
  const modelsQuery = useProviderModels(
    draft.provider,
    defaultCwd,
    open && draft.modelConfigMode === "custom",
    hostId,
  );
  const modesQuery = useProviderModes(
    draft.provider,
    defaultCwd,
    open && draft.modelConfigMode === "custom",
    hostId,
  );
  const controlsQuery = useProviderControls(
    draft.provider,
    draft.model,
    draft.modeId,
    draft.thinkingOptionId,
    draft.providerOptions,
    defaultCwd,
    open && draft.modelConfigMode === "custom",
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
    return ensureOptionPresent(list, draft.agentProfileId, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [profilesQuery.data, profilesQuery.isLoading, draft.agentProfileId, t]);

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
    return ensureOptionPresent(list, draft.provider, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [providersQuery.data, providersQuery.isLoading, draft.provider, t]);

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
    return ensureOptionPresent(list, draft.model, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [modelsQuery.data, modelsQuery.isLoading, draft.model, t]);

  const modeOptions = useMemo(() => {
    const list = [
      {
        label: modesQuery.isLoading
          ? t("common.loadingModes")
          : t("common.providerDefault"),
        value: EMPTY_SELECT_VALUE,
      },
      ...(modesQuery.data ?? []).map((mode) => ({
        label: mode.label,
        value: mode.id,
      })),
    ];
    return ensureOptionPresent(list, draft.modeId, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [modesQuery.data, modesQuery.isLoading, draft.modeId, t]);

  const selectedModel = useMemo(
    () => (modelsQuery.data ?? []).find((entry) => entry.id === draft.model) ?? null,
    [modelsQuery.data, draft.model],
  );

  const thinkingOptions = useMemo(() => {
    const list = [
      { label: t("common.modelDefault"), value: EMPTY_SELECT_VALUE },
      ...(selectedModel?.thinkingOptions ?? []).map((opt) => ({
        label: opt.label,
        value: opt.id,
      })),
    ];
    return ensureOptionPresent(list, draft.thinkingOptionId, (value) =>
      t("common.savedSuffix", { value }),
    );
  }, [selectedModel, draft.thinkingOptionId, t]);

  const controlSelectOptionsByKey = useMemo(() => {
    const map = new Map<string, { label: string; value: string }[]>();
    const controls = controlsQuery.data?.controls;
    if (!controls?.length) return map;
    const defaultLabel = t("common.providerDefault");
    for (const control of controls) {
      if (control.type !== "select") continue;
      const rawStored = draft.providerOptions[control.key];
      const currentSelect =
        typeof rawStored === "string" && rawStored.length > 0 ? rawStored : "";
      map.set(
        control.key,
        ensureOptionPresent(
          [
            { label: defaultLabel, value: EMPTY_SELECT_VALUE },
            ...control.choices.map((choice) => ({
              label: choice.label,
              value: choice.value,
            })),
          ],
          currentSelect,
          (value) => t("common.savedSuffix", { value }),
        ),
      );
    }
    return map;
  }, [controlsQuery.data?.controls, draft.providerOptions, t]);

  const suggestedGuilds = useMemo(() => {
    const assignedKeys = new Set(draft.guilds.map((g) => slugify(g)));
    return existingGuilds.filter((guild) => {
      const key = slugify(guild);
      return key.length > 0 && !assignedKeys.has(key);
    });
  }, [draft.guilds, existingGuilds]);

  function handleNameChange(name: string) {
    setValidationError(null);
    setDraft((prev) => ({
      ...prev,
      name,
      slug: !slugTouched ? slugify(name) : prev.slug,
    }));
  }

  function handleSlugChange(raw: string) {
    setValidationError(null);
    setSlugTouched(true);
    setDraft((prev) => ({
      ...prev,
      slug: raw.toLowerCase().replace(/\s+/g, "-"),
    }));
  }

  function addGuildsFromText(raw: string) {
    const parts = raw
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setDraft((prev) => ({
      ...prev,
      guilds: normalizeGuilds([...prev.guilds, ...parts]),
    }));
    setGuildInput("");
  }

  function removeGuild(guildToRemove: string) {
    const removeKey = slugify(guildToRemove);
    setDraft((prev) => ({
      ...prev,
      guilds: prev.guilds.filter((guild) => slugify(guild) !== removeKey),
    }));
  }

  function setProviderOption(key: string, value: ProviderOptionValue | undefined) {
    setDraft((prev) => {
      const next = { ...prev.providerOptions };
      if (value === undefined) {
        delete next[key];
      } else {
        next[key] = value;
      }
      return { ...prev, providerOptions: next };
    });
  }

  async function handleSave() {
    if (saveMutation.isPending) return;
    const name = draft.name.trim();
    const slug = slugify(draft.slug || name);

    if (!name) {
      setValidationError(t("engineerEditor.nameRequired"));
      setConfirmingDiscard(false);
      return;
    }
    if (!slug || !ENGINEER_SLUG_REGEX.test(slug)) {
      setValidationError(t("engineerEditor.invalidSlug"));
      setConfirmingDiscard(false);
      return;
    }

    const previousSlug = engineer?.slug;
    const slugChanged = !previousSlug || previousSlug !== slug;
    if (slugChanged && existingSlugs.includes(slug)) {
      setValidationError(t("engineerEditor.duplicateSlug", { slug }));
      setConfirmingDiscard(false);
      return;
    }

    const pendingGuilds = guildInput
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);

    const payload: EngineerConfig = {
      ...draft,
      name,
      slug,
      guilds: normalizeGuilds([...draft.guilds, ...pendingGuilds]),
      goal: draft.goal.trim(),
      jobDescription: draft.jobDescription.trim(),
      successCriteria: draft.successCriteria.trim(),
      whenToCall: draft.whenToCall.trim(),
      whatNotToDo: draft.whatNotToDo.trim(),
      agentProfileId: draft.modelConfigMode === "profile" ? draft.agentProfileId.trim() : "",
      provider: draft.modelConfigMode === "custom" ? draft.provider.trim() : "",
      model: draft.modelConfigMode === "custom" ? draft.model.trim() : "",
      modeId: draft.modelConfigMode === "custom" ? draft.modeId.trim() : "",
      thinkingOptionId:
        draft.modelConfigMode === "custom" ? draft.thinkingOptionId.trim() : "",
      providerOptions: draft.modelConfigMode === "custom" ? draft.providerOptions : {},
    };

    try {
      setValidationError(null);
      await saveMutation.mutateAsync({
        engineer: payload,
        ...(previousSlug && previousSlug !== slug ? { previousSlug } : {}),
      });
      setConfirmingDiscard(false);
      toast.show(
        isEditing
          ? t("engineerEditor.savedToast", { name: payload.name })
          : t("engineerEditor.createdToast", { name: payload.name }),
        {
          variant: "success",
        },
      );
      onOpenChange(false);
    } catch (error) {
      const message = getErrorMessage(error);
      setValidationError(message);
      setConfirmingDiscard(false);
      toast.error(message);
    }
  }

  const busy = saveMutation.isPending;
  const hasGuildInput = guildInput.trim().length > 0;
  const isDirty = useMemo(
    () => isEngineerDraftDirty(draft, openingDraft, guildInput),
    [draft, openingDraft, guildInput],
  );

  useEffect(() => {
    if (!isDirty && confirmingDiscard) {
      setConfirmingDiscard(false);
    }
  }, [isDirty, confirmingDiscard]);

  function handleRequestClose() {
    if (!open || knowledgeOpen || busy) {
      return;
    }
    if (confirmingDiscard) {
      setConfirmingDiscard(false);
      return;
    }
    if (isDirty) {
      setConfirmingDiscard(true);
      return;
    }
    onOpenChange(false);
  }

  const themedInputStyle = [
    styles.textInput,
    {
      backgroundColor: theme.colors.surface0,
      borderColor: theme.colors.border,
      color: theme.colors.foreground,
    },
  ];

  const themedMultilineStyle = [...themedInputStyle, styles.multilineInput];

  const footerNode = (
    <View style={styles.footerActions}>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={handleRequestClose}
        style={[
          styles.cancelButton,
          { backgroundColor: theme.colors.surface2 },
        ]}
      >
        <Text style={[styles.footerButtonText, { color: theme.colors.foreground }]}>
          {t("common.cancel")}
        </Text>
      </Pressable>

      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={() => void handleSave()}
        style={[
          styles.saveButton,
          {
            backgroundColor: theme.colors.accent,
            opacity: busy ? 0.7 : 1,
          },
        ]}
      >
        {saveMutation.isPending ? (
          <ActivityIndicator size="small" color={theme.colors.accentForeground} />
        ) : (
          <Icon name="Check" size={15} color={theme.colors.accentForeground} />
        )}
        <Text
          style={[
            styles.footerButtonText,
            { color: theme.colors.accentForeground },
          ]}
        >
          {isEditing ? t("common.saveChanges") : t("engineerEditor.createEngineer")}
        </Text>
      </Pressable>
    </View>
  );

  const discardConfirmationNode =
    confirmingDiscard && isDirty ? (
      <DiscardConfirmation
        message={t("engineerEditor.discardMessage")}
        theme={theme}
        compact={compact}
        busy={busy}
        saveLabel={isEditing ? t("dialog.saveAndClose") : t("dialog.createAndClose")}
        onKeepEditing={() => setConfirmingDiscard(false)}
        onDiscard={() => {
          setConfirmingDiscard(false);
          onOpenChange(false);
        }}
        onSave={() => void handleSave()}
      />
    ) : undefined;

  const globalKnowledgeTarget = useMemo<KnowledgeTarget | null>(
    () =>
      engineer ? { scope: "global", engineerSlug: engineer.slug } : null,
    [engineer],
  );

  const globalMemoryOn = isGlobalMemoryEnabled(draft);
  const globalSkillsOn = isGlobalSkillsEnabled(draft);
  const activeGlobalKnowledgeCount =
    (globalMemoryOn ? 1 : 0) + (globalSkillsOn ? 1 : 0);
  const globalKnowledgeSummaryLabel =
    activeGlobalKnowledgeCount === 2
      ? t("engineerEditor.summaryAllActive")
      : activeGlobalKnowledgeCount === 0
        ? t("engineerEditor.summaryOff")
        : t("engineerEditor.summaryPartial", { active: activeGlobalKnowledgeCount });
  const globalKnowledgeSummaryTone: "active" | "partial" | "off" =
    activeGlobalKnowledgeCount === 2
      ? "active"
      : activeGlobalKnowledgeCount === 0
        ? "off"
        : "partial";

  const hasUnsavedKnowledgeToggles =
    isEditing &&
    (globalMemoryOn !== isGlobalMemoryEnabled(engineer) ||
      globalSkillsOn !== isGlobalSkillsEnabled(engineer));

  const pendingToggleNotice = hasUnsavedKnowledgeToggles
    ? t("engineerEditor.pendingToggleNotice")
    : undefined;

  function setGlobalKnowledgeFlag(
    field: "globalMemoryEnabled" | "globalSkillsEnabled",
    nextVal: boolean,
  ) {
    setDraft((prev) => {
      const next = { ...prev };
      if (nextVal && engineer?.[field] === undefined) {
        delete next[field];
      } else {
        next[field] = nextVal;
      }
      return next;
    });
  }

  return (
    <>
      <TeamDialog
        title={
          isEditing
            ? t("engineerEditor.titleEdit", { name: engineer.name })
            : isDuplicating
              ? t("engineerEditor.titleDuplicate")
              : t("common.newEngineer")
        }
        icon={
          <Icon
            name={isDuplicating ? "Copy" : "Users"}
            size={18}
            color={theme.colors.foreground}
          />
        }
        open={open}
        suspended={knowledgeOpen}
        onRequestClose={handleRequestClose}
        theme={theme}
        compact={compact}
        platform={platform}
        footer={footerNode}
        confirmation={discardConfirmationNode}
      >
        {validationError ? (
          <View
            style={[
              styles.errorBanner,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.statusDanger,
              },
            ]}
          >
            <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
              {validationError}
            </Text>
          </View>
        ) : null}

        <SettingsSection title={t("engineerEditor.sectionIdentity")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.nameLabel")}
                </Text>
                <TextInput
                  value={draft.name}
                  onChangeText={handleNameChange}
                  placeholder={t("engineerEditor.namePlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!busy}
                  style={themedInputStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.handleLabel")}
                </Text>
                <View
                  style={[
                    styles.slugInputRow,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[styles.slugAtPrefix, { color: theme.colors.foregroundMuted }]}
                  >
                    @
                  </Text>
                  <TextInput
                    value={draft.slug}
                    onChangeText={handleSlugChange}
                    placeholder="frontend-architect"
                    placeholderTextColor={theme.colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    style={[styles.slugInput, { color: theme.colors.foreground }]}
                  />
                </View>
                <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                  {t("engineerEditor.handleHint", { slug: draft.slug || "slug" })}
                </Text>
              </View>
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("common.guilds")}>
          <SettingsCard>
            <View style={styles.guildsCardPadding}>
              <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                {t("engineerEditor.guildsHint")}
              </Text>

              {draft.guilds.length > 0 ? (
                <View style={styles.guildsChipsWrap}>
                  {draft.guilds.map((guild) => (
                    <View
                      key={guild}
                      style={[
                        styles.guildRemovableChip,
                        {
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Icon name="Tag" size={12} color={theme.colors.accent} />
                      <Text
                        style={[
                          styles.guildRemovableText,
                          { color: theme.colors.foreground },
                        ]}
                      >
                        {guild}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("engineerEditor.removeGuild", { guild })}
                        disabled={busy}
                        onPress={() => removeGuild(guild)}
                        style={styles.guildRemoveButton}
                      >
                        <Icon
                          name="X"
                          size={12}
                          color={theme.colors.foregroundMuted}
                        />
                      </Pressable>
                    </View>
                  ))}
                </View>
              ) : null}

              <View style={styles.guildInputRow}>
                <TextInput
                  value={guildInput}
                  onChangeText={setGuildInput}
                  onSubmitEditing={() => addGuildsFromText(guildInput)}
                  placeholder={t("engineerEditor.guildsPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!busy}
                  style={[...themedInputStyle, styles.flexOne]}
                />
                <Pressable
                  accessibilityRole="button"
                  disabled={busy || !hasGuildInput}
                  onPress={() => addGuildsFromText(guildInput)}
                  style={[
                    styles.addGuildButton,
                    {
                      backgroundColor: hasGuildInput
                        ? theme.colors.accent
                        : theme.colors.surface2,
                    },
                  ]}
                >
                  <Icon
                    name="Plus"
                    size={14}
                    color={
                      hasGuildInput
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.addGuildText,
                      {
                        color: hasGuildInput
                          ? theme.colors.accentForeground
                          : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {t("common.add")}
                  </Text>
                </Pressable>
              </View>

              {suggestedGuilds.length > 0 ? (
                <View style={styles.suggestedGuildsBlock}>
                  <Text
                    style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}
                  >
                    {t("engineerEditor.existingGuilds")}
                  </Text>
                  <View style={styles.suggestedGuildsWrap}>
                    {suggestedGuilds.map((guild) => (
                      <Pressable
                        key={guild}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => addGuildsFromText(guild)}
                        style={[
                          styles.suggestedGuildPill,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Icon
                          name="Plus"
                          size={11}
                          color={theme.colors.foregroundMuted}
                        />
                        <Text
                          style={[
                            styles.suggestedGuildText,
                            { color: theme.colors.foreground },
                          ]}
                        >
                          {guild}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("engineerEditor.sectionRoleGuidance")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.goalLabel")}
                </Text>
                <TextInput
                  value={draft.goal}
                  onChangeText={(goal) => setDraft((prev) => ({ ...prev, goal }))}
                  placeholder={t("engineerEditor.goalPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.jobDescriptionLabel")}
                </Text>
                <TextInput
                  value={draft.jobDescription}
                  onChangeText={(jobDescription) =>
                    setDraft((prev) => ({ ...prev, jobDescription }))
                  }
                  placeholder={t("engineerEditor.jobDescriptionPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={10}
                  editable={!busy}
                  style={[...themedMultilineStyle, styles.jobDescriptionInput]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.successCriteriaLabel")}
                </Text>
                <TextInput
                  value={draft.successCriteria}
                  onChangeText={(successCriteria) =>
                    setDraft((prev) => ({ ...prev, successCriteria }))
                  }
                  placeholder={t("engineerEditor.successCriteriaPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.whenToCallLabel")}
                </Text>
                <TextInput
                  value={draft.whenToCall}
                  onChangeText={(whenToCall) =>
                    setDraft((prev) => ({ ...prev, whenToCall }))
                  }
                  placeholder={t("engineerEditor.whenToCallPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  {t("engineerEditor.whatNotToDoLabel")}
                </Text>
                <TextInput
                  value={draft.whatNotToDo}
                  onChangeText={(whatNotToDo) =>
                    setDraft((prev) => ({ ...prev, whatNotToDo }))
                  }
                  placeholder={t("engineerEditor.whatNotToDoPlaceholder")}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("engineerEditor.sectionModelProvider")}>
          <SettingsCard>
            <SettingsSelect
              label={t("engineerEditor.configSource")}
              value={draft.modelConfigMode}
              options={modelConfigModeOptions}
              disabled={busy}
              onValueChange={(nextMode) => {
                setDraft((prev) => ({
                  ...prev,
                  modelConfigMode: nextMode,
                }));
              }}
            />

            {draft.modelConfigMode === "profile" ? (
              <SettingsSelect
                label={t("common.paseoAgentProfile")}
                hint={
                  profilesQuery.data && profilesQuery.data.length === 0
                    ? t("engineerEditor.noProfilesHint")
                    : undefined
                }
                value={draft.agentProfileId || EMPTY_SELECT_VALUE}
                options={profileOptions}
                disabled={busy}
                onValueChange={(nextId) => {
                  setDraft((prev) => ({
                    ...prev,
                    agentProfileId: nextId === EMPTY_SELECT_VALUE ? "" : nextId,
                  }));
                }}
              />
            ) : (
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
                    const provider = nextProvider === EMPTY_SELECT_VALUE ? "" : nextProvider;
                    setDraft((prev) => ({
                      ...prev,
                      provider,
                      model: "",
                      modeId: "",
                      thinkingOptionId: "",
                      providerOptions: {},
                    }));
                  }}
                />

                {draft.provider ? (
                  <SettingsSelect
                    label={t("common.model")}
                    value={draft.model || EMPTY_SELECT_VALUE}
                    options={modelOptions}
                    disabled={busy}
                    onValueChange={(nextModel) => {
                      setDraft((prev) => ({
                        ...prev,
                        model: nextModel === EMPTY_SELECT_VALUE ? "" : nextModel,
                        thinkingOptionId: "",
                      }));
                    }}
                  />
                ) : null}

                {draft.provider ? (
                  <SettingsSelect
                    label={t("common.mode")}
                    value={draft.modeId || EMPTY_SELECT_VALUE}
                    options={modeOptions}
                    disabled={busy}
                    onValueChange={(nextMode) => {
                      setDraft((prev) => ({
                        ...prev,
                        modeId: nextMode === EMPTY_SELECT_VALUE ? "" : nextMode,
                      }));
                    }}
                  />
                ) : null}

                {draft.provider &&
                (thinkingOptions.length > 1 || draft.thinkingOptionId.length > 0) ? (
                  <SettingsSelect
                    label={t("common.thinking")}
                    value={draft.thinkingOptionId || EMPTY_SELECT_VALUE}
                    options={thinkingOptions}
                    disabled={busy}
                    onValueChange={(nextThinking) => {
                      setDraft((prev) => ({
                        ...prev,
                        thinkingOptionId:
                          nextThinking === EMPTY_SELECT_VALUE ? "" : nextThinking,
                      }));
                    }}
                  />
                ) : null}

                {draft.provider && (controlsQuery.data?.controls.length ?? 0) > 0
                  ? controlsQuery.data!.controls.map((control) => {
                      const rawStored = draft.providerOptions[control.key];
                      const effective = controlsQuery.data?.effectiveOptions[control.key];

                      if (control.type === "toggle") {
                        const checked =
                          typeof rawStored === "boolean"
                            ? rawStored
                            : typeof effective === "boolean"
                              ? effective
                              : Boolean(control.defaultValue);
                        return (
                          <SettingsSwitch
                            key={control.key}
                            label={control.label}
                            hint={control.description}
                            value={checked}
                            disabled={busy}
                            onValueChange={(nextVal) =>
                              setProviderOption(control.key, nextVal)
                            }
                          />
                        );
                      }

                      const currentSelect =
                        typeof rawStored === "string" && rawStored.length > 0
                          ? rawStored
                          : EMPTY_SELECT_VALUE;
                      const selectOpts = controlSelectOptionsByKey.get(control.key) ?? [];

                      return (
                        <SettingsSelect
                          key={control.key}
                          label={control.label}
                          hint={control.description}
                          value={currentSelect}
                          options={selectOpts}
                          disabled={busy}
                          onValueChange={(nextVal) =>
                            setProviderOption(
                              control.key,
                              nextVal === EMPTY_SELECT_VALUE ? undefined : nextVal,
                            )
                          }
                        />
                      );
                    })
                  : null}
              </>
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("engineerEditor.sectionMemorySkills")}>
          <SettingsCard>
            <CollapsibleSectionHeader
              theme={theme}
              title={t("engineerEditor.globalMemorySkillsTitle")}
              summaryLabel={globalKnowledgeSummaryLabel}
              summaryTone={globalKnowledgeSummaryTone}
              quiet={activeGlobalKnowledgeCount === 2}
              expanded={knowledgeSectionExpanded}
              accessibilityLabel={t("engineerEditor.globalMemorySkillsA11y", {
                summary: globalKnowledgeSummaryLabel,
              })}
              onToggle={() => setKnowledgeSectionExpanded((prev) => !prev)}
            />

            {knowledgeSectionExpanded ? (
              <View
                style={[
                  styles.knowledgeDisclosureBody,
                  { borderTopColor: theme.colors.border },
                ]}
              >
                <SettingsSwitch
                  label={t("common.globalMemoryLabel")}
                  hint={t("engineerEditor.globalMemoryHint")}
                  value={globalMemoryOn}
                  disabled={busy}
                  onValueChange={(nextVal) =>
                    setGlobalKnowledgeFlag("globalMemoryEnabled", nextVal)
                  }
                />

                <SettingsSwitch
                  label={t("engineerEditor.globalSkillsLabel")}
                  hint={t("engineerEditor.globalSkillsHint")}
                  value={globalSkillsOn}
                  disabled={busy}
                  onValueChange={(nextVal) =>
                    setGlobalKnowledgeFlag("globalSkillsEnabled", nextVal)
                  }
                />

                {isEditing ? (
                  <SettingsAction
                    label={t("engineerEditor.globalKnowledgeFiles")}
                    hint={
                      hasUnsavedKnowledgeToggles
                        ? t("engineerEditor.globalKnowledgeHintUnsaved")
                        : t("engineerEditor.globalKnowledgeHint")
                    }
                    actionLabel={t("common.manageKnowledge")}
                    disabled={busy}
                    onPress={() => setKnowledgeOpen(true)}
                  />
                ) : (
                  <SettingsRow
                    label={t("engineerEditor.globalKnowledgeFiles")}
                    hint={t("common.saveFirstHint")}
                  />
                )}
              </View>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </TeamDialog>

      {isEditing && open && knowledgeOpen ? (
        <KnowledgeManagerDialog
          open
          onRequestClose={() => setKnowledgeOpen(false)}
          hostId={hostId}
          target={globalKnowledgeTarget}
          title={t("engineerEditor.knowledgeDialogTitle", { name: engineer.name })}
          subtitle={t("engineerEditor.knowledgeDialogSubtitle", { slug: engineer.slug })}
          pendingToggleNotice={pendingToggleNotice}
          theme={theme}
          compact={compact}
          platform={platform}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  errorBanner: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
  },
  errorText: {
    fontSize: 13,
  },
  cardPadding: {
    padding: 14,
    gap: 14,
  },
  guildsCardPadding: {
    padding: 14,
    gap: 12,
  },
  fieldGroup: {
    gap: 6,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: "600",
  },
  fieldHint: {
    fontSize: 12,
  },
  textInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  multilineInput: {
    minHeight: 74,
    textAlignVertical: "top",
  },
  jobDescriptionInput: {
    minHeight: 240,
  },
  slugInputRow: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
  },
  slugAtPrefix: {
    fontSize: 14,
    fontWeight: "600",
    marginRight: 4,
  },
  slugInput: {
    flex: 1,
    paddingVertical: 10,
    fontSize: 14,
  },
  guildsChipsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  guildRemovableChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingLeft: 10,
    paddingRight: 6,
    paddingVertical: 4,
  },
  guildRemovableText: {
    fontSize: 12,
    fontWeight: "500",
  },
  guildRemoveButton: {
    padding: 2,
  },
  guildInputRow: {
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
  },
  flexOne: {
    flex: 1,
  },
  addGuildButton: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  addGuildText: {
    fontSize: 13,
    fontWeight: "600",
  },
  suggestedGuildsBlock: {
    gap: 6,
  },
  suggestedGuildsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  suggestedGuildPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  suggestedGuildText: {
    fontSize: 12,
  },
  footerActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    alignItems: "center",
    gap: 10,
  },
  cancelButton: {
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  saveButton: {
    borderRadius: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  footerButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
  knowledgeDisclosureBody: {
    borderTopWidth: 1,
  },
});
