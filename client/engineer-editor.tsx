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
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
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
  buildSelectOptions,
  EMPTY_SELECT_VALUE,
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
import { CollapsibleSectionHeader, TeamButton, TeamErrorBanner } from "./team-ui";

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

const SCALAR_DIRTY_FIELDS = [
  "name",
  "slug",
  "goal",
  "jobDescription",
  "whenToCall",
  "whatNotToDo",
  "modelConfigMode",
] as const;

const CUSTOM_MODEL_FIELDS = [
  "provider",
  "model",
  "modeId",
  "thinkingOptionId",
] as const;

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

function cloneEngineerDraft(source: EngineerConfig | null | undefined): EngineerConfig {
  if (!source) return createEmptyEngineer();
  return {
    ...source,
    successCriteria: source.successCriteria ?? "",
    guilds: [...source.guilds],
    providerOptions: { ...source.providerOptions },
  };
}

const parseGuildInput = (raw: string) =>
  raw.split(",").map((item) => item.trim()).filter(Boolean);

const fromSelectValue = (value: string) => (value === EMPTY_SELECT_VALUE ? "" : value);

function providerOptionsEqual(
  left: Record<string, ProviderOptionValue>,
  right: Record<string, ProviderOptionValue>,
): boolean {
  let count = 0;
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key) || left[key] === undefined) continue;
    count += 1;
    if (!Object.prototype.hasOwnProperty.call(right, key) || right[key] !== left[key]) return false;
  }
  for (const key in right) {
    if (Object.prototype.hasOwnProperty.call(right, key) && right[key] !== undefined) count -= 1;
  }
  return count === 0;
}

export function isEngineerDraftDirty(
  draft: EngineerConfig,
  initialDraft: EngineerConfig,
  guildInput = "",
): boolean {
  if (
    guildInput.trim().length > 0 ||
    SCALAR_DIRTY_FIELDS.some((k) => draft[k] !== initialDraft[k]) ||
    (draft.successCriteria ?? "") !== (initialDraft.successCriteria ?? "") ||
    isGlobalMemoryEnabled(draft) !== isGlobalMemoryEnabled(initialDraft) ||
    isGlobalSkillsEnabled(draft) !== isGlobalSkillsEnabled(initialDraft)
  ) {
    return true;
  }
  if (draft.modelConfigMode === "profile") {
    if (draft.agentProfileId !== initialDraft.agentProfileId) return true;
  } else if (
    CUSTOM_MODEL_FIELDS.some((k) => draft[k] !== initialDraft[k]) ||
    !providerOptionsEqual(draft.providerOptions, initialDraft.providerOptions)
  ) {
    return true;
  }
  if (draft.guilds === initialDraft.guilds) return false;
  const a = normalizeGuilds(draft.guilds);
  const b = normalizeGuilds(initialDraft.guilds);
  return a.length !== b.length || a.some((g, i) => g !== b[i]);
}

function FieldGroup({
  label,
  hint,
  theme,
  children,
}: {
  label: string;
  hint?: string;
  theme: PluginTheme;
  children: ReactNode;
}) {
  return (
    <View style={styles.fieldGroup}>
      <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>{label}</Text>
      {children}
      {hint ? (
        <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>{hint}</Text>
      ) : null}
    </View>
  );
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

  const modelConfigModeOptions = useMemo<readonly { label: string; value: ModelConfigMode }[]>(
    () => [
      { label: t("common.paseoAgentProfile"), value: "profile" },
      { label: t("common.customProviderModel"), value: "custom" },
    ],
    [t],
  );
  const formatSaved = useMemo(
    () => (value: string) => t("common.savedSuffix", { value }),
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

  const isProfileMode = draft.modelConfigMode === "profile";
  const customEnabled = open && !isProfileMode;
  const profilesQuery = useAgentProfiles(open && isProfileMode, hostId);
  const providersQuery = useAvailableProviders(customEnabled, hostId);
  const modelsQuery = useProviderModels(draft.provider, defaultCwd, customEnabled, hostId);
  const modesQuery = useProviderModes(draft.provider, defaultCwd, customEnabled, hostId);
  const controlsQuery = useProviderControls(
    draft.provider,
    draft.model,
    draft.modeId,
    draft.thinkingOptionId,
    draft.providerOptions,
    defaultCwd,
    customEnabled,
    hostId,
  );

  const profileOptions = useMemo(
    () =>
      buildSelectOptions(
        (profilesQuery.data ?? []).map((p) => ({ label: formatAgentProfileOptionLabel(p), value: p.id })),
        draft.agentProfileId,
        t(profilesQuery.isLoading ? "common.loadingProfiles" : "common.selectProfile"),
        formatSaved,
      ),
    [profilesQuery.data, profilesQuery.isLoading, draft.agentProfileId, t, formatSaved],
  );
  const providerOptions = useMemo(
    () =>
      buildSelectOptions(
        (providersQuery.data ?? []).map((p) => ({ label: p, value: p })),
        draft.provider,
        t(providersQuery.isLoading ? "common.loadingProviders" : "common.selectProvider"),
        formatSaved,
      ),
    [providersQuery.data, providersQuery.isLoading, draft.provider, t, formatSaved],
  );
  const modelOptions = useMemo(
    () =>
      buildSelectOptions(
        (modelsQuery.data ?? []).map((m) => ({ label: m.label, value: m.id })),
        draft.model,
        t(modelsQuery.isLoading ? "common.loadingModels" : "common.providerDefault"),
        formatSaved,
      ),
    [modelsQuery.data, modelsQuery.isLoading, draft.model, t, formatSaved],
  );
  const modeOptions = useMemo(
    () =>
      buildSelectOptions(
        (modesQuery.data ?? []).map((m) => ({ label: m.label, value: m.id })),
        draft.modeId,
        t(modesQuery.isLoading ? "common.loadingModes" : "common.providerDefault"),
        formatSaved,
      ),
    [modesQuery.data, modesQuery.isLoading, draft.modeId, t, formatSaved],
  );
  const selectedModel = useMemo(
    () => (modelsQuery.data ?? []).find((entry) => entry.id === draft.model) ?? null,
    [modelsQuery.data, draft.model],
  );
  const thinkingOptions = useMemo(
    () =>
      buildSelectOptions(
        (selectedModel?.thinkingOptions ?? []).map((o) => ({ label: o.label, value: o.id })),
        draft.thinkingOptionId,
        t("common.modelDefault"),
        formatSaved,
      ),
    [selectedModel, draft.thinkingOptionId, t, formatSaved],
  );
  const controlSelectOptionsByKey = useMemo(() => {
    const map = new Map<string, { label: string; value: string }[]>();
    const controls = controlsQuery.data?.controls;
    if (!controls?.length) return map;
    const defaultLabel = t("common.providerDefault");
    for (const control of controls) {
      if (control.type !== "select") continue;
      const raw = draft.providerOptions[control.key];
      map.set(
        control.key,
        buildSelectOptions(
          control.choices.map((c) => ({ label: c.label, value: c.value })),
          typeof raw === "string" ? raw : "",
          defaultLabel,
          formatSaved,
        ),
      );
    }
    return map;
  }, [controlsQuery.data?.controls, draft.providerOptions, t, formatSaved]);

  const suggestedGuilds = useMemo(() => {
    const assigned = new Set(draft.guilds.map(slugify));
    return existingGuilds.filter((g) => {
      const key = slugify(g);
      return key.length > 0 && !assigned.has(key);
    });
  }, [draft.guilds, existingGuilds]);

  const updateDraft = (patch: Partial<EngineerConfig>) =>
    setDraft((prev) => ({ ...prev, ...patch }));

  function handleNameChange(name: string) {
    setValidationError(null);
    setDraft((prev) => ({ ...prev, name, slug: slugTouched ? prev.slug : slugify(name) }));
  }

  function handleSlugChange(raw: string) {
    setValidationError(null);
    setSlugTouched(true);
    updateDraft({ slug: raw.toLowerCase().replace(/\s+/g, "-") });
  }

  function addGuildsFromText(raw: string) {
    const parts = parseGuildInput(raw);
    if (!parts.length) return;
    setDraft((prev) => ({ ...prev, guilds: normalizeGuilds([...prev.guilds, ...parts]) }));
    setGuildInput("");
  }

  function removeGuild(guildToRemove: string) {
    const key = slugify(guildToRemove);
    setDraft((prev) => ({ ...prev, guilds: prev.guilds.filter((g) => slugify(g) !== key) }));
  }

  function setProviderOption(key: string, value: ProviderOptionValue | undefined) {
    setDraft((prev) => {
      const next = { ...prev.providerOptions };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return { ...prev, providerOptions: next };
    });
  }

  function setGlobalKnowledgeFlag(
    field: "globalMemoryEnabled" | "globalSkillsEnabled",
    nextVal: boolean,
  ) {
    setDraft((prev) => {
      const next = { ...prev };
      if (nextVal && engineer?.[field] === undefined) delete next[field];
      else next[field] = nextVal;
      return next;
    });
  }

  async function handleSave() {
    if (saveMutation.isPending) return;
    const name = draft.name.trim();
    const slug = slugify(draft.slug || name);
    const previousSlug = engineer?.slug;
    const slugChanged = !previousSlug || previousSlug !== slug;

    const error = !name
      ? t("engineerEditor.nameRequired")
      : !slug || !ENGINEER_SLUG_REGEX.test(slug)
        ? t("engineerEditor.invalidSlug")
        : slugChanged && existingSlugs.includes(slug)
          ? t("engineerEditor.duplicateSlug", { slug })
          : null;
    if (error) {
      setValidationError(error);
      setConfirmingDiscard(false);
      return;
    }

    const isCustom = draft.modelConfigMode === "custom";
    const payload: EngineerConfig = {
      ...draft,
      name,
      slug,
      guilds: normalizeGuilds([...draft.guilds, ...parseGuildInput(guildInput)]),
      goal: draft.goal.trim(),
      jobDescription: draft.jobDescription.trim(),
      successCriteria: draft.successCriteria.trim(),
      whenToCall: draft.whenToCall.trim(),
      whatNotToDo: draft.whatNotToDo.trim(),
      agentProfileId: isCustom ? "" : draft.agentProfileId.trim(),
      provider: isCustom ? draft.provider.trim() : "",
      model: isCustom ? draft.model.trim() : "",
      modeId: isCustom ? draft.modeId.trim() : "",
      thinkingOptionId: isCustom ? draft.thinkingOptionId.trim() : "",
      providerOptions: isCustom ? draft.providerOptions : {},
    };

    try {
      setValidationError(null);
      await saveMutation.mutateAsync({
        engineer: payload,
        ...(previousSlug && previousSlug !== slug ? { previousSlug } : {}),
      });
      setConfirmingDiscard(false);
      toast.show(
        t(isEditing ? "engineerEditor.savedToast" : "engineerEditor.createdToast", {
          name: payload.name,
        }),
        { variant: "success" },
      );
      onOpenChange(false);
    } catch (err) {
      const message = getErrorMessage(err);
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
    if (!isDirty && confirmingDiscard) setConfirmingDiscard(false);
  }, [isDirty, confirmingDiscard]);

  function handleRequestClose() {
    if (!open || knowledgeOpen || busy) return;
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

  const globalKnowledgeTarget = useMemo<KnowledgeTarget | null>(
    () => (engineer ? { scope: "global", engineerSlug: engineer.slug } : null),
    [engineer],
  );

  const globalMemoryOn = isGlobalMemoryEnabled(draft);
  const globalSkillsOn = isGlobalSkillsEnabled(draft);
  const activeCount = (globalMemoryOn ? 1 : 0) + (globalSkillsOn ? 1 : 0);
  const summaryLabel =
    activeCount === 2
      ? t("engineerEditor.summaryAllActive")
      : activeCount === 0
        ? t("engineerEditor.summaryOff")
        : t("engineerEditor.summaryPartial", { active: activeCount });
  const summaryTone: "active" | "partial" | "off" =
    activeCount === 2 ? "active" : activeCount === 0 ? "off" : "partial";
  const hasUnsavedKnowledgeToggles =
    isEditing &&
    (globalMemoryOn !== isGlobalMemoryEnabled(engineer) ||
      globalSkillsOn !== isGlobalSkillsEnabled(engineer));

  const footerNode = (
    <View style={[styles.row, styles.footerActions]}>
      <Pressable
        accessibilityRole="button"
        disabled={busy}
        onPress={handleRequestClose}
        style={[styles.cancelButton, { backgroundColor: theme.colors.surface2 }]}
      >
        <Text style={[styles.cancelButtonText, { color: theme.colors.foreground }]}>
          {t("common.cancel")}
        </Text>
      </Pressable>
      <TeamButton
        theme={theme}
        variant="primary"
        icon="Check"
        loading={busy}
        disabled={busy}
        label={t(isEditing ? "common.saveChanges" : "engineerEditor.createEngineer")}
        onPress={() => void handleSave()}
      />
    </View>
  );

  const discardConfirmationNode =
    confirmingDiscard && isDirty ? (
      <DiscardConfirmation
        message={t("engineerEditor.discardMessage")}
        theme={theme}
        compact={compact}
        busy={busy}
        saveLabel={t(isEditing ? "dialog.saveAndClose" : "dialog.createAndClose")}
        onKeepEditing={() => setConfirmingDiscard(false)}
        onDiscard={() => {
          setConfirmingDiscard(false);
          onOpenChange(false);
        }}
        onSave={() => void handleSave()}
      />
    ) : undefined;

  const controls = controlsQuery.data?.controls ?? [];
  const muted = theme.colors.foregroundMuted;

  return (
    <>
      <TeamDialog
        title={
          isEditing
            ? t("engineerEditor.titleEdit", { name: engineer.name })
            : t(isDuplicating ? "engineerEditor.titleDuplicate" : "common.newEngineer")
        }
        icon={<Icon name={isDuplicating ? "Copy" : "Users"} size={18} color={theme.colors.foreground} />}
        open={open}
        suspended={knowledgeOpen}
        onRequestClose={handleRequestClose}
        theme={theme}
        compact={compact}
        platform={platform}
        footer={footerNode}
        confirmation={discardConfirmationNode}
      >
        {validationError ? <TeamErrorBanner theme={theme} message={validationError} /> : null}

        <SettingsSection title={t("engineerEditor.sectionIdentity")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              <FieldGroup label={t("engineerEditor.nameLabel")} theme={theme}>
                <TextInput
                  value={draft.name}
                  onChangeText={handleNameChange}
                  placeholder={t("engineerEditor.namePlaceholder")}
                  placeholderTextColor={muted}
                  editable={!busy}
                  style={themedInputStyle}
                />
              </FieldGroup>

              <FieldGroup
                label={t("engineerEditor.handleLabel")}
                hint={t("engineerEditor.handleHint", { slug: draft.slug || "slug" })}
                theme={theme}
              >
                <View
                  style={[
                    styles.row,
                    styles.slugInputRow,
                    { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={[styles.slugAtPrefix, { color: muted }]}>@</Text>
                  <TextInput
                    value={draft.slug}
                    onChangeText={handleSlugChange}
                    placeholder="frontend-architect"
                    placeholderTextColor={muted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!busy}
                    style={[styles.slugInput, { color: theme.colors.foreground }]}
                  />
                </View>
              </FieldGroup>
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("common.guilds")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              {draft.guilds.length > 0 ? (
                <View style={styles.chipsWrap}>
                  {draft.guilds.map((guild) => (
                    <View
                      key={guild}
                      style={[
                        styles.row,
                        styles.guildChip,
                        styles.guildRemovableChip,
                        { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
                      ]}
                    >
                      <Icon name="Tag" size={12} color={theme.colors.accent} />
                      <Text style={[styles.guildRemovableText, { color: theme.colors.foreground }]}>
                        {guild}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("engineerEditor.removeGuild", { guild })}
                        disabled={busy}
                        onPress={() => removeGuild(guild)}
                        style={styles.guildRemoveButton}
                      >
                        <Icon name="X" size={12} color={muted} />
                      </Pressable>
                    </View>
                  ))}
                </View>
              ) : null}

              {suggestedGuilds.length > 0 ? (
                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldHint, { color: muted }]}>
                    {t("engineerEditor.existingGuilds")}
                  </Text>
                  <View style={styles.chipsWrap}>
                    {suggestedGuilds.map((guild) => (
                      <Pressable
                        key={guild}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => addGuildsFromText(guild)}
                        style={[
                          styles.row,
                          styles.guildChip,
                          styles.suggestedGuildPill,
                          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                        ]}
                      >
                        <Icon name="Plus" size={11} color={muted} />
                        <Text style={[styles.fieldHint, { color: theme.colors.foreground }]}>
                          {guild}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}

              <View style={[styles.row, styles.guildInputRow]}>
                <TextInput
                  value={guildInput}
                  onChangeText={setGuildInput}
                  onSubmitEditing={() => addGuildsFromText(guildInput)}
                  placeholder={t("engineerEditor.guildsPlaceholder")}
                  placeholderTextColor={muted}
                  editable={!busy}
                  style={[...themedInputStyle, styles.flexOne]}
                />
                <TeamButton
                  theme={theme}
                  icon="Plus"
                  label={t("common.add")}
                  variant={hasGuildInput ? "primary" : "secondary"}
                  disabled={busy || !hasGuildInput}
                  onPress={() => addGuildsFromText(guildInput)}
                />
              </View>
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("engineerEditor.sectionRoleGuidance")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              <FieldGroup label={t("engineerEditor.goalLabel")} theme={theme}>
                <TextInput
                  value={draft.goal}
                  onChangeText={(goal) => updateDraft({ goal })}
                  placeholder={t("engineerEditor.goalPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>

              <FieldGroup label={t("engineerEditor.jobDescriptionLabel")} theme={theme}>
                <TextInput
                  value={draft.jobDescription}
                  onChangeText={(jobDescription) => updateDraft({ jobDescription })}
                  placeholder={t("engineerEditor.jobDescriptionPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={10}
                  editable={!busy}
                  style={[...themedMultilineStyle, styles.jobDescriptionInput]}
                />
              </FieldGroup>

              <FieldGroup label={t("engineerEditor.successCriteriaLabel")} theme={theme}>
                <TextInput
                  value={draft.successCriteria}
                  onChangeText={(successCriteria) => updateDraft({ successCriteria })}
                  placeholder={t("engineerEditor.successCriteriaPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>

              <FieldGroup label={t("engineerEditor.whenToCallLabel")} theme={theme}>
                <TextInput
                  value={draft.whenToCall}
                  onChangeText={(whenToCall) => updateDraft({ whenToCall })}
                  placeholder={t("engineerEditor.whenToCallPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>

              <FieldGroup label={t("engineerEditor.whatNotToDoLabel")} theme={theme}>
                <TextInput
                  value={draft.whatNotToDo}
                  onChangeText={(whatNotToDo) => updateDraft({ whatNotToDo })}
                  placeholder={t("engineerEditor.whatNotToDoPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>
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
              onValueChange={(modelConfigMode) => updateDraft({ modelConfigMode })}
            />

            {isProfileMode ? (
              <SettingsSelect
                label={t("common.paseoAgentProfile")}
                hint={profilesQuery.data?.length === 0 ? t("engineerEditor.noProfilesHint") : undefined}
                value={draft.agentProfileId || EMPTY_SELECT_VALUE}
                options={profileOptions}
                disabled={busy}
                onValueChange={(nextId) => updateDraft({ agentProfileId: fromSelectValue(nextId) })}
              />
            ) : (
              <>
                <SettingsSelect
                  label={t("common.provider")}
                  hint={providersQuery.data?.length === 0 ? t("common.noProvidersHint") : undefined}
                  value={draft.provider || EMPTY_SELECT_VALUE}
                  options={providerOptions}
                  disabled={busy}
                  onValueChange={(nextProvider) =>
                    updateDraft({
                      provider: fromSelectValue(nextProvider),
                      model: "",
                      modeId: "",
                      thinkingOptionId: "",
                      providerOptions: {},
                    })
                  }
                />

                {draft.provider ? (
                  <>
                    <SettingsSelect
                      label={t("common.model")}
                      value={draft.model || EMPTY_SELECT_VALUE}
                      options={modelOptions}
                      disabled={busy}
                      onValueChange={(nextModel) =>
                        updateDraft({ model: fromSelectValue(nextModel), thinkingOptionId: "" })
                      }
                    />
                    <SettingsSelect
                      label={t("common.mode")}
                      value={draft.modeId || EMPTY_SELECT_VALUE}
                      options={modeOptions}
                      disabled={busy}
                      onValueChange={(nextMode) => updateDraft({ modeId: fromSelectValue(nextMode) })}
                    />
                    {thinkingOptions.length > 1 || draft.thinkingOptionId.length > 0 ? (
                      <SettingsSelect
                        label={t("common.thinking")}
                        value={draft.thinkingOptionId || EMPTY_SELECT_VALUE}
                        options={thinkingOptions}
                        disabled={busy}
                        onValueChange={(next) => updateDraft({ thinkingOptionId: fromSelectValue(next) })}
                      />
                    ) : null}
                    {controls.map((control) => {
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
                            onValueChange={(v) => setProviderOption(control.key, v)}
                          />
                        );
                      }
                      return (
                        <SettingsSelect
                          key={control.key}
                          label={control.label}
                          hint={control.description}
                          value={
                            typeof rawStored === "string" && rawStored.length > 0
                              ? rawStored
                              : EMPTY_SELECT_VALUE
                          }
                          options={controlSelectOptionsByKey.get(control.key) ?? []}
                          disabled={busy}
                          onValueChange={(v) =>
                            setProviderOption(control.key, v === EMPTY_SELECT_VALUE ? undefined : v)
                          }
                        />
                      );
                    })}
                  </>
                ) : null}
              </>
            )}
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("engineerEditor.sectionMemorySkills")}>
          <SettingsCard>
            <CollapsibleSectionHeader
              theme={theme}
              title={t("engineerEditor.globalMemorySkillsTitle")}
              summaryLabel={summaryLabel}
              summaryTone={summaryTone}
              quiet={activeCount === 2}
              expanded={knowledgeSectionExpanded}
              accessibilityLabel={t("engineerEditor.globalMemorySkillsA11y", { summary: summaryLabel })}
              onToggle={() => setKnowledgeSectionExpanded((prev) => !prev)}
            />

            {knowledgeSectionExpanded ? (
              <View style={[styles.knowledgeDisclosureBody, { borderTopColor: theme.colors.border }]}>
                <SettingsSwitch
                  label={t("common.globalMemoryLabel")}
                  hint={t("engineerEditor.globalMemoryHint")}
                  value={globalMemoryOn}
                  disabled={busy}
                  onValueChange={(v) => setGlobalKnowledgeFlag("globalMemoryEnabled", v)}
                />
                <SettingsSwitch
                  label={t("engineerEditor.globalSkillsLabel")}
                  hint={t("engineerEditor.globalSkillsHint")}
                  value={globalSkillsOn}
                  disabled={busy}
                  onValueChange={(v) => setGlobalKnowledgeFlag("globalSkillsEnabled", v)}
                />
                {isEditing ? (
                  <SettingsAction
                    label={t("engineerEditor.globalKnowledgeFiles")}
                    hint={t(
                      hasUnsavedKnowledgeToggles
                        ? "engineerEditor.globalKnowledgeHintUnsaved"
                        : "engineerEditor.globalKnowledgeHint",
                    )}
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
          pendingToggleNotice={
            hasUnsavedKnowledgeToggles ? t("engineerEditor.pendingToggleNotice") : undefined
          }
          theme={theme}
          compact={compact}
          platform={platform}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  flexOne: { flex: 1 },
  cardPadding: { padding: 14, gap: 14 },
  fieldGroup: { gap: 6 },
  fieldLabel: { fontSize: 13, fontWeight: "600" },
  fieldHint: { fontSize: 12 },
  textInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  multilineInput: { minHeight: 74, textAlignVertical: "top" },
  jobDescriptionInput: { minHeight: 240 },
  slugInputRow: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 12 },
  slugAtPrefix: { fontSize: 14, fontWeight: "600", marginRight: 4 },
  slugInput: { flex: 1, paddingVertical: 10, fontSize: 14 },
  chipsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  guildChip: { borderWidth: 1, borderRadius: 999, paddingVertical: 4 },
  guildRemovableChip: { gap: 6, paddingLeft: 10, paddingRight: 6 },
  guildRemovableText: { fontSize: 12, fontWeight: "500" },
  guildRemoveButton: { padding: 2 },
  suggestedGuildPill: { gap: 4, paddingHorizontal: 10 },
  guildInputRow: { gap: 8 },
  footerActions: { justifyContent: "flex-end", gap: 10 },
  cancelButton: {
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelButtonText: { fontSize: 13, fontWeight: "600" },
  knowledgeDisclosureBody: { borderTopWidth: 1 },
});
