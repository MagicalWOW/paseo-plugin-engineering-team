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
  isGlobalMemoryEnabled,
  isGlobalSkillsEnabled,
  type KnowledgeTarget,
  type ModelConfigMode,
  normalizeTeams,
  type ProviderOptionValue,
  slugify,
  WORKER_SLUG_REGEX,
  type WorkerConfig,
} from "../shared/types";
import { DiscardConfirmation, FactoryDialog } from "./factory-dialog";
import { CollapsibleSectionHeader, FactoryButton, FactoryErrorBanner } from "./factory-ui";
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
  useSaveWorker,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";
import { KnowledgeManagerDialog } from "./knowledge-manager";

export interface WorkerEditorModalProps {
  open: boolean;
  onOpenChange(open: boolean): void;
  worker: WorkerConfig | null;
  initialDraft?: WorkerConfig | null;
  existingTeams: readonly string[];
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

function createEmptyWorker(): WorkerConfig {
  return {
    slug: "",
    name: "",
    teams: [],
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

function cloneWorkerDraft(source: WorkerConfig | null | undefined): WorkerConfig {
  if (!source) return createEmptyWorker();
  return {
    ...source,
    successCriteria: source.successCriteria ?? "",
    teams: [...source.teams],
    providerOptions: { ...source.providerOptions },
  };
}

const parseTeamInput = (raw: string) =>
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

export function isWorkerDraftDirty(
  draft: WorkerConfig,
  initialDraft: WorkerConfig,
  teamInput = "",
): boolean {
  if (
    teamInput.trim().length > 0 ||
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
  if (draft.teams === initialDraft.teams) return false;
  const a = normalizeTeams(draft.teams);
  const b = normalizeTeams(initialDraft.teams);
  return a.length !== b.length || a.some((team, i) => team !== b[i]);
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

export function WorkerEditorModal({
  open,
  onOpenChange,
  worker,
  initialDraft = null,
  existingTeams,
  existingSlugs,
  hostId,
  theme,
  compact,
  platform,
  defaultCwd,
}: WorkerEditorModalProps) {
  const { t } = useFactoryTranslation();
  const toast = useToast();
  const saveMutation = useSaveWorker();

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

  const isEditing = worker !== null;
  const isDuplicating = !isEditing && initialDraft !== null;
  const [openingDraft, setOpeningDraft] = useState<WorkerConfig>(() =>
    cloneWorkerDraft(worker ?? initialDraft),
  );
  const [draft, setDraft] = useState<WorkerConfig>(() =>
    cloneWorkerDraft(worker ?? initialDraft),
  );
  const [slugTouched, setSlugTouched] = useState(isEditing);
  const [teamInput, setTeamInput] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [knowledgeOpen, setKnowledgeOpen] = useState(false);
  const [knowledgeSectionExpanded, setKnowledgeSectionExpanded] = useState(false);

  useEffect(() => {
    setConfirmingDiscard(false);
    setKnowledgeOpen(false);
    setKnowledgeSectionExpanded(false);
    if (!open) return;
    const seed = cloneWorkerDraft(worker ?? initialDraft);
    setOpeningDraft(seed);
    setDraft(cloneWorkerDraft(seed));
    setSlugTouched(worker !== null);
    setTeamInput("");
    setValidationError(null);
  }, [open, worker, initialDraft]);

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

  const suggestedTeams = useMemo(() => {
    const assigned = new Set(draft.teams.map(slugify));
    return existingTeams.filter((team) => {
      const key = slugify(team);
      return key.length > 0 && !assigned.has(key);
    });
  }, [draft.teams, existingTeams]);

  const updateDraft = (patch: Partial<WorkerConfig>) =>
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

  function addTeamsFromText(raw: string) {
    const parts = parseTeamInput(raw);
    if (!parts.length) return;
    setDraft((prev) => ({ ...prev, teams: normalizeTeams([...prev.teams, ...parts]) }));
    setTeamInput("");
  }

  function removeTeam(teamToRemove: string) {
    const key = slugify(teamToRemove);
    setDraft((prev) => ({ ...prev, teams: prev.teams.filter((team) => slugify(team) !== key) }));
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
      if (nextVal && worker?.[field] === undefined) delete next[field];
      else next[field] = nextVal;
      return next;
    });
  }

  async function handleSave() {
    if (saveMutation.isPending) return;
    const name = draft.name.trim();
    const slug = slugify(draft.slug || name);
    const previousSlug = worker?.slug;
    const slugChanged = !previousSlug || previousSlug !== slug;

    const error = !name
      ? t("workerEditor.nameRequired")
      : !slug || !WORKER_SLUG_REGEX.test(slug)
        ? t("workerEditor.invalidSlug")
        : slugChanged && existingSlugs.includes(slug)
          ? t("workerEditor.duplicateSlug", { slug })
          : null;
    if (error) {
      setValidationError(error);
      setConfirmingDiscard(false);
      return;
    }

    const isCustom = draft.modelConfigMode === "custom";
    const payload: WorkerConfig = {
      ...draft,
      name,
      slug,
      teams: normalizeTeams([...draft.teams, ...parseTeamInput(teamInput)]),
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
        worker: payload,
        ...(previousSlug && previousSlug !== slug ? { previousSlug } : {}),
      });
      setConfirmingDiscard(false);
      toast.show(
        t(isEditing ? "workerEditor.savedToast" : "workerEditor.createdToast", {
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
  const hasTeamInput = teamInput.trim().length > 0;
  const isDirty = useMemo(
    () => isWorkerDraftDirty(draft, openingDraft, teamInput),
    [draft, openingDraft, teamInput],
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
    () => (worker ? { scope: "global", workerSlug: worker.slug } : null),
    [worker],
  );

  const globalMemoryOn = isGlobalMemoryEnabled(draft);
  const globalSkillsOn = isGlobalSkillsEnabled(draft);
  const activeCount = (globalMemoryOn ? 1 : 0) + (globalSkillsOn ? 1 : 0);
  const summaryLabel =
    activeCount === 2
      ? t("workerEditor.summaryAllActive")
      : activeCount === 0
        ? t("workerEditor.summaryOff")
        : t("workerEditor.summaryPartial", { active: activeCount });
  const summaryTone: "active" | "partial" | "off" =
    activeCount === 2 ? "active" : activeCount === 0 ? "off" : "partial";
  const hasUnsavedKnowledgeToggles =
    isEditing &&
    (globalMemoryOn !== isGlobalMemoryEnabled(worker) ||
      globalSkillsOn !== isGlobalSkillsEnabled(worker));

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
      <FactoryButton
        theme={theme}
        variant="primary"
        icon="Check"
        loading={busy}
        disabled={busy}
        label={t(isEditing ? "common.saveChanges" : "workerEditor.createWorker")}
        onPress={() => void handleSave()}
      />
    </View>
  );

  const discardConfirmationNode =
    confirmingDiscard && isDirty ? (
      <DiscardConfirmation
        message={t("workerEditor.discardMessage")}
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
      <FactoryDialog
        title={
          isEditing
            ? t("workerEditor.titleEdit", { name: worker.name })
            : t(isDuplicating ? "workerEditor.titleDuplicate" : "common.newWorker")
        }
        icon={<Icon name={isDuplicating ? "Copy" : "Factory"} size={18} color={theme.colors.foreground} />}
        open={open}
        suspended={knowledgeOpen}
        onRequestClose={handleRequestClose}
        theme={theme}
        compact={compact}
        platform={platform}
        footer={footerNode}
        confirmation={discardConfirmationNode}
      >
        {validationError ? <FactoryErrorBanner theme={theme} message={validationError} /> : null}

        <SettingsSection title={t("workerEditor.sectionIdentity")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              <FieldGroup label={t("workerEditor.nameLabel")} theme={theme}>
                <TextInput
                  value={draft.name}
                  onChangeText={handleNameChange}
                  placeholder={t("workerEditor.namePlaceholder")}
                  placeholderTextColor={muted}
                  editable={!busy}
                  style={themedInputStyle}
                />
              </FieldGroup>

              <FieldGroup
                label={t("workerEditor.handleLabel")}
                hint={t("workerEditor.handleHint", { slug: draft.slug || "slug" })}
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

        <SettingsSection title={t("common.teams")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              {draft.teams.length > 0 ? (
                <View style={styles.chipsWrap}>
                  {draft.teams.map((team) => (
                    <View
                      key={team}
                      style={[
                        styles.row,
                        styles.teamChip,
                        styles.teamRemovableChip,
                        { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border },
                      ]}
                    >
                      <Icon name="Tag" size={12} color={theme.colors.accent} />
                      <Text style={[styles.teamRemovableText, { color: theme.colors.foreground }]}>
                        {team}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t("workerEditor.removeTeam", { team })}
                        disabled={busy}
                        onPress={() => removeTeam(team)}
                        style={styles.teamRemoveButton}
                      >
                        <Icon name="X" size={12} color={muted} />
                      </Pressable>
                    </View>
                  ))}
                </View>
              ) : null}

              {suggestedTeams.length > 0 ? (
                <View style={styles.fieldGroup}>
                  <Text style={[styles.fieldHint, { color: muted }]}>
                    {t("workerEditor.existingTeams")}
                  </Text>
                  <View style={styles.chipsWrap}>
                    {suggestedTeams.map((team) => (
                      <Pressable
                        key={team}
                        accessibilityRole="button"
                        disabled={busy}
                        onPress={() => addTeamsFromText(team)}
                        style={[
                          styles.row,
                          styles.teamChip,
                          styles.suggestedTeamPill,
                          { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
                        ]}
                      >
                        <Icon name="Plus" size={11} color={muted} />
                        <Text style={[styles.fieldHint, { color: theme.colors.foreground }]}>
                          {team}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                </View>
              ) : null}

              <View style={[styles.row, styles.teamInputRow]}>
                <TextInput
                  value={teamInput}
                  onChangeText={setTeamInput}
                  onSubmitEditing={() => addTeamsFromText(teamInput)}
                  placeholder={t("workerEditor.teamsPlaceholder")}
                  placeholderTextColor={muted}
                  editable={!busy}
                  style={[...themedInputStyle, styles.flexOne]}
                />
                <FactoryButton
                  theme={theme}
                  icon="Plus"
                  label={t("common.add")}
                  variant={hasTeamInput ? "primary" : "secondary"}
                  disabled={busy || !hasTeamInput}
                  onPress={() => addTeamsFromText(teamInput)}
                />
              </View>
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("workerEditor.sectionRoleGuidance")}>
          <SettingsCard>
            <View style={styles.cardPadding}>
              <FieldGroup label={t("workerEditor.goalLabel")} theme={theme}>
                <TextInput
                  value={draft.goal}
                  onChangeText={(goal) => updateDraft({ goal })}
                  placeholder={t("workerEditor.goalPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>

              <FieldGroup label={t("workerEditor.jobDescriptionLabel")} theme={theme}>
                <TextInput
                  value={draft.jobDescription}
                  onChangeText={(jobDescription) => updateDraft({ jobDescription })}
                  placeholder={t("workerEditor.jobDescriptionPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={10}
                  editable={!busy}
                  style={[...themedMultilineStyle, styles.jobDescriptionInput]}
                />
              </FieldGroup>

              <FieldGroup label={t("workerEditor.successCriteriaLabel")} theme={theme}>
                <TextInput
                  value={draft.successCriteria}
                  onChangeText={(successCriteria) => updateDraft({ successCriteria })}
                  placeholder={t("workerEditor.successCriteriaPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>

              <FieldGroup label={t("workerEditor.whenToCallLabel")} theme={theme}>
                <TextInput
                  value={draft.whenToCall}
                  onChangeText={(whenToCall) => updateDraft({ whenToCall })}
                  placeholder={t("workerEditor.whenToCallPlaceholder")}
                  placeholderTextColor={muted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </FieldGroup>

              <FieldGroup label={t("workerEditor.whatNotToDoLabel")} theme={theme}>
                <TextInput
                  value={draft.whatNotToDo}
                  onChangeText={(whatNotToDo) => updateDraft({ whatNotToDo })}
                  placeholder={t("workerEditor.whatNotToDoPlaceholder")}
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

        <SettingsSection title={t("workerEditor.sectionModelProvider")}>
          <SettingsCard>
            <SettingsSelect
              label={t("workerEditor.configSource")}
              value={draft.modelConfigMode}
              options={modelConfigModeOptions}
              disabled={busy}
              onValueChange={(modelConfigMode) => updateDraft({ modelConfigMode })}
            />

            {isProfileMode ? (
              <SettingsSelect
                label={t("common.paseoAgentProfile")}
                hint={profilesQuery.data?.length === 0 ? t("workerEditor.noProfilesHint") : undefined}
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

        <SettingsSection title={t("workerEditor.sectionMemorySkills")}>
          <SettingsCard>
            <CollapsibleSectionHeader
              theme={theme}
              title={t("workerEditor.globalMemorySkillsTitle")}
              summaryLabel={summaryLabel}
              summaryTone={summaryTone}
              quiet={activeCount === 2}
              expanded={knowledgeSectionExpanded}
              accessibilityLabel={t("workerEditor.globalMemorySkillsA11y", { summary: summaryLabel })}
              onToggle={() => setKnowledgeSectionExpanded((prev) => !prev)}
            />

            {knowledgeSectionExpanded ? (
              <View style={[styles.knowledgeDisclosureBody, { borderTopColor: theme.colors.border }]}>
                <SettingsSwitch
                  label={t("common.globalMemoryLabel")}
                  hint={t("workerEditor.globalMemoryHint")}
                  value={globalMemoryOn}
                  disabled={busy}
                  onValueChange={(v) => setGlobalKnowledgeFlag("globalMemoryEnabled", v)}
                />
                <SettingsSwitch
                  label={t("workerEditor.globalSkillsLabel")}
                  hint={t("workerEditor.globalSkillsHint")}
                  value={globalSkillsOn}
                  disabled={busy}
                  onValueChange={(v) => setGlobalKnowledgeFlag("globalSkillsEnabled", v)}
                />
                {isEditing ? (
                  <SettingsAction
                    label={t("workerEditor.globalKnowledgeFiles")}
                    hint={t(
                      hasUnsavedKnowledgeToggles
                        ? "workerEditor.globalKnowledgeHintUnsaved"
                        : "workerEditor.globalKnowledgeHint",
                    )}
                    actionLabel={t("common.manageKnowledge")}
                    disabled={busy}
                    onPress={() => setKnowledgeOpen(true)}
                  />
                ) : (
                  <SettingsRow
                    label={t("workerEditor.globalKnowledgeFiles")}
                    hint={t("common.saveFirstHint")}
                  />
                )}
              </View>
            ) : null}
          </SettingsCard>
        </SettingsSection>
      </FactoryDialog>

      {isEditing && open && knowledgeOpen ? (
        <KnowledgeManagerDialog
          open
          onRequestClose={() => setKnowledgeOpen(false)}
          hostId={hostId}
          target={globalKnowledgeTarget}
          title={t("workerEditor.knowledgeDialogTitle", { name: worker.name })}
          subtitle={t("workerEditor.knowledgeDialogSubtitle", { slug: worker.slug })}
          pendingToggleNotice={
            hasUnsavedKnowledgeToggles ? t("workerEditor.pendingToggleNotice") : undefined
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
  teamChip: { borderWidth: 1, borderRadius: 999, paddingVertical: 4 },
  teamRemovableChip: { gap: 6, paddingLeft: 10, paddingRight: 6 },
  teamRemovableText: { fontSize: 12, fontWeight: "500" },
  teamRemoveButton: { padding: 2 },
  suggestedTeamPill: { gap: 4, paddingHorizontal: 10 },
  teamInputRow: { gap: 8 },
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
