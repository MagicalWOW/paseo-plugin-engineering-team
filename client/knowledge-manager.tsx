import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type {
  KnowledgeFile,
  KnowledgeItem,
  KnowledgeTarget,
  MemoryTarget,
} from "../shared/types";
import {
  defaultEnglishT,
  type TeamTranslator,
  useTeamTranslation,
} from "./i18n";
import { JournalView } from "./journal-view";
import {
  formatBytes,
  formatKnowledgeFileLabel,
  getErrorMessage,
  isConflictError,
  knowledgeFileKey,
  knowledgeFilesEqual,
  knowledgeTargetSignature,
  normalizeKnowledgeTarget,
  useDreamStart,
  useKnowledgeDelete,
  useKnowledgeList,
  useKnowledgeRead,
  useKnowledgeWrite,
  useSharedSkillSetEnabled,
} from "./knowledge-data";
import { DiscardConfirmation, TeamDialog } from "./team-dialog";
import { MONOSPACE_FONT, TeamErrorBanner, TeamLoadingBox } from "./team-ui";

type KnowledgeSectionTab = "memory" | "skills" | "history";

const ID_REGEX = /^[a-z0-9][a-z0-9_-]*$/;
const EMPTY_ITEMS: readonly KnowledgeItem[] = [];

type PendingNavigation =
  | { kind: "file"; file: KnowledgeFile; starterTemplate?: string }
  | { kind: "tab"; tab: KnowledgeSectionTab }
  | { kind: "close" };

export type KnowledgeNavigationKind = PendingNavigation["kind"];

export interface KnowledgeEditorDirtyState {
  hasSelectedFile: boolean;
  editorText: string;
  loadedText: string;
  hasStagedTemplate: boolean;
}

export interface KnowledgeInlineDraftState {
  creatingTopic: boolean;
  newTopicId: string;
  creatingSkill: boolean;
  newSkillId: string;
  addingFileForSkillId: string | null;
  newSkillFilePath: string;
}

export interface KnowledgeDirtyAssessmentInput
  extends KnowledgeEditorDirtyState,
    KnowledgeInlineDraftState {
  readLoading: boolean;
  readFailed: boolean;
  navigationKind?: KnowledgeNavigationKind;
}

export interface KnowledgeDirtyAssessment {
  editorDirty: boolean;
  hasInlineInput: boolean;
  hasUnsavedWorkForClose: boolean;
  canSaveBeforeProceeding: boolean;
}

export function hasUnsavedKnowledgeEditorChanges(
  state: KnowledgeEditorDirtyState,
): boolean {
  if (!state.hasSelectedFile) return false;
  return state.hasStagedTemplate || state.editorText !== state.loadedText;
}

export function hasUnfinishedKnowledgeInlineInput(
  state: KnowledgeInlineDraftState,
): boolean {
  return (
    (state.creatingTopic && state.newTopicId.trim().length > 0) ||
    (state.creatingSkill && state.newSkillId.trim().length > 0) ||
    (state.addingFileForSkillId !== null &&
      state.newSkillFilePath.trim().length > 0)
  );
}

export function isPendingKnowledgeNavigationDirty(
  assessment: Pick<
    KnowledgeDirtyAssessment,
    "editorDirty" | "hasUnsavedWorkForClose"
  >,
  kind: KnowledgeNavigationKind,
): boolean {
  return kind === "file"
    ? assessment.editorDirty
    : assessment.hasUnsavedWorkForClose;
}

export function assessKnowledgeDirtyState(
  state: KnowledgeDirtyAssessmentInput,
): KnowledgeDirtyAssessment {
  const editorDirty = hasUnsavedKnowledgeEditorChanges(state);
  const hasInlineInput = hasUnfinishedKnowledgeInlineInput(state);
  const hasUnsavedWorkForClose = editorDirty || hasInlineInput;
  const navigationKind = state.navigationKind ?? "close";
  const canSaveBeforeProceeding =
    editorDirty &&
    (navigationKind === "file" || !hasInlineInput) &&
    state.hasSelectedFile &&
    !state.readLoading &&
    !state.readFailed;

  return {
    editorDirty,
    hasInlineInput,
    hasUnsavedWorkForClose,
    canSaveBeforeProceeding,
  };
}

export function buildKnowledgeConfirmationMessage(
  options: {
    kind: PendingNavigation["kind"];
    fileLabel: string | null;
    editorDirty: boolean;
    hasInlineInput: boolean;
    canSaveBeforeProceeding: boolean;
  },
  t: TeamTranslator = defaultEnglishT,
): string {
  const fileName = options.fileLabel ?? t("knowledge.currentFileFallback");
  if (options.kind === "file") {
    return options.canSaveBeforeProceeding
      ? t("knowledge.confirmContinueWithSave", { fileName })
      : t("knowledge.confirmContinueNoSave", { fileName });
  }
  const isClose = options.kind === "close";
  if (options.editorDirty && options.hasInlineInput) {
    return t(
      isClose ? "knowledge.confirmCloseBoth" : "knowledge.confirmTabBoth",
      { fileName },
    );
  }
  if (options.editorDirty) {
    return t(
      isClose
        ? options.canSaveBeforeProceeding
          ? "knowledge.confirmCloseWithSave"
          : "knowledge.confirmCloseNoSave"
        : options.canSaveBeforeProceeding
          ? "knowledge.confirmContinueWithSave"
          : "knowledge.confirmContinueNoSave",
      { fileName },
    );
  }
  return t(
    isClose
      ? "knowledge.confirmCloseInlineOnly"
      : "knowledge.confirmTabInlineOnly",
  );
}

const CORE_MEMORY_FILES: readonly {
  file: KnowledgeFile;
  label: string;
  hintKey:
    | "knowledge.coreHintMemory"
    | "knowledge.coreHintDecisions"
    | "knowledge.coreHintArchive";
}[] = [
  {
    file: { kind: "memory" },
    label: "memory.md",
    hintKey: "knowledge.coreHintMemory",
  },
  {
    file: { kind: "decisions" },
    label: "decisions.md",
    hintKey: "knowledge.coreHintDecisions",
  },
  {
    file: { kind: "archive" },
    label: "decisions-archive.md",
    hintKey: "knowledge.coreHintArchive",
  },
];

function validateSkillFilePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned) return null;
  if (cleaned.startsWith("/") || cleaned.endsWith("/")) return null;
  const segments = cleaned.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      return null;
    }
  }
  return cleaned;
}

function buildStarterSkillTemplate(skillId: string): string {
  return `---\nname: ${skillId}\ndescription: ""\n---\n\n# ${skillId}\n\n`;
}

const SCOPE_LABEL_KEYS = {
  project: "knowledge.scopeProject",
  global: "knowledge.scopeGlobal",
  shared: "knowledge.scopeShared",
} as const;

const DREAM_STATUS_META = {
  queued: { key: "knowledge.dreamStatusQueued", tone: "warning" },
  running: { key: "knowledge.dreamStatusRunning", tone: "warning" },
  completed: { key: "knowledge.dreamStatusCompleted", tone: "success" },
  failed: { key: "knowledge.dreamStatusFailed", tone: "danger" },
  canceled: { key: "knowledge.dreamStatusCanceled", tone: "muted" },
  idle: { key: "knowledge.dreamStatusIdle", tone: "muted" },
} as const;

function InlineCreateForm({
  value,
  onChangeText,
  placeholder,
  error,
  submitLabel,
  cancelLabel,
  onCancel,
  onSubmit,
  theme,
  bordered = true,
}: {
  value: string;
  onChangeText(text: string): void;
  placeholder: string;
  error: string | null;
  submitLabel: string;
  cancelLabel: string;
  onCancel(): void;
  onSubmit(): void;
  theme: PluginTheme;
  bordered?: boolean;
}) {
  return (
    <View
      style={
        bordered
          ? [
              styles.inlineForm,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]
          : styles.addSubfileForm
      }
    >
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={onSubmit}
        style={[
          styles.inlineInput,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
            color: theme.colors.foreground,
          },
        ]}
      />
      {error ? (
        <Text
          style={[styles.inlineFormError, { color: theme.colors.statusDanger }]}
        >
          {error}
        </Text>
      ) : null}
      <View style={styles.inlineFormActions}>
        <Pressable
          accessibilityRole="button"
          onPress={onCancel}
          style={[
            styles.secondaryBtn,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}
          >
            {cancelLabel}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          onPress={onSubmit}
          style={[styles.primaryBtn, { backgroundColor: theme.colors.accent }]}
        >
          <Text
            style={[
              styles.primaryBtnText,
              { color: theme.colors.accentForeground },
            ]}
          >
            {submitLabel}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

interface SkillGroup {
  id: string;
  skillMd: KnowledgeItem | null;
  files: KnowledgeItem[];
}

const MemorySidebar = memo(function MemorySidebar({
  compact,
  theme,
  t,
  itemsByKey,
  topicItems,
  selectedFileKey,
  creatingTopic,
  newTopicId,
  topicInputError,
  onToggleCreateTopic,
  onChangeTopicId,
  onCancelCreateTopic,
  onCreateTopic,
  onSelectFile,
}: {
  compact: boolean;
  theme: PluginTheme;
  t: TeamTranslator;
  itemsByKey: ReadonlyMap<string, KnowledgeItem>;
  topicItems: readonly KnowledgeItem[];
  selectedFileKey: string | null;
  creatingTopic: boolean;
  newTopicId: string;
  topicInputError: string | null;
  onToggleCreateTopic(): void;
  onChangeTopicId(text: string): void;
  onCancelCreateTopic(): void;
  onCreateTopic(): void;
  onSelectFile(file: KnowledgeFile): void;
}) {
  return (
    <View style={compact ? styles.sidebarCompact : styles.sidebarWide}>
      <Text style={[styles.groupLabel, { color: theme.colors.foregroundMuted }]}>
        {t("knowledge.coreFiles")}
      </Text>
      <View style={styles.fileList}>
        {CORE_MEMORY_FILES.map((entry) => {
          const key = knowledgeFileKey(entry.file);
          const item = itemsByKey.get(key) ?? null;
          const selected = selectedFileKey === key;

          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              onPress={() => onSelectFile(entry.file)}
              style={[
                styles.fileRow,
                {
                  backgroundColor: selected
                    ? theme.colors.surface2
                    : theme.colors.surface1,
                  borderColor: selected
                    ? theme.colors.accent
                    : theme.colors.border,
                },
              ]}
            >
              <View style={styles.fileRowTop}>
                <Text
                  numberOfLines={1}
                  style={[styles.fileRowTitle, { color: theme.colors.foreground }]}
                >
                  {entry.label}
                </Text>
                <Text
                  style={[
                    styles.fileRowSize,
                    { color: theme.colors.foregroundMuted },
                  ]}
                >
                  {item ? formatBytes(item.bytes) : t("knowledge.notCreated")}
                </Text>
              </View>
              <Text
                numberOfLines={1}
                style={[styles.fileRowHint, { color: theme.colors.foregroundMuted }]}
              >
                {t(entry.hintKey)}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.groupHeaderRow}>
        <Text style={[styles.groupLabel, { color: theme.colors.foregroundMuted }]}>
          {t("knowledge.topicsCount", { count: topicItems.length })}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={onToggleCreateTopic}
          style={[
            styles.inlineAddBtn,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Plus" size={12} color={theme.colors.accent} />
          <Text style={[styles.inlineAddText, { color: theme.colors.foreground }]}>
            {t("knowledge.newTopic")}
          </Text>
        </Pressable>
      </View>

      {creatingTopic ? (
        <InlineCreateForm
          value={newTopicId}
          onChangeText={onChangeTopicId}
          placeholder="topic-slug"
          error={topicInputError}
          submitLabel={t("common.open")}
          cancelLabel={t("common.cancel")}
          onCancel={onCancelCreateTopic}
          onSubmit={onCreateTopic}
          theme={theme}
        />
      ) : null}

      {topicItems.length === 0 ? (
        <Text
          style={[styles.emptyListNote, { color: theme.colors.foregroundMuted }]}
        >
          {t("knowledge.noTopicsYet")}
        </Text>
      ) : (
        <View style={styles.fileList}>
          {topicItems.map((item) => {
            const key = knowledgeFileKey(item.file);
            const selected = selectedFileKey === key;
            return (
              <Pressable
                key={key}
                accessibilityRole="button"
                onPress={() => onSelectFile(item.file)}
                style={[
                  styles.fileRow,
                  {
                    backgroundColor: selected
                      ? theme.colors.surface2
                      : theme.colors.surface1,
                    borderColor: selected
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.fileRowTop}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.fileRowTitle,
                      { color: theme.colors.foreground },
                    ]}
                  >
                    {formatKnowledgeFileLabel(item.file)}
                  </Text>
                  <Text
                    style={[
                      styles.fileRowSize,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {formatBytes(item.bytes)}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
});

const SkillsSidebar = memo(function SkillsSidebar({
  compact,
  theme,
  t,
  scope,
  skillGroups,
  selectedFileKey,
  creatingSkill,
  newSkillId,
  skillInputError,
  addingFileForSkillId,
  newSkillFilePath,
  skillFileInputError,
  togglingSkillId,
  togglePending,
  onToggleCreateSkill,
  onChangeSkillId,
  onCancelCreateSkill,
  onCreateSkill,
  onStartAddFile,
  onChangeSkillFilePath,
  onCancelAddFile,
  onCreateSkillFile,
  onToggleSharedSkill,
  onSelectFile,
}: {
  compact: boolean;
  theme: PluginTheme;
  t: TeamTranslator;
  scope: KnowledgeTarget["scope"];
  skillGroups: readonly SkillGroup[];
  selectedFileKey: string | null;
  creatingSkill: boolean;
  newSkillId: string;
  skillInputError: string | null;
  addingFileForSkillId: string | null;
  newSkillFilePath: string;
  skillFileInputError: string | null;
  togglingSkillId: string | null;
  togglePending: boolean;
  onToggleCreateSkill(): void;
  onChangeSkillId(text: string): void;
  onCancelCreateSkill(): void;
  onCreateSkill(): void;
  onStartAddFile(skillId: string): void;
  onChangeSkillFilePath(text: string): void;
  onCancelAddFile(): void;
  onCreateSkillFile(skillId: string): void;
  onToggleSharedSkill(group: SkillGroup): void;
  onSelectFile(file: KnowledgeFile): void;
}) {
  const isShared = scope === "shared";
  const scopeLabel = t(SCOPE_LABEL_KEYS[scope]);

  return (
    <View style={compact ? styles.sidebarCompact : styles.sidebarWide}>
      <View style={styles.groupHeaderRow}>
        <Text style={[styles.groupLabel, { color: theme.colors.foregroundMuted }]}>
          {t("knowledge.skillsCount", { count: skillGroups.length })}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={onToggleCreateSkill}
          style={[
            styles.inlineAddBtn,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Plus" size={12} color={theme.colors.accent} />
          <Text style={[styles.inlineAddText, { color: theme.colors.foreground }]}>
            {t("knowledge.newSkill")}
          </Text>
        </Pressable>
      </View>

      {creatingSkill ? (
        <InlineCreateForm
          value={newSkillId}
          onChangeText={onChangeSkillId}
          placeholder="skill-id"
          error={skillInputError}
          submitLabel={t("common.create")}
          cancelLabel={t("common.cancel")}
          onCancel={onCancelCreateSkill}
          onSubmit={onCreateSkill}
          theme={theme}
        />
      ) : null}

      {skillGroups.length === 0 ? (
        <View
          style={[
            styles.emptySkillBox,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            style={[styles.emptyListNote, { color: theme.colors.foregroundMuted }]}
          >
            {t("knowledge.noSkillsYet")}
          </Text>
        </View>
      ) : (
        <View style={styles.skillCardsList}>
          {skillGroups.map((group) => {
            const isEnabled = group.skillMd?.enabled === true;
            const isPendingApproval =
              isShared && group.skillMd?.enabled === false;
            const togglingThis = togglingSkillId === group.id;

            return (
              <View
                key={group.id}
                style={[
                  styles.skillCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: isPendingApproval
                      ? theme.colors.statusWarning
                      : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.skillCardHeader}>
                  <View style={styles.skillCardTitleCol}>
                    <View style={styles.skillTitleBadges}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.skillName,
                          { color: theme.colors.foreground },
                        ]}
                      >
                        {group.id}
                      </Text>
                      {isPendingApproval || (isShared && isEnabled) ? (
                        <View
                          style={[
                            styles.statusBadge,
                            {
                              backgroundColor: theme.colors.surface2,
                              borderColor: isPendingApproval
                                ? theme.colors.statusWarning
                                : theme.colors.statusSuccess,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.statusBadgeText,
                              {
                                color: isPendingApproval
                                  ? theme.colors.statusWarning
                                  : theme.colors.statusSuccess,
                              },
                            ]}
                          >
                            {isPendingApproval
                              ? t("common.pending")
                              : t("common.active")}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      style={[
                        styles.skillScopeLabel,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {scopeLabel}
                    </Text>
                  </View>

                  {isShared && group.skillMd ? (
                    <Pressable
                      accessibilityRole="switch"
                      accessibilityState={{
                        checked: isEnabled,
                        disabled: togglingThis || togglePending,
                      }}
                      accessibilityLabel={
                        isEnabled
                          ? t("knowledge.disableSkillA11y", { id: group.id })
                          : t("knowledge.activateSkillA11y", { id: group.id })
                      }
                      disabled={togglingThis || togglePending}
                      onPress={() => onToggleSharedSkill(group)}
                      style={[
                        styles.activateBtn,
                        {
                          backgroundColor: isEnabled
                            ? theme.colors.surface2
                            : theme.colors.accent,
                          borderColor: isEnabled
                            ? theme.colors.border
                            : theme.colors.accent,
                          opacity: togglingThis || togglePending ? 0.6 : 1,
                        },
                      ]}
                    >
                      {togglingThis ? (
                        <ActivityIndicator
                          size="small"
                          color={
                            isEnabled
                              ? theme.colors.foreground
                              : theme.colors.accentForeground
                          }
                        />
                      ) : null}
                      <Text
                        style={[
                          styles.activateBtnText,
                          {
                            color: isEnabled
                              ? theme.colors.foreground
                              : theme.colors.accentForeground,
                          },
                        ]}
                      >
                        {isEnabled
                          ? t("knowledge.disable")
                          : t("knowledge.activate")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {group.skillMd?.description ? (
                  <Text
                    numberOfLines={2}
                    style={[
                      styles.skillDescription,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {group.skillMd.description}
                  </Text>
                ) : null}

                <View style={styles.skillFilesTree}>
                  {group.files.map((item) => {
                    if (item.file.kind !== "skill") return null;
                    const key = knowledgeFileKey(item.file);
                    const selected = selectedFileKey === key;
                    return (
                      <Pressable
                        key={key}
                        accessibilityRole="button"
                        onPress={() => onSelectFile(item.file)}
                        style={[
                          styles.treeFileRow,
                          {
                            backgroundColor: selected
                              ? theme.colors.surface2
                              : theme.colors.surface0,
                            borderColor: selected
                              ? theme.colors.accent
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <Icon
                          name={
                            item.file.path === "SKILL.md"
                              ? "BookOpen"
                              : "FileText"
                          }
                          size={12}
                          color={
                            selected
                              ? theme.colors.accent
                              : theme.colors.foregroundMuted
                          }
                        />
                        <Text
                          numberOfLines={1}
                          ellipsizeMode="middle"
                          style={[
                            styles.treeFilePath,
                            { color: theme.colors.foreground },
                          ]}
                        >
                          {item.file.path}
                        </Text>
                        <Text
                          style={[
                            styles.fileRowSize,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {formatBytes(item.bytes)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {addingFileForSkillId === group.id ? (
                  <InlineCreateForm
                    value={newSkillFilePath}
                    onChangeText={onChangeSkillFilePath}
                    placeholder="references/guide.md"
                    error={skillFileInputError}
                    submitLabel={t("common.add")}
                    cancelLabel={t("common.cancel")}
                    onCancel={onCancelAddFile}
                    onSubmit={() => onCreateSkillFile(group.id)}
                    theme={theme}
                    bordered={false}
                  />
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => onStartAddFile(group.id)}
                    style={styles.addFileLink}
                  >
                    <Icon
                      name="Plus"
                      size={11}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text
                      style={[
                        styles.addFileLinkText,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      {t("knowledge.addSupportingFile")}
                    </Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
});

export interface KnowledgeManagerDialogOptions {
  open: boolean;
  title: string;
  subtitle?: string;
  platform: PluginHostProps["layout"]["platform"];
  maxWidth?: number;
  onRequestClose(): void;
}

export interface KnowledgeManagerProps {
  hostId: string;
  target: KnowledgeTarget | null;
  unsavedHint?: string;
  pendingToggleNotice?: string;
  dialog?: KnowledgeManagerDialogOptions;
  theme: PluginTheme;
  compact: boolean;
  active?: boolean;
}

export function KnowledgeManager({
  hostId,
  target,
  unsavedHint,
  pendingToggleNotice,
  dialog,
  theme,
  compact,
  active = true,
}: KnowledgeManagerProps) {
  const { t } = useTeamTranslation();
  const toast = useToast();
  const targetSig = knowledgeTargetSignature(hostId, target);
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetSig captures all normalized target fields
  const normalizedTarget = useMemo(
    () => (target ? normalizeKnowledgeTarget(target) : null),
    [targetSig],
  );
  const hasMemoryTab =
    normalizedTarget !== null && normalizedTarget.scope !== "shared";
  const effectiveActive = dialog ? dialog.open && active : active;
  const dialogOpen = dialog?.open;

  const [activeTab, setActiveTab] = useState<KnowledgeSectionTab>(() =>
    normalizedTarget?.scope === "shared" ? "skills" : "memory",
  );
  const [selectedFile, setSelectedFile] = useState<KnowledgeFile | null>(null);
  const [stagedTemplateKey, setStagedTemplateKey] = useState<string | null>(
    null,
  );
  const [editorText, setEditorText] = useState("");
  const [loadedText, setLoadedText] = useState("");
  const [loadedRevision, setLoadedRevision] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorConflict, setEditorConflict] = useState(false);
  const [remoteUpdatedWhileDirty, setRemoteUpdatedWhileDirty] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pendingNavigation, setPendingNavigation] =
    useState<PendingNavigation | null>(null);

  const [creatingTopic, setCreatingTopic] = useState(false);
  const [newTopicId, setNewTopicId] = useState("");
  const [topicInputError, setTopicInputError] = useState<string | null>(null);

  const [creatingSkill, setCreatingSkill] = useState(false);
  const [newSkillId, setNewSkillId] = useState("");
  const [skillInputError, setSkillInputError] = useState<string | null>(null);

  const [addingFileForSkillId, setAddingFileForSkillId] = useState<string | null>(
    null,
  );
  const [newSkillFilePath, setNewSkillFilePath] = useState("");
  const [skillFileInputError, setSkillFileInputError] = useState<string | null>(
    null,
  );

  const [skillToggleError, setSkillToggleError] = useState<string | null>(null);
  const [togglingSkillId, setTogglingSkillId] = useState<string | null>(null);
  const [dreamError, setDreamError] = useState<string | null>(null);

  const targetSigRef = useRef(targetSig);
  targetSigRef.current = targetSig;
  const selectedFileKey = selectedFile ? knowledgeFileKey(selectedFile) : null;
  const selectedFileKeyRef = useRef(selectedFileKey);
  selectedFileKeyRef.current = selectedFileKey;
  const wasActiveRef = useRef(effectiveActive);

  const listQuery = useKnowledgeList(
    hostId,
    normalizedTarget,
    effectiveActive && normalizedTarget !== null,
  );
  const readQuery = useKnowledgeRead(
    hostId,
    normalizedTarget,
    selectedFile,
    effectiveActive && normalizedTarget !== null && selectedFile !== null,
  );
  const latestReadDataRef = useRef<typeof readQuery.data>(readQuery.data);
  latestReadDataRef.current = readQuery.data;
  const lastSyncedReadDataRef = useRef<typeof readQuery.data>(undefined);
  const { refetch: refetchList } = listQuery;
  const { refetch: refetchRead } = readQuery;
  const writeMutation = useKnowledgeWrite();
  const deleteMutation = useKnowledgeDelete();
  const sharedSkillToggle = useSharedSkillSetEnabled();
  const dreamStart = useDreamStart();

  const hasStagedTemplate =
    selectedFileKey !== null && stagedTemplateKey === selectedFileKey;
  const editorBusy = writeMutation.isPending || deleteMutation.isPending;
  const readFailed = Boolean(readQuery.error);
  const dirtyState = assessKnowledgeDirtyState({
    hasSelectedFile: selectedFile !== null,
    editorText,
    loadedText,
    hasStagedTemplate,
    creatingTopic,
    newTopicId,
    creatingSkill,
    newSkillId,
    addingFileForSkillId,
    newSkillFilePath,
    readLoading: readQuery.isLoading,
    readFailed,
    navigationKind: pendingNavigation?.kind,
  });
  const editorDirty = dirtyState.editorDirty;
  const isPendingNavigationActive =
    pendingNavigation !== null &&
    isPendingKnowledgeNavigationDirty(dirtyState, pendingNavigation.kind);

  // Clear any pending confirmation whenever the dialog closes or reopens.
  useEffect(() => {
    setPendingNavigation(null);
  }, [dialogOpen]);

  // Clear stale pendingNavigation when its trigger condition is no longer dirty.
  useEffect(() => {
    if (pendingNavigation !== null && !isPendingNavigationActive) {
      setPendingNavigation(null);
    }
  }, [pendingNavigation, isPendingNavigationActive]);

  // Reset all view/editor state when switching targets or host.
  useEffect(() => {
    setActiveTab(normalizedTarget?.scope === "shared" ? "skills" : "memory");
    clearSelectedEditorState();
    clearInlineCreationForms();
    setSkillToggleError(null);
    setTogglingSkillId(null);
    setDreamError(null);
  }, [targetSig, normalizedTarget?.scope]);

  // Clear sticky dream error when dream status advances cleanly.
  const dreamStatusValue = listQuery.data?.dream?.status;
  useEffect(() => {
    if (
      dreamStatusValue === "queued" ||
      dreamStatusValue === "running" ||
      dreamStatusValue === "completed"
    ) {
      setDreamError(null);
    }
  }, [dreamStatusValue]);

  // Refresh data whenever the container/dialog opens.
  useEffect(() => {
    const justOpened = effectiveActive && !wasActiveRef.current;
    wasActiveRef.current = effectiveActive;
    if (justOpened && normalizedTarget) {
      void refetchList();
      if (selectedFile && !editorDirty) {
        void refetchRead();
      }
    }
  }, [
    effectiveActive,
    editorDirty,
    normalizedTarget,
    refetchList,
    refetchRead,
    selectedFile,
  ]);

  // Sync loaded file content into the editor when not dirty (never overwrite user's unsaved edits).
  useEffect(() => {
    if (!selectedFile || !readQuery.data) return;
    const currentKey = knowledgeFileKey(selectedFile);
    if (selectedFileKeyRef.current !== currentKey) return;
    if (readQuery.data === lastSyncedReadDataRef.current) return;

    const serverText = readQuery.data.text;
    const serverRevision = readQuery.data.revision;

    if (!editorDirty) {
      lastSyncedReadDataRef.current = readQuery.data;
      const nextText = serverText ?? "";
      setEditorText(nextText);
      setLoadedText(nextText);
      setLoadedRevision(serverRevision);
      setRemoteUpdatedWhileDirty(false);
      setEditorConflict(false);
    } else if (serverRevision !== loadedRevision) {
      setRemoteUpdatedWhileDirty(true);
    }
  }, [editorDirty, loadedRevision, readQuery.data, selectedFile]);

  const items = listQuery.data?.items ?? EMPTY_ITEMS;

  const { itemsByKey, topicItems, skillGroups } = useMemo(() => {
    const byKey = new Map<string, KnowledgeItem>();
    const topics: KnowledgeItem[] = [];
    const grouped = new Map<string, SkillGroup>();

    for (const item of items) {
      byKey.set(knowledgeFileKey(item.file), item);
      if (item.file.kind === "topic") {
        topics.push(item);
      } else if (item.file.kind === "skill") {
        let group = grouped.get(item.file.id);
        if (!group) {
          group = { id: item.file.id, skillMd: null, files: [] };
          grouped.set(item.file.id, group);
        }
        group.files.push(item);
        if (item.file.path === "SKILL.md") {
          group.skillMd = item;
        }
      }
    }

    topics.sort((a, b) =>
      a.file.kind === "topic" && b.file.kind === "topic"
        ? a.file.id.localeCompare(b.file.id)
        : 0,
    );
    const skills = Array.from(grouped.values()).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    for (const group of skills) {
      group.files.sort((a, b) => {
        if (a.file.kind !== "skill" || b.file.kind !== "skill") return 0;
        if (a.file.path === "SKILL.md") return -1;
        if (b.file.path === "SKILL.md") return 1;
        return a.file.path.localeCompare(b.file.path);
      });
    }

    return { itemsByKey: byKey, topicItems: topics, skillGroups: skills };
  }, [items]);

  const savedMemoryEnabled = listQuery.data?.memoryEnabled === true;
  const savedSkillsEnabled = listQuery.data?.skillsEnabled === true;
  const dreamState = listQuery.data?.dream ?? null;
  const dreamBusy =
    dreamState?.status === "queued" || dreamState?.status === "running";
  const dreamSpec = DREAM_STATUS_META[dreamState?.status ?? "idle"];

  function clearInlineCreationForms() {
    setCreatingTopic(false);
    setNewTopicId("");
    setTopicInputError(null);
    setCreatingSkill(false);
    setNewSkillId("");
    setSkillInputError(null);
    setAddingFileForSkillId(null);
    setNewSkillFilePath("");
    setSkillFileInputError(null);
  }

  function applySelectFile(file: KnowledgeFile, starterTemplate?: string) {
    const key = knowledgeFileKey(file);
    lastSyncedReadDataRef.current = undefined;
    setSelectedFile(file);
    setStagedTemplateKey(starterTemplate !== undefined ? key : null);
    setEditorText(starterTemplate ?? "");
    setLoadedText("");
    setLoadedRevision(null);
    setPreviewMode(false);
    setEditorError(null);
    setEditorConflict(false);
    setRemoteUpdatedWhileDirty(false);
    setConfirmingDelete(false);
    setPendingNavigation(null);
  }

  function clearSelectedEditorState() {
    lastSyncedReadDataRef.current = undefined;
    setSelectedFile(null);
    setStagedTemplateKey(null);
    setEditorText("");
    setLoadedText("");
    setLoadedRevision(null);
    setPreviewMode(false);
    setEditorError(null);
    setEditorConflict(false);
    setRemoteUpdatedWhileDirty(false);
    setConfirmingDelete(false);
    setPendingNavigation(null);
  }

  function selectFile(file: KnowledgeFile, starterTemplate?: string) {
    // Clicking the already-selected file row is a no-op so unsaved edits are never wiped.
    if (
      selectedFile &&
      knowledgeFilesEqual(selectedFile, file) &&
      starterTemplate === undefined
    ) {
      return;
    }
    if (editorDirty) {
      setPendingNavigation({ kind: "file", file, starterTemplate });
      return;
    }
    applySelectFile(file, starterTemplate);
  }

  function applyTabSwitch(nextTab: KnowledgeSectionTab) {
    const switchingEditorScope =
      (activeTab === "memory" && nextTab === "skills") ||
      (activeTab === "skills" && nextTab === "memory");
    setActiveTab(nextTab);
    setConfirmingDelete(false);
    setPendingNavigation(null);
    clearInlineCreationForms();
    if (switchingEditorScope) {
      clearSelectedEditorState();
    }
  }

  function requestTabSwitch(nextTab: KnowledgeSectionTab) {
    if (nextTab === activeTab) return;
    if (dirtyState.editorDirty || dirtyState.hasInlineInput) {
      setPendingNavigation({ kind: "tab", tab: nextTab });
      return;
    }
    applyTabSwitch(nextTab);
  }

  function executePendingNavigation(nav: PendingNavigation) {
    if (nav.kind === "file") {
      applySelectFile(nav.file, nav.starterTemplate);
    } else if (nav.kind === "tab") {
      applyTabSwitch(nav.tab);
    } else {
      clearSelectedEditorState();
      clearInlineCreationForms();
      dialog?.onRequestClose();
    }
  }

  function handleDialogRequestClose() {
    if (!dialog?.open || editorBusy) return;
    if (isPendingNavigationActive) {
      setPendingNavigation(null);
      return;
    }
    if (dirtyState.hasUnsavedWorkForClose) {
      setPendingNavigation({ kind: "close" });
      return;
    }
    dialog.onRequestClose();
  }

  async function handleSaveAndProceed(nav: PendingNavigation) {
    const saved = await handleSaveFile();
    if (saved) {
      executePendingNavigation(nav);
    } else {
      setPendingNavigation(null);
    }
  }

  function handleCreateTopic() {
    const clean = newTopicId.trim().toLowerCase();
    if (!clean || !ID_REGEX.test(clean)) {
      setTopicInputError(
        t("knowledge.invalidSlugId", { example: "architecture" }),
      );
      return;
    }
    const file: KnowledgeFile = { kind: "topic", id: clean };
    const exists = itemsByKey.has(knowledgeFileKey(file));
    setTopicInputError(null);
    setCreatingTopic(false);
    setNewTopicId("");
    selectFile(file, exists ? undefined : `# ${clean}\n\n`);
  }

  function handleCreateSkill() {
    const clean = newSkillId.trim().toLowerCase();
    if (!clean || !ID_REGEX.test(clean)) {
      setSkillInputError(
        t("knowledge.invalidSlugId", { example: "code-review" }),
      );
      return;
    }
    const file: KnowledgeFile = { kind: "skill", id: clean, path: "SKILL.md" };
    const exists = itemsByKey.has(knowledgeFileKey(file));
    setSkillInputError(null);
    setCreatingSkill(false);
    setNewSkillId("");
    selectFile(file, exists ? undefined : buildStarterSkillTemplate(clean));
  }

  function handleCreateSkillFile(skillId: string) {
    const validPath = validateSkillFilePath(newSkillFilePath);
    if (!validPath) {
      setSkillFileInputError(t("knowledge.invalidSkillFilePath"));
      return;
    }
    const file: KnowledgeFile = { kind: "skill", id: skillId, path: validPath };
    const exists = itemsByKey.has(knowledgeFileKey(file));
    setSkillFileInputError(null);
    setAddingFileForSkillId(null);
    setNewSkillFilePath("");
    selectFile(file, exists ? undefined : "");
  }

  async function handleSaveFile(): Promise<boolean> {
    if (
      !normalizedTarget ||
      !selectedFile ||
      editorBusy ||
      readQuery.isLoading ||
      readQuery.error
    ) {
      return false;
    }
    const capturedSig = targetSig;
    const capturedKey = knowledgeFileKey(selectedFile);
    const savedText = editorText;
    setEditorError(null);
    setEditorConflict(false);
    try {
      const result = await writeMutation.mutateAsync({
        hostId,
        target: normalizedTarget,
        file: selectedFile,
        expectedRevision: loadedRevision,
        text: savedText,
      });
      if (
        targetSigRef.current !== capturedSig ||
        selectedFileKeyRef.current !== capturedKey
      ) {
        return false;
      }
      lastSyncedReadDataRef.current = latestReadDataRef.current;
      setLoadedText(savedText);
      setLoadedRevision(result.revision);
      setStagedTemplateKey(null);
      setRemoteUpdatedWhileDirty(false);
      setConfirmingDelete(false);
      toast.show(
        t("knowledge.savedFileToast", {
          file: formatKnowledgeFileLabel(selectedFile),
        }),
        {
          variant: "success",
        },
      );
      return true;
    } catch (error) {
      if (
        targetSigRef.current !== capturedSig ||
        selectedFileKeyRef.current !== capturedKey
      ) {
        return false;
      }
      const message = getErrorMessage(error);
      if (isConflictError(error)) {
        // Keep unsaved text intact in the editor on CONFLICT.
        setEditorConflict(true);
        setEditorError(
          t("knowledge.saveConflictError", {
            file: formatKnowledgeFileLabel(selectedFile),
          }),
        );
      } else {
        setEditorError(message);
      }
      toast.error(message);
      return false;
    }
  }

  async function handleDeleteFile() {
    if (
      !normalizedTarget ||
      !selectedFile ||
      editorBusy ||
      readQuery.isLoading ||
      readQuery.error
    ) {
      return;
    }
    const capturedSig = targetSig;
    const capturedKey = knowledgeFileKey(selectedFile);
    const label = formatKnowledgeFileLabel(selectedFile);
    const deletingWholeSkill =
      selectedFile.kind === "skill" && selectedFile.path === "SKILL.md";
    setEditorError(null);
    setEditorConflict(false);
    try {
      await deleteMutation.mutateAsync({
        hostId,
        target: normalizedTarget,
        file: selectedFile,
        expectedRevision: loadedRevision,
      });
      if (
        targetSigRef.current !== capturedSig ||
        selectedFileKeyRef.current !== capturedKey
      ) {
        return;
      }
      clearSelectedEditorState();
      toast.show(
        deletingWholeSkill
          ? t("knowledge.deletedSkillToast", { id: selectedFile.id })
          : t("knowledge.deletedFileToast", { file: label }),
        { variant: "success" },
      );
    } catch (error) {
      if (
        targetSigRef.current !== capturedSig ||
        selectedFileKeyRef.current !== capturedKey
      ) {
        return;
      }
      const message = getErrorMessage(error);
      if (isConflictError(error)) {
        setEditorConflict(true);
        setEditorError(t("knowledge.deleteConflictError", { file: label }));
      } else {
        setEditorError(message);
      }
      toast.error(message);
    }
  }

  async function handleReloadSelectedFile() {
    if (!selectedFile) return;
    const capturedSig = targetSig;
    const capturedKey = knowledgeFileKey(selectedFile);
    setEditorError(null);
    setEditorConflict(false);
    setRemoteUpdatedWhileDirty(false);
    setStagedTemplateKey(null);
    setPendingNavigation(null);
    const result = await refetchRead();
    if (
      targetSigRef.current !== capturedSig ||
      selectedFileKeyRef.current !== capturedKey
    ) {
      return;
    }
    if (result.data) {
      const nextText = result.data.text ?? "";
      lastSyncedReadDataRef.current = result.data;
      setEditorText(nextText);
      setLoadedText(nextText);
      setLoadedRevision(result.data.revision);
      setRemoteUpdatedWhileDirty(false);
      setEditorConflict(false);
    }
  }

  async function handleToggleSharedSkill(group: SkillGroup) {
    if (!group.skillMd || sharedSkillToggle.isPending) return;
    const capturedSig = targetSig;
    const nextEnabled = group.skillMd.enabled !== true;
    setSkillToggleError(null);
    setTogglingSkillId(group.id);
    try {
      await sharedSkillToggle.mutateAsync({
        hostId,
        id: group.id,
        enabled: nextEnabled,
        expectedRevision: group.skillMd.revision,
      });
      if (targetSigRef.current !== capturedSig) return;
      toast.show(
        nextEnabled
          ? t("knowledge.activatedTeamSkillToast", { id: group.id })
          : t("knowledge.disabledTeamSkillToast", { id: group.id }),
        { variant: "success" },
      );
    } catch (error) {
      if (targetSigRef.current !== capturedSig) return;
      const message = getErrorMessage(error);
      if (isConflictError(error)) {
        setSkillToggleError(
          t("knowledge.toggleSkillConflictError", { id: group.id }),
        );
        void refetchList();
      } else {
        setSkillToggleError(message);
      }
      toast.error(message);
    } finally {
      if (targetSigRef.current === capturedSig) {
        setTogglingSkillId(null);
      }
    }
  }

  async function handleDreamNow() {
    if (
      !normalizedTarget ||
      normalizedTarget.scope === "shared" ||
      !savedMemoryEnabled ||
      dreamBusy ||
      dreamStart.isPending
    ) {
      return;
    }
    const capturedSig = targetSig;
    setDreamError(null);
    const memoryTarget: MemoryTarget = normalizedTarget;
    try {
      await dreamStart.mutateAsync({ hostId, target: memoryTarget });
      if (targetSigRef.current !== capturedSig) return;
      toast.show(t("knowledge.dreamStartedToast"), { variant: "success" });
    } catch (error) {
      if (targetSigRef.current !== capturedSig) return;
      const message = getErrorMessage(error);
      setDreamError(message);
      toast.error(message);
    }
  }

  const selectedFileLabel = selectedFile
    ? formatKnowledgeFileLabel(selectedFile)
    : null;
  const selectedFileItem = selectedFileKey
    ? (itemsByKey.get(selectedFileKey) ?? null)
    : null;
  const fileExistsOnDisk =
    selectedFileItem !== null || loadedRevision !== null;
  const isDeletingWholeSkill =
    selectedFile?.kind === "skill" && selectedFile.path === "SKILL.md";
  const isMarkdownFile = Boolean(
    selectedFileLabel?.toLowerCase().endsWith(".md"),
  );

  const tabs: readonly { id: KnowledgeSectionTab; label: string; icon: string }[] = [
    ...(hasMemoryTab
      ? [{ id: "memory" as const, label: t("knowledge.tabMemory"), icon: "Brain" }]
      : []),
    {
      id: "skills",
      label: t("knowledge.skillsCount", { count: skillGroups.length }),
      icon: "BookOpen",
    },
    { id: "history", label: t("knowledge.tabHistory"), icon: "History" },
  ];

  // Stable sidebar callbacks so typing in editorText never re-renders the memoized sidebars.
  const actionsRef = useRef({
    selectFile,
    handleCreateTopic,
    handleCreateSkill,
    handleCreateSkillFile,
    handleToggleSharedSkill,
  });
  actionsRef.current = {
    selectFile,
    handleCreateTopic,
    handleCreateSkill,
    handleCreateSkillFile,
    handleToggleSharedSkill,
  };
  const onSelectFileStable = useCallback(
    (file: KnowledgeFile) => actionsRef.current.selectFile(file),
    [],
  );
  const onToggleCreateTopic = useCallback(() => {
    setCreatingTopic((prev) => !prev);
    setTopicInputError(null);
  }, []);
  const onChangeTopicId = useCallback((text: string) => {
    setNewTopicId(text);
    setTopicInputError(null);
  }, []);
  const onCancelCreateTopic = useCallback(() => {
    setCreatingTopic(false);
    setNewTopicId("");
    setTopicInputError(null);
  }, []);
  const onCreateTopicStable = useCallback(
    () => actionsRef.current.handleCreateTopic(),
    [],
  );
  const onToggleCreateSkill = useCallback(() => {
    setCreatingSkill((prev) => !prev);
    setSkillInputError(null);
  }, []);
  const onChangeSkillId = useCallback((text: string) => {
    setNewSkillId(text);
    setSkillInputError(null);
  }, []);
  const onCancelCreateSkill = useCallback(() => {
    setCreatingSkill(false);
    setNewSkillId("");
    setSkillInputError(null);
  }, []);
  const onCreateSkillStable = useCallback(
    () => actionsRef.current.handleCreateSkill(),
    [],
  );
  const onStartAddFile = useCallback((skillId: string) => {
    setAddingFileForSkillId(skillId);
    setNewSkillFilePath("");
    setSkillFileInputError(null);
  }, []);
  const onChangeSkillFilePath = useCallback((text: string) => {
    setNewSkillFilePath(text);
    setSkillFileInputError(null);
  }, []);
  const onCancelAddFile = useCallback(() => {
    setAddingFileForSkillId(null);
    setNewSkillFilePath("");
    setSkillFileInputError(null);
  }, []);
  const onCreateSkillFileStable = useCallback(
    (skillId: string) => actionsRef.current.handleCreateSkillFile(skillId),
    [],
  );
  const onToggleSharedSkillStable = useCallback(
    (group: SkillGroup) => void actionsRef.current.handleToggleSharedSkill(group),
    [],
  );

  const editorPanel = selectedFile ? (
    <View
      style={[
        styles.editorPane,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.editorHeader}>
        <View style={styles.editorTitleCol}>
          <Text
            numberOfLines={1}
            ellipsizeMode="middle"
            style={[styles.editorFileName, { color: theme.colors.foreground }]}
          >
            {selectedFileLabel}
          </Text>
          <Text
            style={[styles.editorMeta, { color: theme.colors.foregroundMuted }]}
          >
            {fileExistsOnDisk
              ? `${formatBytes(selectedFileItem?.bytes ?? editorText.length)}${
                  editorDirty ? ` · ${t("common.unsavedChanges")}` : ""
                }`
              : normalizedTarget?.scope === "shared" &&
                  selectedFile.kind === "skill" &&
                  selectedFile.path === "SKILL.md"
                ? t("knowledge.newSkillActiveOnSave")
                : t("knowledge.newFile")}
          </Text>
        </View>

        <View style={styles.editorActions}>
          {isMarkdownFile ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setPreviewMode((prev) => !prev)}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon
                name={previewMode ? "Pencil" : "Eye"}
                size={13}
                color={theme.colors.foreground}
              />
              <Text
                style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}
              >
                {previewMode ? t("common.edit") : t("common.preview")}
              </Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("knowledge.reloadFileA11y")}
            disabled={editorBusy || readQuery.isFetching}
            onPress={() => void handleReloadSelectedFile()}
            style={[
              styles.iconBtn,
              {
                backgroundColor: theme.colors.surface0,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>

          {fileExistsOnDisk ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("knowledge.deleteFileA11y", {
                file: selectedFileLabel ?? "",
              })}
              disabled={editorBusy || readQuery.isLoading || readFailed}
              onPress={() => setConfirmingDelete(true)}
              style={[
                styles.iconBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                  opacity: editorBusy || readQuery.isLoading || readFailed ? 0.5 : 1,
                },
              ]}
            >
              <Icon name="Trash2" size={13} color={theme.colors.statusDanger} />
            </Pressable>
          ) : null}

          <Pressable
            accessibilityRole="button"
            disabled={editorBusy || readQuery.isLoading || readFailed}
            onPress={() => void handleSaveFile()}
            style={[
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.accent,
                opacity: editorBusy || readQuery.isLoading || readFailed ? 0.6 : 1,
              },
            ]}
          >
            {writeMutation.isPending ? (
              <ActivityIndicator
                size="small"
                color={theme.colors.accentForeground}
              />
            ) : (
              <Icon name="Save" size={13} color={theme.colors.accentForeground} />
            )}
            <Text
              style={[
                styles.primaryBtnText,
                { color: theme.colors.accentForeground },
              ]}
            >
              {t("common.save")}
            </Text>
          </Pressable>
        </View>
      </View>

      {remoteUpdatedWhileDirty && !editorConflict ? (
        <TeamErrorBanner
          theme={theme}
          tone="warning"
          message={t("knowledge.remoteUpdatedNotice")}
          actionLabel={t("common.reload")}
          onAction={() => void handleReloadSelectedFile()}
        />
      ) : null}

      {editorError ? (
        <TeamErrorBanner
          theme={theme}
          message={editorError}
          icon="AlertTriangle"
          actionLabel={editorConflict ? t("knowledge.reloadLatest") : undefined}
          onAction={editorConflict ? () => void handleReloadSelectedFile() : undefined}
        />
      ) : null}

      {confirmingDelete ? (
        <View
          style={[
            styles.confirmBar,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={[styles.confirmText, { color: theme.colors.foreground }]}>
            {isDeletingWholeSkill
              ? t("knowledge.confirmDeleteWholeSkill", { id: selectedFile.id })
              : t("knowledge.confirmDeleteFile", { file: selectedFileLabel ?? "" })}
          </Text>
          <View style={styles.confirmActions}>
            <Pressable
              accessibilityRole="button"
              disabled={deleteMutation.isPending}
              onPress={() => setConfirmingDelete(false)}
              style={[
                styles.secondaryBtn,
                {
                  backgroundColor: theme.colors.surface0,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text
                style={[styles.secondaryBtnText, { color: theme.colors.foreground }]}
              >
                {t("common.cancel")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={deleteMutation.isPending}
              onPress={() => void handleDeleteFile()}
              style={[
                styles.dangerBtn,
                {
                  backgroundColor: theme.colors.statusDanger,
                  opacity: deleteMutation.isPending ? 0.6 : 1,
                },
              ]}
            >
              {deleteMutation.isPending ? (
                <ActivityIndicator
                  size="small"
                  color={theme.colors.accentForeground}
                />
              ) : (
                <Icon name="Trash2" size={13} color={theme.colors.accentForeground} />
              )}
              <Text
                style={[
                  styles.primaryBtnText,
                  { color: theme.colors.accentForeground },
                ]}
              >
                {isDeletingWholeSkill
                  ? t("knowledge.deleteSkillButton")
                  : t("common.delete")}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {readQuery.isLoading ? (
        <TeamLoadingBox theme={theme} label={t("knowledge.loadingFile")} />
      ) : readQuery.error ? (
        <TeamErrorBanner
          theme={theme}
          message={t("knowledge.readFileError", {
            error: getErrorMessage(readQuery.error),
          })}
        />
      ) : previewMode && isMarkdownFile ? (
        <View
          style={[
            styles.previewBox,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {editorText.trim().length > 0 ? (
            <Markdown>{editorText}</Markdown>
          ) : (
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              {t("knowledge.emptyFile")}
            </Text>
          )}
        </View>
      ) : (
        <TextInput
          value={editorText}
          onChangeText={(text) => {
            setEditorText(text);
            if (editorError && !editorConflict) {
              setEditorError(null);
            }
          }}
          placeholder={t("knowledge.editorPlaceholder", {
            file: selectedFileLabel ?? "",
          })}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          numberOfLines={14}
          editable={!editorBusy}
          style={[
            styles.codeEditor,
            {
              backgroundColor: theme.colors.surface0,
              borderColor: theme.colors.border,
              color: theme.colors.foreground,
            },
          ]}
        />
      )}
    </View>
  ) : (
    <View
      style={[
        styles.editorEmptyPane,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Icon name="FileText" size={20} color={theme.colors.foregroundMuted} />
      <Text style={[styles.emptyTitle, { color: theme.colors.foregroundMuted }]}>
        {t("knowledge.selectAFile")}
      </Text>
    </View>
  );

  const pendingConfirmation =
    isPendingNavigationActive && pendingNavigation ? (
      <DiscardConfirmation
        message={buildKnowledgeConfirmationMessage(
          {
            kind: pendingNavigation.kind,
            fileLabel: selectedFileLabel,
            editorDirty: dirtyState.editorDirty,
            hasInlineInput: dirtyState.hasInlineInput,
            canSaveBeforeProceeding: dirtyState.canSaveBeforeProceeding,
          },
          t,
        )}
        theme={theme}
        compact={compact}
        busy={editorBusy}
        saveLabel={
          pendingNavigation.kind === "close"
            ? t("dialog.saveAndClose")
            : t("dialog.saveAndContinue")
        }
        onKeepEditing={() => setPendingNavigation(null)}
        onDiscard={() => executePendingNavigation(pendingNavigation)}
        onSave={
          dirtyState.canSaveBeforeProceeding
            ? () => handleSaveAndProceed(pendingNavigation)
            : undefined
        }
      />
    ) : undefined;

  const content = !normalizedTarget ? (
    <View
      style={[
        styles.unsavedCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Icon name="Info" size={18} color={theme.colors.accent} />
      <Text style={[styles.unsavedText, { color: theme.colors.foreground }]}>
        {unsavedHint ?? t("knowledge.unsavedRecordHint")}
      </Text>
    </View>
  ) : (
    <View style={styles.root}>
      {pendingToggleNotice ? (
        <TeamErrorBanner
          theme={theme}
          tone="muted"
          message={pendingToggleNotice}
        />
      ) : null}

      {!dialog && pendingConfirmation ? pendingConfirmation : null}

      <View style={styles.topTabRow}>
        <View
          style={[
            styles.tabBar,
            compact ? styles.tabBarCompact : styles.tabBarWide,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {tabs.map((tab) => {
            const isSelected = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="button"
                onPress={() => requestTabSwitch(tab.id)}
                style={[
                  styles.tabButton,
                  compact ? styles.flexOne : null,
                  {
                    backgroundColor: isSelected
                      ? theme.colors.surface2
                      : "transparent",
                  },
                ]}
              >
                <Icon
                  name={tab.icon}
                  size={14}
                  color={
                    isSelected
                      ? theme.colors.foreground
                      : theme.colors.foregroundMuted
                  }
                />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.tabButtonText,
                    {
                      color: isSelected
                        ? theme.colors.foreground
                        : theme.colors.foregroundMuted,
                      fontWeight: isSelected ? "600" : "500",
                    },
                  ]}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {activeTab !== "history" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("knowledge.refreshKnowledgeFiles")}
            disabled={listQuery.isFetching}
            onPress={() => void listQuery.refetch()}
            style={[
              styles.iconBtn,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                opacity: listQuery.isFetching ? 0.6 : 1,
              },
            ]}
          >
            {listQuery.isFetching ? (
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            ) : (
              <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
            )}
          </Pressable>
        ) : null}
      </View>

      {listQuery.error && activeTab !== "history" ? (
        <TeamErrorBanner
          theme={theme}
          icon="AlertTriangle"
          message={t("knowledge.loadKnowledgeError", {
            error: getErrorMessage(listQuery.error),
          })}
        />
      ) : null}

      {activeTab === "history" ? (
        <JournalView
          hostId={hostId}
          target={normalizedTarget}
          theme={theme}
          compact={compact}
          active={effectiveActive}
        />
      ) : activeTab === "memory" && hasMemoryTab ? (
        <View style={styles.sectionStack}>
          {listQuery.data && !savedMemoryEnabled ? (
            <TeamErrorBanner
              theme={theme}
              tone="warning"
              icon="Info"
              message={t("knowledge.memoryOffNotice")}
            />
          ) : null}

          <View
            style={[
              styles.dreamBar,
              compact ? styles.dreamBarCompact : styles.dreamBarWide,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <View style={styles.dreamStatusCol}>
              <View style={styles.dreamStatusRow}>
                {dreamBusy ? (
                  <ActivityIndicator size="small" color={theme.colors.statusWarning} />
                ) : (
                  <Icon
                    name="Sparkles"
                    size={14}
                    color={
                      dreamSpec.tone === "danger"
                        ? theme.colors.statusDanger
                        : dreamSpec.tone === "success"
                          ? theme.colors.statusSuccess
                          : dreamSpec.tone === "warning"
                            ? theme.colors.statusWarning
                            : theme.colors.accent
                    }
                  />
                )}
                <Text
                  style={[styles.dreamStatusText, { color: theme.colors.foreground }]}
                >
                  {t("knowledge.dreamingStatusLine", { status: t(dreamSpec.key) })}
                </Text>
              </View>
              {dreamState?.error || dreamError ? (
                <Text
                  style={[styles.dreamErrorText, { color: theme.colors.statusDanger }]}
                >
                  {dreamError ?? dreamState?.error}
                </Text>
              ) : null}
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("knowledge.dreamNow")}
              disabled={!savedMemoryEnabled || dreamBusy || dreamStart.isPending}
              onPress={() => void handleDreamNow()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity:
                    !savedMemoryEnabled || dreamBusy || dreamStart.isPending
                      ? 0.5
                      : 1,
                },
              ]}
            >
              {dreamStart.isPending || dreamBusy ? (
                <ActivityIndicator
                  size="small"
                  color={theme.colors.accentForeground}
                />
              ) : (
                <Icon
                  name="Sparkles"
                  size={13}
                  color={theme.colors.accentForeground}
                />
              )}
              <Text
                style={[
                  styles.primaryBtnText,
                  { color: theme.colors.accentForeground },
                ]}
              >
                {dreamBusy ? t("knowledge.dreamStatusRunning") : t("knowledge.dreamNow")}
              </Text>
            </Pressable>
          </View>

          {listQuery.isLoading ? (
            <TeamLoadingBox theme={theme} label={t("knowledge.loadingMemoryFiles")} />
          ) : (
            <View
              style={[
                styles.splitLayout,
                compact ? styles.splitCompact : styles.splitWide,
              ]}
            >
              <MemorySidebar
                compact={compact}
                theme={theme}
                t={t}
                itemsByKey={itemsByKey}
                topicItems={topicItems}
                selectedFileKey={selectedFileKey}
                creatingTopic={creatingTopic}
                newTopicId={newTopicId}
                topicInputError={topicInputError}
                onToggleCreateTopic={onToggleCreateTopic}
                onChangeTopicId={onChangeTopicId}
                onCancelCreateTopic={onCancelCreateTopic}
                onCreateTopic={onCreateTopicStable}
                onSelectFile={onSelectFileStable}
              />

              {editorPanel}
            </View>
          )}
        </View>
      ) : (
        <View style={styles.sectionStack}>
          {normalizedTarget.scope === "shared" ? (
            <Text
              style={[
                styles.quietHint,
                { color: theme.colors.foregroundMuted },
              ]}
            >
              {t("knowledge.sharedSkillsHint")}
            </Text>
          ) : null}

          {normalizedTarget.scope !== "shared" &&
          listQuery.data &&
          !savedSkillsEnabled ? (
            <TeamErrorBanner
              theme={theme}
              tone="warning"
              icon="Info"
              message={t("knowledge.skillsOffNotice")}
            />
          ) : null}

          {skillToggleError ? (
            <TeamErrorBanner
              theme={theme}
              icon="AlertTriangle"
              message={skillToggleError}
            />
          ) : null}

          {listQuery.isLoading ? (
            <TeamLoadingBox theme={theme} label={t("knowledge.loadingSkills")} />
          ) : (
            <View
              style={[
                styles.splitLayout,
                compact ? styles.splitCompact : styles.splitWide,
              ]}
            >
              <SkillsSidebar
                compact={compact}
                theme={theme}
                t={t}
                scope={normalizedTarget.scope}
                skillGroups={skillGroups}
                selectedFileKey={selectedFileKey}
                creatingSkill={creatingSkill}
                newSkillId={newSkillId}
                skillInputError={skillInputError}
                addingFileForSkillId={addingFileForSkillId}
                newSkillFilePath={newSkillFilePath}
                skillFileInputError={skillFileInputError}
                togglingSkillId={togglingSkillId}
                togglePending={sharedSkillToggle.isPending}
                onToggleCreateSkill={onToggleCreateSkill}
                onChangeSkillId={onChangeSkillId}
                onCancelCreateSkill={onCancelCreateSkill}
                onCreateSkill={onCreateSkillStable}
                onStartAddFile={onStartAddFile}
                onChangeSkillFilePath={onChangeSkillFilePath}
                onCancelAddFile={onCancelAddFile}
                onCreateSkillFile={onCreateSkillFileStable}
                onToggleSharedSkill={onToggleSharedSkillStable}
                onSelectFile={onSelectFileStable}
              />

              {editorPanel}
            </View>
          )}
        </View>
      )}
    </View>
  );

  if (!dialog) {
    return content;
  }

  return (
    <TeamDialog
      title={dialog.title}
      subtitle={dialog.subtitle}
      icon={<Icon name="BookOpen" size={18} color={theme.colors.foreground} />}
      open={dialog.open}
      onRequestClose={handleDialogRequestClose}
      theme={theme}
      compact={compact}
      platform={dialog.platform}
      confirmation={pendingConfirmation}
      maxWidth={dialog.maxWidth ?? 1120}
    >
      {content}
    </TeamDialog>
  );
}

export interface KnowledgeManagerDialogProps {
  open: boolean;
  onRequestClose(): void;
  hostId: string;
  target: KnowledgeTarget | null;
  title: string;
  subtitle?: string;
  unsavedHint?: string;
  pendingToggleNotice?: string;
  theme: PluginTheme;
  compact: boolean;
  platform: PluginHostProps["layout"]["platform"];
}

export function KnowledgeManagerDialog({
  open,
  onRequestClose,
  hostId,
  target,
  title,
  subtitle,
  unsavedHint,
  pendingToggleNotice,
  theme,
  compact,
  platform,
}: KnowledgeManagerDialogProps) {
  return (
    <KnowledgeManager
      hostId={hostId}
      target={target}
      unsavedHint={unsavedHint}
      pendingToggleNotice={pendingToggleNotice}
      dialog={{
        open,
        title,
        subtitle,
        platform,
        maxWidth: 1120,
        onRequestClose,
      }}
      theme={theme}
      compact={compact}
      active={open}
    />
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 14,
  },
  unsavedCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
  },
  unsavedText: {
    flex: 1,
    fontSize: 13,
  },
  topTabRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  tabBar: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 10,
    padding: 3,
  },
  tabBarCompact: {
    flex: 1,
  },
  tabBarWide: {
    alignSelf: "flex-start",
  },
  tabButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 7,
  },
  tabButtonText: {
    fontSize: 12,
  },
  flexOne: {
    flex: 1,
  },
  sectionStack: {
    gap: 12,
  },
  quietHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  dreamBar: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 12,
  },
  dreamBarCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  dreamBarWide: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  dreamStatusCol: {
    flex: 1,
    gap: 4,
  },
  dreamStatusRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  dreamStatusText: {
    fontSize: 13,
    fontWeight: "600",
  },
  dreamErrorText: {
    fontSize: 12,
    marginTop: 2,
  },
  splitLayout: {
    gap: 14,
  },
  splitCompact: {
    flexDirection: "column",
  },
  splitWide: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  sidebarCompact: {
    gap: 10,
  },
  sidebarWide: {
    width: 300,
    flexShrink: 0,
    gap: 10,
  },
  groupHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    marginTop: 4,
  },
  groupLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  inlineAddBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  inlineAddText: {
    fontSize: 11,
    fontWeight: "600",
  },
  inlineForm: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  inlineInput: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 7,
    fontSize: 13,
  },
  inlineFormError: {
    fontSize: 11,
  },
  inlineFormActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 6,
  },
  fileList: {
    gap: 6,
  },
  fileRow: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 9,
    gap: 3,
  },
  fileRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  fileRowTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  fileRowSize: {
    fontSize: 11,
    flexShrink: 0,
  },
  fileRowHint: {
    fontSize: 11,
  },
  emptyListNote: {
    fontSize: 12,
  },
  emptySkillBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 14,
    alignItems: "center",
  },
  skillCardsList: {
    gap: 10,
  },
  skillCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  skillCardHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 8,
  },
  skillCardTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  skillTitleBadges: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  skillName: {
    fontSize: 13,
    fontWeight: "600",
  },
  skillScopeLabel: {
    fontSize: 11,
  },
  statusBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1,
  },
  statusBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  activateBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
    flexShrink: 0,
  },
  activateBtnText: {
    fontSize: 11,
    fontWeight: "600",
  },
  skillDescription: {
    fontSize: 12,
    lineHeight: 16,
  },
  skillFilesTree: {
    gap: 5,
  },
  treeFileRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  treeFilePath: {
    flex: 1,
    fontSize: 12,
  },
  addSubfileForm: {
    gap: 6,
    paddingTop: 4,
  },
  addFileLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  addFileLinkText: {
    fontSize: 11,
    fontWeight: "500",
  },
  editorPane: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
    gap: 10,
  },
  editorEmptyPane: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 10,
    padding: 28,
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  editorHeader: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  editorTitleCol: {
    flex: 1,
    minWidth: 160,
    gap: 2,
  },
  editorFileName: {
    fontSize: 14,
    fontWeight: "600",
  },
  editorMeta: {
    fontSize: 11,
  },
  editorActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  primaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  primaryBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  secondaryBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  secondaryBtnText: {
    fontSize: 12,
    fontWeight: "500",
  },
  dangerBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    borderRadius: 7,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  iconBtn: {
    borderWidth: 1,
    borderRadius: 7,
    padding: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmBar: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  confirmText: {
    fontSize: 12,
    lineHeight: 17,
  },
  confirmActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: 8,
  },
  previewBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
    minHeight: 220,
  },
  codeEditor: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 280,
    fontSize: 13,
    fontFamily: MONOSPACE_FONT,
    textAlignVertical: "top",
  },
  mutedText: {
    fontSize: 13,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: "500",
  },
});
