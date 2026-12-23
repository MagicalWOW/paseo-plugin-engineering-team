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
  useAgentProfiles,
  useAvailableProviders,
  useProviderControls,
  useProviderModels,
  useProviderModes,
  useSaveEngineer,
} from "./host-data";
import { KnowledgeManagerDialog } from "./knowledge-manager";
import { DiscardConfirmation, TeamDialog } from "./team-dialog";
import { CollapsibleSectionHeader } from "./team-ui";

const EMPTY_VALUE = "__none__";

const MODEL_CONFIG_MODE_OPTIONS: readonly { label: string; value: ModelConfigMode }[] = [
  { label: "Paseo Agent Profile", value: "profile" },
  { label: "Custom provider & model", value: "custom" },
];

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
  const toast = useToast();
  const saveMutation = useSaveEngineer();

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
    if (!open) {
      setConfirmingDiscard(false);
      setKnowledgeOpen(false);
      setKnowledgeSectionExpanded(false);
      return;
    }
    const seed = cloneEngineerDraft(engineer ?? initialDraft);
    setOpeningDraft(seed);
    setDraft(cloneEngineerDraft(seed));
    setSlugTouched(engineer !== null);
    setGuildInput("");
    setValidationError(null);
    setConfirmingDiscard(false);
    setKnowledgeOpen(false);
    setKnowledgeSectionExpanded(false);
  }, [open, engineer, initialDraft]);

  const profilesQuery = useAgentProfiles(open, hostId);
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
    const current = draft.agentProfileId || EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [profilesQuery.data, profilesQuery.isLoading, draft.agentProfileId]);

  const providerOptions = useMemo(() => {
    const list: { label: string; value: string }[] = [
      {
        label: providersQuery.isLoading ? "Loading providers..." : "Select a provider...",
        value: EMPTY_VALUE,
      },
    ];
    for (const provider of providersQuery.data ?? []) {
      list.push({ label: provider, value: provider });
    }
    const current = draft.provider || EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [providersQuery.data, providersQuery.isLoading, draft.provider]);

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
    const current = draft.model || EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [modelsQuery.data, modelsQuery.isLoading, draft.model]);

  const modeOptions = useMemo(() => {
    const list: { label: string; value: string }[] = [
      {
        label: modesQuery.isLoading ? "Loading modes..." : "Provider default",
        value: EMPTY_VALUE,
      },
    ];
    for (const mode of modesQuery.data ?? []) {
      list.push({ label: mode.label, value: mode.id });
    }
    const current = draft.modeId || EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [modesQuery.data, modesQuery.isLoading, draft.modeId]);

  const selectedModel = useMemo(
    () => (modelsQuery.data ?? []).find((entry) => entry.id === draft.model) ?? null,
    [modelsQuery.data, draft.model],
  );

  const thinkingOptions = useMemo(() => {
    const list: { label: string; value: string }[] = [
      { label: "Model default", value: EMPTY_VALUE },
    ];
    for (const opt of selectedModel?.thinkingOptions ?? []) {
      list.push({ label: opt.label, value: opt.id });
    }
    const current = draft.thinkingOptionId || EMPTY_VALUE;
    return ensureOptionPresent(list, current, `${current} (saved)`);
  }, [selectedModel, draft.thinkingOptionId]);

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
      setValidationError("Engineer name is required.");
      setConfirmingDiscard(false);
      return;
    }
    if (!slug || !ENGINEER_SLUG_REGEX.test(slug)) {
      setValidationError(
        "Handle must start with a letter or number and contain only lowercase letters, numbers, hyphens, or underscores.",
      );
      setConfirmingDiscard(false);
      return;
    }

    const previousSlug = engineer?.slug;
    const slugChanged = !previousSlug || previousSlug !== slug;
    if (slugChanged && existingSlugs.includes(slug)) {
      setValidationError(`An Engineer with handle @${slug} already exists.`);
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
      toast.show(isEditing ? `Saved ${payload.name}` : `Created ${payload.name}`, {
        variant: "success",
      });
      onOpenChange(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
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
          Cancel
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
          {isEditing ? "Save changes" : "Create Engineer"}
        </Text>
      </Pressable>
    </View>
  );

  const discardConfirmationNode =
    confirmingDiscard && isDirty ? (
      <DiscardConfirmation
        message="You have unsaved changes to this Engineer. Keep editing, discard your changes, or save before closing?"
        theme={theme}
        compact={compact}
        busy={busy}
        saveLabel={isEditing ? "Save & close" : "Create & close"}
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
      ? "All active"
      : activeGlobalKnowledgeCount === 0
        ? "Off"
        : `${activeGlobalKnowledgeCount}/2 active`;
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
    ? "Unsaved Global Memory or Skills toggle changes apply after saving this Engineer."
    : undefined;

  return (
    <>
      <TeamDialog
        title={
          isEditing
            ? `Edit ${engineer.name}`
            : isDuplicating
              ? "Duplicate Engineer"
              : "New Engineer"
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

        <SettingsSection title="Identity">
          <SettingsCard>
            <View style={styles.cardPadding}>
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  Name *
                </Text>
                <TextInput
                  value={draft.name}
                  onChangeText={handleNameChange}
                  placeholder="e.g. Frontend Architect, UX Researcher, QA Lead"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  editable={!busy}
                  style={themedInputStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  Handle (@slug) *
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
                  Used for @mentions and slash commands (/{draft.slug || "slug"}).
                </Text>
              </View>
            </View>
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Guilds">
          <SettingsCard>
            <View style={styles.guildsCardPadding}>
              <Text style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}>
                Tag guilds to message active members with @guild.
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
                        accessibilityLabel={`Remove guild ${guild}`}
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
                  placeholder="Add guild(s), e.g. UX, FrontendDev"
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
                    Add
                  </Text>
                </Pressable>
              </View>

              {suggestedGuilds.length > 0 ? (
                <View style={styles.suggestedGuildsBlock}>
                  <Text
                    style={[styles.fieldHint, { color: theme.colors.foregroundMuted }]}
                  >
                    Existing guilds:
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

        <SettingsSection title="Role & Guidance">
          <SettingsCard>
            <View style={styles.cardPadding}>
              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  Goal
                </Text>
                <TextInput
                  value={draft.goal}
                  onChangeText={(goal) => setDraft((prev) => ({ ...prev, goal }))}
                  placeholder="Primary objective and definition of success for this Engineer"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  Job Description
                </Text>
                <TextInput
                  value={draft.jobDescription}
                  onChangeText={(jobDescription) =>
                    setDraft((prev) => ({ ...prev, jobDescription }))
                  }
                  placeholder="Responsibilities, expertise, workflow, and standards"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={10}
                  editable={!busy}
                  style={[...themedMultilineStyle, styles.jobDescriptionInput]}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  Success Criteria
                </Text>
                <TextInput
                  value={draft.successCriteria}
                  onChangeText={(successCriteria) =>
                    setDraft((prev) => ({ ...prev, successCriteria }))
                  }
                  placeholder="Observable outcomes and checks that show this Engineer's work is good"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  When to Call
                </Text>
                <TextInput
                  value={draft.whenToCall}
                  onChangeText={(whenToCall) =>
                    setDraft((prev) => ({ ...prev, whenToCall }))
                  }
                  placeholder="Signals and situations when teammates should bring in this Engineer"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  multiline
                  numberOfLines={3}
                  editable={!busy}
                  style={themedMultilineStyle}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={[styles.fieldLabel, { color: theme.colors.foreground }]}>
                  What Not to Do
                </Text>
                <TextInput
                  value={draft.whatNotToDo}
                  onChangeText={(whatNotToDo) =>
                    setDraft((prev) => ({ ...prev, whatNotToDo }))
                  }
                  placeholder="Boundaries, out-of-scope tasks, and pitfalls to avoid"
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

        <SettingsSection title="Model & Provider">
          <SettingsCard>
            <SettingsSelect
              label="Configuration source"
              value={draft.modelConfigMode}
              options={MODEL_CONFIG_MODE_OPTIONS}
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
                label="Paseo Agent Profile"
                hint={
                  profilesQuery.data && profilesQuery.data.length === 0
                    ? "No Agent Profiles found on this host. Switch to Custom provider & model or create a profile in Paseo settings."
                    : undefined
                }
                value={draft.agentProfileId || EMPTY_VALUE}
                options={profileOptions}
                disabled={busy}
                onValueChange={(nextId) => {
                  setDraft((prev) => ({
                    ...prev,
                    agentProfileId: nextId === EMPTY_VALUE ? "" : nextId,
                  }));
                }}
              />
            ) : (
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
                    const provider = nextProvider === EMPTY_VALUE ? "" : nextProvider;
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
                    label="Model"
                    value={draft.model || EMPTY_VALUE}
                    options={modelOptions}
                    disabled={busy}
                    onValueChange={(nextModel) => {
                      setDraft((prev) => ({
                        ...prev,
                        model: nextModel === EMPTY_VALUE ? "" : nextModel,
                        thinkingOptionId: "",
                      }));
                    }}
                  />
                ) : null}

                {draft.provider ? (
                  <SettingsSelect
                    label="Mode"
                    value={draft.modeId || EMPTY_VALUE}
                    options={modeOptions}
                    disabled={busy}
                    onValueChange={(nextMode) => {
                      setDraft((prev) => ({
                        ...prev,
                        modeId: nextMode === EMPTY_VALUE ? "" : nextMode,
                      }));
                    }}
                  />
                ) : null}

                {draft.provider &&
                (thinkingOptions.length > 1 || draft.thinkingOptionId.length > 0) ? (
                  <SettingsSelect
                    label="Thinking"
                    value={draft.thinkingOptionId || EMPTY_VALUE}
                    options={thinkingOptions}
                    disabled={busy}
                    onValueChange={(nextThinking) => {
                      setDraft((prev) => ({
                        ...prev,
                        thinkingOptionId:
                          nextThinking === EMPTY_VALUE ? "" : nextThinking,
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
                          : EMPTY_VALUE;
                      const selectOpts = ensureOptionPresent(
                        [
                          { label: "Provider default", value: EMPTY_VALUE },
                          ...control.choices.map((choice) => ({
                            label: choice.label,
                            value: choice.value,
                          })),
                        ],
                        currentSelect,
                        `${currentSelect} (saved)`,
                      );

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
                              nextVal === EMPTY_VALUE ? undefined : nextVal,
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

        <SettingsSection title="Memory & Skills">
          <SettingsCard>
            <CollapsibleSectionHeader
              theme={theme}
              title="Global Memory & Skills"
              summaryLabel={globalKnowledgeSummaryLabel}
              summaryTone={globalKnowledgeSummaryTone}
              expanded={knowledgeSectionExpanded}
              accessibilityLabel={`Global Memory & Skills, ${globalKnowledgeSummaryLabel}`}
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
                  label="Global Memory & Decisions"
                  hint="Keep global memory.md and decisions.md across projects."
                  value={globalMemoryOn}
                  disabled={busy}
                  onValueChange={(nextVal) => {
                    setDraft((prev) => {
                      const next = { ...prev };
                      if (nextVal && engineer?.globalMemoryEnabled === undefined) {
                        delete next.globalMemoryEnabled;
                      } else {
                        next.globalMemoryEnabled = nextVal;
                      }
                      return next;
                    });
                  }}
                />

                <SettingsSwitch
                  label="Global Skills"
                  hint="Use this Engineer's global skills across projects."
                  value={globalSkillsOn}
                  disabled={busy}
                  onValueChange={(nextVal) => {
                    setDraft((prev) => {
                      const next = { ...prev };
                      if (nextVal && engineer?.globalSkillsEnabled === undefined) {
                        delete next.globalSkillsEnabled;
                      } else {
                        next.globalSkillsEnabled = nextVal;
                      }
                      return next;
                    });
                  }}
                />

                {isEditing ? (
                  <SettingsAction
                    label="Global Knowledge Files"
                    hint={
                      hasUnsavedKnowledgeToggles
                        ? "Save to apply toggle changes."
                        : "Open memory, decisions, skills, dreaming, and undo history."
                    }
                    actionLabel="Manage Knowledge"
                    disabled={busy}
                    onPress={() => setKnowledgeOpen(true)}
                  />
                ) : (
                  <SettingsRow
                    label="Global Knowledge Files"
                    hint="Save first to manage files."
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
          title={`${engineer.name} · Global Knowledge`}
          subtitle={`@${engineer.slug} · Global scope`}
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
