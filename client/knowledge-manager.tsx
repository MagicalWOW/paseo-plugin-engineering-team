import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import type { KnowledgeFile, KnowledgeItem, KnowledgeTarget } from "../shared/types";
import { defaultEnglishT, type FactoryTranslator, useFactoryTranslation } from "./i18n";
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
} from "./knowledge-data";
import { DiscardConfirmation, FactoryDialog } from "./factory-dialog";
import {
  MONOSPACE_FONT,
  SegmentedTabs,
  SplitPaneLayout,
  FactoryButton,
  FactoryEmptyCard,
  FactoryErrorBanner,
  FactoryIconButton,
  FactoryLoadingBox,
} from "./factory-ui";

type KnowledgeSectionTab = "memory" | "skills" | "history";
type PendingNavigation =
  | { kind: "file"; file: KnowledgeFile; starterTemplate?: string }
  | { kind: "tab"; tab: KnowledgeSectionTab }
  | { kind: "close" };
type InlineFormState = {
  kind: "topic" | "skill" | "skillFile";
  skillId?: string;
  value: string;
  error: string | null;
};
interface InlineFormActions {
  onChange(value: string): void;
  onCancel(): void;
  onSubmit(): void;
}
interface SkillGroup {
  id: string;
  skillMd: KnowledgeItem | null;
  files: KnowledgeItem[];
}

const ID_REGEX = /^[a-z0-9][a-z0-9_-]*$/;
const EMPTY_ITEMS: readonly KnowledgeItem[] = [];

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

export function hasUnsavedKnowledgeEditorChanges(state: KnowledgeEditorDirtyState): boolean {
  return state.hasSelectedFile && (state.hasStagedTemplate || state.editorText !== state.loadedText);
}

export function hasUnfinishedKnowledgeInlineInput(state: KnowledgeInlineDraftState): boolean {
  return (
    (state.creatingTopic && state.newTopicId.trim().length > 0) ||
    (state.creatingSkill && state.newSkillId.trim().length > 0) ||
    (state.addingFileForSkillId !== null && state.newSkillFilePath.trim().length > 0)
  );
}

export function isPendingKnowledgeNavigationDirty(
  assessment: Pick<KnowledgeDirtyAssessment, "editorDirty" | "hasUnsavedWorkForClose">,
  kind: KnowledgeNavigationKind,
): boolean {
  return kind === "file" ? assessment.editorDirty : assessment.hasUnsavedWorkForClose;
}

export function assessKnowledgeDirtyState(
  state: KnowledgeDirtyAssessmentInput,
): KnowledgeDirtyAssessment {
  const editorDirty = hasUnsavedKnowledgeEditorChanges(state);
  const hasInlineInput = hasUnfinishedKnowledgeInlineInput(state);
  const navigationKind = state.navigationKind ?? "close";
  return {
    editorDirty,
    hasInlineInput,
    hasUnsavedWorkForClose: editorDirty || hasInlineInput,
    canSaveBeforeProceeding:
      editorDirty &&
      (navigationKind === "file" || !hasInlineInput) &&
      state.hasSelectedFile &&
      !state.readLoading &&
      !state.readFailed,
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
  t: FactoryTranslator = defaultEnglishT,
): string {
  const fileName = options.fileLabel ?? t("knowledge.currentFileFallback");
  const isClose = options.kind === "close";
  if (options.kind !== "file" && !options.editorDirty) {
    return t(isClose ? "knowledge.confirmCloseInlineOnly" : "knowledge.confirmTabInlineOnly");
  }
  if (options.kind !== "file" && options.hasInlineInput) {
    return t(isClose ? "knowledge.confirmCloseBoth" : "knowledge.confirmTabBoth", { fileName });
  }
  const key = isClose
    ? options.canSaveBeforeProceeding
      ? "knowledge.confirmCloseWithSave"
      : "knowledge.confirmCloseNoSave"
    : options.canSaveBeforeProceeding
      ? "knowledge.confirmContinueWithSave"
      : "knowledge.confirmContinueNoSave";
  return t(key, { fileName });
}

const CORE_MEMORY_FILES = [
  { file: { kind: "memory" } as KnowledgeFile, label: "memory.md", hintKey: "knowledge.coreHintMemory" },
  { file: { kind: "decisions" } as KnowledgeFile, label: "decisions.md", hintKey: "knowledge.coreHintDecisions" },
  { file: { kind: "archive" } as KnowledgeFile, label: "decisions-archive.md", hintKey: "knowledge.coreHintArchive" },
] as const;

const SCOPE_LABEL_KEYS = {
  project: "knowledge.scopeProject",
  global: "knowledge.scopeGlobal",
} as const;

const DREAM_STATUS_META = {
  queued: { key: "knowledge.dreamStatusQueued", tone: "warning" },
  running: { key: "knowledge.dreamStatusRunning", tone: "warning" },
  completed: { key: "knowledge.dreamStatusCompleted", tone: "success" },
  failed: { key: "knowledge.dreamStatusFailed", tone: "danger" },
  canceled: { key: "knowledge.dreamStatusCanceled", tone: "muted" },
  idle: { key: "knowledge.dreamStatusIdle", tone: "muted" },
} as const;

function validateSkillFilePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) return null;
  return cleaned.split("/").every((s) => s && s !== "." && s !== "..") ? cleaned : null;
}

function buildStarterSkillTemplate(skillId: string): string {
  return `---\nname: ${skillId}\ndescription: ""\n---\n\n# ${skillId}\n\n`;
}

function InlineCreateForm({
  form,
  actions,
  placeholder,
  submitLabel,
  cancelLabel,
  theme,
  bordered = true,
}: {
  form: InlineFormState;
  actions: InlineFormActions;
  placeholder: string;
  submitLabel: string;
  cancelLabel: string;
  theme: PluginTheme;
  bordered?: boolean;
}) {
  return (
    <View
      style={
        bordered
          ? [styles.inlineForm, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border }]
          : styles.addSubfileForm
      }
    >
      <TextInput
        value={form.value}
        onChangeText={actions.onChange}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={actions.onSubmit}
        style={[
          styles.inlineInput,
          {
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
            color: theme.colors.foreground,
          },
        ]}
      />
      {form.error ? (
        <Text style={[styles.smallText, { color: theme.colors.statusDanger }]}>{form.error}</Text>
      ) : null}
      <View style={styles.inlineFormActions}>
        <FactoryButton theme={theme} size="sm" variant="secondary" label={cancelLabel} onPress={actions.onCancel} />
        <FactoryButton theme={theme} size="sm" variant="primary" label={submitLabel} onPress={actions.onSubmit} />
      </View>
    </View>
  );
}

function FileRow({
  title,
  meta,
  hint,
  selected,
  onPress,
  theme,
}: {
  title: string;
  meta: string;
  hint?: string;
  selected: boolean;
  onPress(): void;
  theme: PluginTheme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={[
        styles.fileRow,
        {
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      <View style={styles.fileRowTop}>
        <Text numberOfLines={1} style={[styles.fileRowTitle, { color: theme.colors.foreground }]}>
          {title}
        </Text>
        <Text style={[styles.fileRowSize, { color: theme.colors.foregroundMuted }]}>{meta}</Text>
      </View>
      {hint ? (
        <Text numberOfLines={1} style={[styles.smallText, { color: theme.colors.foregroundMuted }]}>
          {hint}
        </Text>
      ) : null}
    </Pressable>
  );
}

const MemorySidebar = memo(function MemorySidebar({
  theme,
  t,
  itemsByKey,
  topicItems,
  selectedFileKey,
  topicForm,
  inlineActions,
  onToggleTopicForm,
  onSelectFile,
}: {
  theme: PluginTheme;
  t: FactoryTranslator;
  itemsByKey: ReadonlyMap<string, KnowledgeItem>;
  topicItems: readonly KnowledgeItem[];
  selectedFileKey: string | null;
  topicForm: InlineFormState | null;
  inlineActions: InlineFormActions;
  onToggleTopicForm(): void;
  onSelectFile(file: KnowledgeFile): void;
}) {
  return (
    <View style={styles.sidebarStack}>
      <Text style={[styles.groupLabel, { color: theme.colors.foregroundMuted }]}>
        {t("knowledge.coreFiles")}
      </Text>
      <View style={styles.fileList}>
        {CORE_MEMORY_FILES.map((entry) => {
          const key = knowledgeFileKey(entry.file);
          const item = itemsByKey.get(key) ?? null;
          return (
            <FileRow
              key={key}
              title={entry.label}
              meta={item ? formatBytes(item.bytes) : t("knowledge.notCreated")}
              hint={t(entry.hintKey)}
              selected={selectedFileKey === key}
              onPress={() => onSelectFile(entry.file)}
              theme={theme}
            />
          );
        })}
      </View>

      <View style={styles.groupHeaderRow}>
        <Text style={[styles.groupLabel, { color: theme.colors.foregroundMuted }]}>
          {t("knowledge.topicsCount", { count: topicItems.length })}
        </Text>
        <FactoryButton
          theme={theme}
          size="sm"
          variant="surface"
          icon="Plus"
          label={t("knowledge.newTopic")}
          onPress={onToggleTopicForm}
        />
      </View>

      {topicForm ? (
        <InlineCreateForm
          form={topicForm}
          actions={inlineActions}
          placeholder="topic-slug"
          submitLabel={t("common.open")}
          cancelLabel={t("common.cancel")}
          theme={theme}
        />
      ) : null}

      {topicItems.length === 0 ? (
        <Text style={[styles.emptyListNote, { color: theme.colors.foregroundMuted }]}>
          {t("knowledge.noTopicsYet")}
        </Text>
      ) : (
        <View style={styles.fileList}>
          {topicItems.map((item) => {
            const key = knowledgeFileKey(item.file);
            return (
              <FileRow
                key={key}
                title={formatKnowledgeFileLabel(item.file)}
                meta={formatBytes(item.bytes)}
                selected={selectedFileKey === key}
                onPress={() => onSelectFile(item.file)}
                theme={theme}
              />
            );
          })}
        </View>
      )}
    </View>
  );
});

const SkillsSidebar = memo(function SkillsSidebar({
  theme,
  t,
  scope,
  skillGroups,
  selectedFileKey,
  skillForm,
  inlineActions,
  onToggleSkillForm,
  onStartAddFile,
  onSelectFile,
}: {
  theme: PluginTheme;
  t: FactoryTranslator;
  scope: KnowledgeTarget["scope"];
  skillGroups: readonly SkillGroup[];
  selectedFileKey: string | null;
  skillForm: InlineFormState | null;
  inlineActions: InlineFormActions;
  onToggleSkillForm(): void;
  onStartAddFile(skillId: string): void;
  onSelectFile(file: KnowledgeFile): void;
}) {
  const scopeLabel = t(SCOPE_LABEL_KEYS[scope]);

  return (
    <View style={styles.sidebarStack}>
      <View style={styles.groupHeaderRow}>
        <Text style={[styles.groupLabel, { color: theme.colors.foregroundMuted }]}>
          {t("knowledge.skillsCount", { count: skillGroups.length })}
        </Text>
        <FactoryButton
          theme={theme}
          size="sm"
          variant="surface"
          icon="Plus"
          label={t("knowledge.newSkill")}
          onPress={onToggleSkillForm}
        />
      </View>

      {skillForm?.kind === "skill" ? (
        <InlineCreateForm
          form={skillForm}
          actions={inlineActions}
          placeholder="skill-id"
          submitLabel={t("common.create")}
          cancelLabel={t("common.cancel")}
          theme={theme}
        />
      ) : null}

      {skillGroups.length === 0 ? (
        <FactoryEmptyCard theme={theme} compact title={t("knowledge.noSkillsYet")} />
      ) : (
        <View style={styles.skillCardsList}>
          {skillGroups.map((group) => (
            <View
              key={group.id}
              style={[
                styles.skillCard,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.skillCardTitleCol}>
                <Text numberOfLines={1} style={[styles.fileRowTitle, { color: theme.colors.foreground }]}>
                  {group.id}
                </Text>
                <Text style={[styles.smallText, { color: theme.colors.foregroundMuted }]}>
                  {scopeLabel}
                </Text>
              </View>

              {group.skillMd?.description ? (
                <Text
                  numberOfLines={2}
                  style={[styles.skillDescription, { color: theme.colors.foregroundMuted }]}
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
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={item.file.path === "SKILL.md" ? "BookOpen" : "FileText"}
                        size={12}
                        color={selected ? theme.colors.accent : theme.colors.foregroundMuted}
                      />
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={[styles.treeFilePath, { color: theme.colors.foreground }]}
                      >
                        {item.file.path}
                      </Text>
                      <Text style={[styles.fileRowSize, { color: theme.colors.foregroundMuted }]}>
                        {formatBytes(item.bytes)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              {skillForm?.kind === "skillFile" && skillForm.skillId === group.id ? (
                <InlineCreateForm
                  form={skillForm}
                  actions={inlineActions}
                  placeholder="references/guide.md"
                  submitLabel={t("common.add")}
                  cancelLabel={t("common.cancel")}
                  theme={theme}
                  bordered={false}
                />
              ) : (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => onStartAddFile(group.id)}
                  style={styles.addFileLink}
                >
                  <Icon name="Plus" size={11} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.addFileLinkText, { color: theme.colors.foregroundMuted }]}>
                    {t("knowledge.addSupportingFile")}
                  </Text>
                </Pressable>
              )}
            </View>
          ))}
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
  pendingToggleNotice?: string;
  dialog?: KnowledgeManagerDialogOptions;
  theme: PluginTheme;
  compact: boolean;
  active?: boolean;
}

export function KnowledgeManager({
  hostId,
  target,
  pendingToggleNotice,
  dialog,
  theme,
  compact,
  active = true,
}: KnowledgeManagerProps) {
  const { t } = useFactoryTranslation();
  const toast = useToast();
  const targetSig = knowledgeTargetSignature(hostId, target);
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetSig captures all normalized target fields
  const normalizedTarget = useMemo(
    () => (target ? normalizeKnowledgeTarget(target) : null),
    [targetSig],
  );
  const effectiveActive = dialog ? dialog.open && active : active;
  const dialogOpen = dialog?.open;

  const [activeTab, setActiveTab] = useState<KnowledgeSectionTab>("memory");
  const [selectedFile, setSelectedFile] = useState<KnowledgeFile | null>(null);
  const [stagedTemplateKey, setStagedTemplateKey] = useState<string | null>(null);
  const [editorText, setEditorText] = useState("");
  const [loadedText, setLoadedText] = useState("");
  const [loadedRevision, setLoadedRevision] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorConflict, setEditorConflict] = useState(false);
  const [remoteUpdatedWhileDirty, setRemoteUpdatedWhileDirty] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [pendingNavigation, setPendingNavigation] = useState<PendingNavigation | null>(null);
  const [inlineForm, setInlineForm] = useState<InlineFormState | null>(null);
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
    activeTab !== "history",
  );
  const readQuery = useKnowledgeRead(
    hostId,
    normalizedTarget,
    selectedFile,
    effectiveActive && normalizedTarget !== null && selectedFile !== null,
  );
  const latestReadDataRef = useRef(readQuery.data);
  latestReadDataRef.current = readQuery.data;
  const lastSyncedReadDataRef = useRef<typeof readQuery.data>(undefined);
  const { refetch: refetchList } = listQuery;
  const { refetch: refetchRead } = readQuery;
  const writeMutation = useKnowledgeWrite();
  const deleteMutation = useKnowledgeDelete();
  const dreamStart = useDreamStart();

  const editorBusy = writeMutation.isPending || deleteMutation.isPending;
  const readFailed = Boolean(readQuery.error);
  const dirtyState = assessKnowledgeDirtyState({
    hasSelectedFile: selectedFile !== null,
    editorText,
    loadedText,
    hasStagedTemplate: selectedFileKey !== null && stagedTemplateKey === selectedFileKey,
    creatingTopic: inlineForm?.kind === "topic",
    newTopicId: inlineForm?.kind === "topic" ? inlineForm.value : "",
    creatingSkill: inlineForm?.kind === "skill",
    newSkillId: inlineForm?.kind === "skill" ? inlineForm.value : "",
    addingFileForSkillId: inlineForm?.kind === "skillFile" ? (inlineForm.skillId ?? null) : null,
    newSkillFilePath: inlineForm?.kind === "skillFile" ? inlineForm.value : "",
    readLoading: readQuery.isLoading,
    readFailed,
    navigationKind: pendingNavigation?.kind,
  });
  const editorDirty = dirtyState.editorDirty;
  const isPendingNavigationActive =
    pendingNavigation !== null &&
    isPendingKnowledgeNavigationDirty(dirtyState, pendingNavigation.kind);

  const isStaleFile = (sig: string, key: string) =>
    targetSigRef.current !== sig || selectedFileKeyRef.current !== key;

  function applyLoadedData(data: { text: string | null; revision: string | null }) {
    const nextText = data.text ?? "";
    setEditorText(nextText);
    setLoadedText(nextText);
    setLoadedRevision(data.revision);
    setRemoteUpdatedWhileDirty(false);
    setEditorConflict(false);
  }

  function resetEditor(file: KnowledgeFile | null, starterTemplate?: string) {
    lastSyncedReadDataRef.current = undefined;
    setSelectedFile(file);
    setStagedTemplateKey(file && starterTemplate !== undefined ? knowledgeFileKey(file) : null);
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

  useEffect(() => {
    setPendingNavigation(null);
  }, [dialogOpen]);

  useEffect(() => {
    if (pendingNavigation !== null && !isPendingNavigationActive) setPendingNavigation(null);
  }, [pendingNavigation, isPendingNavigationActive]);

  useEffect(() => {
    setActiveTab("memory");
    resetEditor(null);
    setInlineForm(null);
    setDreamError(null);
  }, [targetSig]);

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

  useEffect(() => {
    const justOpened = effectiveActive && !wasActiveRef.current;
    wasActiveRef.current = effectiveActive;
    if (justOpened && normalizedTarget) {
      void refetchList();
      if (selectedFile && !editorDirty) void refetchRead();
    }
  }, [effectiveActive, editorDirty, normalizedTarget, refetchList, refetchRead, selectedFile]);

  // Sync loaded file content into the editor when not dirty (never overwrite unsaved edits).
  useEffect(() => {
    if (!selectedFile || !readQuery.data) return;
    if (selectedFileKeyRef.current !== knowledgeFileKey(selectedFile)) return;
    if (readQuery.data === lastSyncedReadDataRef.current) return;

    if (!editorDirty) {
      lastSyncedReadDataRef.current = readQuery.data;
      applyLoadedData(readQuery.data);
    } else if (readQuery.data.revision !== loadedRevision) {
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
        if (item.file.path === "SKILL.md") group.skillMd = item;
      }
    }

    topics.sort((a, b) =>
      a.file.kind === "topic" && b.file.kind === "topic" ? a.file.id.localeCompare(b.file.id) : 0,
    );
    const skills = Array.from(grouped.values()).sort((a, b) => a.id.localeCompare(b.id));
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
  const dreamBusy = dreamState?.status === "queued" || dreamState?.status === "running";
  const dreamSpec = DREAM_STATUS_META[dreamState?.status ?? "idle"];

  function selectFile(file: KnowledgeFile, starterTemplate?: string) {
    if (selectedFile && knowledgeFilesEqual(selectedFile, file) && starterTemplate === undefined) {
      return;
    }
    if (editorDirty) {
      setPendingNavigation({ kind: "file", file, starterTemplate });
      return;
    }
    resetEditor(file, starterTemplate);
  }

  function applyTabSwitch(nextTab: KnowledgeSectionTab) {
    const switchingEditorScope =
      (activeTab === "memory" && nextTab === "skills") ||
      (activeTab === "skills" && nextTab === "memory");
    setActiveTab(nextTab);
    setConfirmingDelete(false);
    setPendingNavigation(null);
    setInlineForm(null);
    if (switchingEditorScope) resetEditor(null);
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
      resetEditor(nav.file, nav.starterTemplate);
    } else if (nav.kind === "tab") {
      applyTabSwitch(nav.tab);
    } else {
      resetEditor(null);
      setInlineForm(null);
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
    if (await handleSaveFile()) executePendingNavigation(nav);
    else setPendingNavigation(null);
  }

  function handleInlineFormSubmit() {
    if (!inlineForm) return;
    if (inlineForm.kind === "skillFile") {
      const validPath = validateSkillFilePath(inlineForm.value);
      if (!validPath || !inlineForm.skillId) {
        setInlineForm((prev) =>
          prev ? { ...prev, error: t("knowledge.invalidSkillFilePath") } : prev,
        );
        return;
      }
      const file: KnowledgeFile = { kind: "skill", id: inlineForm.skillId, path: validPath };
      const exists = itemsByKey.has(knowledgeFileKey(file));
      setInlineForm(null);
      selectFile(file, exists ? undefined : "");
      return;
    }

    const clean = inlineForm.value.trim().toLowerCase();
    const isTopic = inlineForm.kind === "topic";
    if (!clean || !ID_REGEX.test(clean)) {
      const error = t("knowledge.invalidSlugId", {
        example: isTopic ? "architecture" : "code-review",
      });
      setInlineForm((prev) => (prev ? { ...prev, error } : prev));
      return;
    }
    const file: KnowledgeFile = isTopic
      ? { kind: "topic", id: clean }
      : { kind: "skill", id: clean, path: "SKILL.md" };
    const exists = itemsByKey.has(knowledgeFileKey(file));
    setInlineForm(null);
    selectFile(file, exists ? undefined : isTopic ? `# ${clean}\n\n` : buildStarterSkillTemplate(clean));
  }

  const canMutate = Boolean(
    normalizedTarget && selectedFile && !editorBusy && !readQuery.isLoading && !readQuery.error,
  );

  async function handleSaveFile(): Promise<boolean> {
    if (!canMutate || !normalizedTarget || !selectedFile) return false;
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
      if (isStaleFile(capturedSig, capturedKey)) return false;
      lastSyncedReadDataRef.current = latestReadDataRef.current;
      setLoadedText(savedText);
      setLoadedRevision(result.revision);
      setStagedTemplateKey(null);
      setRemoteUpdatedWhileDirty(false);
      setConfirmingDelete(false);
      toast.show(
        t("knowledge.savedFileToast", { file: formatKnowledgeFileLabel(selectedFile) }),
        { variant: "success" },
      );
      return true;
    } catch (error) {
      if (isStaleFile(capturedSig, capturedKey)) return false;
      const message = getErrorMessage(error);
      if (isConflictError(error)) {
        setEditorConflict(true);
        setEditorError(
          t("knowledge.saveConflictError", { file: formatKnowledgeFileLabel(selectedFile) }),
        );
      } else {
        setEditorError(message);
      }
      toast.error(message);
      return false;
    }
  }

  async function handleDeleteFile() {
    if (!canMutate || !normalizedTarget || !selectedFile) return;
    const capturedSig = targetSig;
    const capturedKey = knowledgeFileKey(selectedFile);
    const label = formatKnowledgeFileLabel(selectedFile);
    const deletingWholeSkill = selectedFile.kind === "skill" && selectedFile.path === "SKILL.md";
    setEditorError(null);
    setEditorConflict(false);
    try {
      await deleteMutation.mutateAsync({
        hostId,
        target: normalizedTarget,
        file: selectedFile,
        expectedRevision: loadedRevision,
      });
      if (isStaleFile(capturedSig, capturedKey)) return;
      resetEditor(null);
      toast.show(
        deletingWholeSkill
          ? t("knowledge.deletedSkillToast", { id: selectedFile.id })
          : t("knowledge.deletedFileToast", { file: label }),
        { variant: "success" },
      );
    } catch (error) {
      if (isStaleFile(capturedSig, capturedKey)) return;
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
    if (isStaleFile(capturedSig, capturedKey) || !result.data) return;
    lastSyncedReadDataRef.current = result.data;
    applyLoadedData(result.data);
  }

  async function handleDreamNow() {
    if (!normalizedTarget || !savedMemoryEnabled || dreamBusy || dreamStart.isPending) return;
    const capturedSig = targetSig;
    setDreamError(null);
    try {
      await dreamStart.mutateAsync({ hostId, target: normalizedTarget });
      if (targetSigRef.current !== capturedSig) return;
      toast.show(t("knowledge.dreamStartedToast"), { variant: "success" });
    } catch (error) {
      if (targetSigRef.current !== capturedSig) return;
      const message = getErrorMessage(error);
      setDreamError(message);
      toast.error(message);
    }
  }

  const selectedFileLabel = selectedFile ? formatKnowledgeFileLabel(selectedFile) : null;
  const selectedFileItem = selectedFileKey ? (itemsByKey.get(selectedFileKey) ?? null) : null;
  const fileExistsOnDisk = selectedFileItem !== null || loadedRevision !== null;
  const isDeletingWholeSkill = selectedFile?.kind === "skill" && selectedFile.path === "SKILL.md";
  const isMarkdownFile = Boolean(selectedFileLabel?.toLowerCase().endsWith(".md"));

  const tabs: readonly { id: KnowledgeSectionTab; label: string; icon: string }[] = [
    { id: "memory", label: t("knowledge.tabMemory"), icon: "Brain" },
    { id: "skills", label: t("knowledge.skillsCount", { count: skillGroups.length }), icon: "BookOpen" },
    { id: "history", label: t("knowledge.tabHistory"), icon: "History" },
  ];

  // Stable callbacks so typing in editorText never re-renders memoized sidebars.
  const actionsRef = useRef({ selectFile, handleInlineFormSubmit });
  actionsRef.current = { selectFile, handleInlineFormSubmit };
  const onSelectFileStable = useCallback(
    (file: KnowledgeFile) => actionsRef.current.selectFile(file),
    [],
  );
  const onToggleTopicForm = useCallback(
    () =>
      setInlineForm((prev) =>
        prev?.kind === "topic" ? null : { kind: "topic", value: "", error: null },
      ),
    [],
  );
  const onToggleSkillForm = useCallback(
    () =>
      setInlineForm((prev) =>
        prev?.kind === "skill" ? null : { kind: "skill", value: "", error: null },
      ),
    [],
  );
  const onStartAddFile = useCallback(
    (skillId: string) => setInlineForm({ kind: "skillFile", skillId, value: "", error: null }),
    [],
  );
  const inlineActions = useMemo<InlineFormActions>(
    () => ({
      onChange: (value) => setInlineForm((prev) => (prev ? { ...prev, value, error: null } : prev)),
      onCancel: () => setInlineForm(null),
      onSubmit: () => actionsRef.current.handleInlineFormSubmit(),
    }),
    [],
  );

  const editorPanel = selectedFile ? (
    <View
      style={[
        styles.editorPane,
        { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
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
          <Text style={[styles.smallText, { color: theme.colors.foregroundMuted }]}>
            {fileExistsOnDisk
              ? `${formatBytes(selectedFileItem?.bytes ?? editorText.length)}${
                  editorDirty ? ` · ${t("common.unsavedChanges")}` : ""
                }`
              : t("knowledge.newFile")}
          </Text>
        </View>

        <View style={styles.editorActions}>
          {isMarkdownFile ? (
            <FactoryButton
              theme={theme}
              size="sm"
              variant="surface"
              icon={previewMode ? "Pencil" : "Eye"}
              label={previewMode ? t("common.edit") : t("common.preview")}
              onPress={() => setPreviewMode((prev) => !prev)}
            />
          ) : null}

          <FactoryIconButton
            theme={theme}
            icon="RefreshCw"
            size={13}
            surface="surface0"
            accessibilityLabel={t("knowledge.reloadFileA11y")}
            disabled={editorBusy || readQuery.isFetching}
            onPress={() => void handleReloadSelectedFile()}
          />

          {fileExistsOnDisk ? (
            <FactoryIconButton
              theme={theme}
              icon="Trash2"
              size={13}
              surface="surface0"
              color={theme.colors.statusDanger}
              accessibilityLabel={t("knowledge.deleteFileA11y", { file: selectedFileLabel ?? "" })}
              disabled={editorBusy || readQuery.isLoading || readFailed}
              onPress={() => setConfirmingDelete(true)}
            />
          ) : null}

          <FactoryButton
            theme={theme}
            size="sm"
            variant="primary"
            icon="Save"
            label={t("common.save")}
            loading={writeMutation.isPending}
            disabled={editorBusy || readQuery.isLoading || readFailed}
            onPress={() => void handleSaveFile()}
          />
        </View>
      </View>

      {remoteUpdatedWhileDirty && !editorConflict ? (
        <FactoryErrorBanner
          theme={theme}
          tone="warning"
          message={t("knowledge.remoteUpdatedNotice")}
          actionLabel={t("common.reload")}
          onAction={() => void handleReloadSelectedFile()}
        />
      ) : null}

      {editorError ? (
        <FactoryErrorBanner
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
            { backgroundColor: theme.colors.surface2, borderColor: theme.colors.statusDanger },
          ]}
        >
          <Text style={[styles.confirmText, { color: theme.colors.foreground }]}>
            {isDeletingWholeSkill
              ? t("knowledge.confirmDeleteWholeSkill", { id: selectedFile.id })
              : t("knowledge.confirmDeleteFile", { file: selectedFileLabel ?? "" })}
          </Text>
          <View style={styles.confirmActions}>
            <FactoryButton
              theme={theme}
              size="sm"
              variant="surface"
              label={t("common.cancel")}
              disabled={deleteMutation.isPending}
              onPress={() => setConfirmingDelete(false)}
            />
            <FactoryButton
              theme={theme}
              size="sm"
              variant="danger"
              icon="Trash2"
              label={isDeletingWholeSkill ? t("knowledge.deleteSkillButton") : t("common.delete")}
              loading={deleteMutation.isPending}
              onPress={() => void handleDeleteFile()}
            />
          </View>
        </View>
      ) : null}

      {readQuery.isLoading ? (
        <FactoryLoadingBox theme={theme} label={t("knowledge.loadingFile")} />
      ) : readQuery.error ? (
        <FactoryErrorBanner
          theme={theme}
          message={t("knowledge.readFileError", { error: getErrorMessage(readQuery.error) })}
        />
      ) : previewMode && isMarkdownFile ? (
        <View
          style={[
            styles.previewBox,
            compact ? styles.previewBoxCompact : styles.previewBoxWide,
            { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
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
            if (editorError && !editorConflict) setEditorError(null);
          }}
          placeholder={t("knowledge.editorPlaceholder", { file: selectedFileLabel ?? "" })}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          numberOfLines={22}
          editable={!editorBusy}
          style={[
            styles.codeEditor,
            compact ? styles.codeEditorCompact : styles.codeEditorWide,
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
    <FactoryEmptyCard theme={theme} icon="FileText" title={t("knowledge.selectAFile")} />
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

  const dreamToneColor =
    dreamSpec.tone === "danger"
      ? theme.colors.statusDanger
      : dreamSpec.tone === "success"
        ? theme.colors.statusSuccess
        : dreamSpec.tone === "warning"
          ? theme.colors.statusWarning
          : theme.colors.accent;

  const isMemoryTab = activeTab === "memory";
  const scopeDisabledNotice =
    listQuery.data && (isMemoryTab ? !savedMemoryEnabled : !savedSkillsEnabled)
      ? t(isMemoryTab ? "knowledge.memoryOffNotice" : "knowledge.skillsOffNotice")
      : null;

  const content = !normalizedTarget ? (
    <FactoryErrorBanner
      theme={theme}
      tone="muted"
      icon="Info"
      message={t("knowledge.unsavedRecordHint")}
    />
  ) : (
    <View style={styles.root}>
      {pendingToggleNotice ? (
        <FactoryErrorBanner theme={theme} tone="muted" message={pendingToggleNotice} />
      ) : null}

      {!dialog && pendingConfirmation ? pendingConfirmation : null}

      <View style={styles.topTabRow}>
        <View style={compact ? styles.flexOne : undefined}>
          <SegmentedTabs
            tabs={tabs}
            activeId={activeTab}
            onSelect={requestTabSwitch}
            theme={theme}
            compact={compact}
          />
        </View>

        {activeTab !== "history" ? (
          <FactoryIconButton
            theme={theme}
            icon="RefreshCw"
            size={14}
            accessibilityLabel={t("knowledge.refreshKnowledgeFiles")}
            loading={listQuery.isFetching}
            onPress={() => void listQuery.refetch()}
          />
        ) : null}
      </View>

      {listQuery.error && activeTab !== "history" ? (
        <FactoryErrorBanner
          theme={theme}
          icon="AlertTriangle"
          message={t("knowledge.loadKnowledgeError", { error: getErrorMessage(listQuery.error) })}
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
      ) : (
        <View style={styles.sectionStack}>
          {scopeDisabledNotice ? (
            <FactoryErrorBanner theme={theme} tone="warning" icon="Info" message={scopeDisabledNotice} />
          ) : null}

          {isMemoryTab ? (
            <View
              style={[
                styles.dreamBar,
                compact ? styles.dreamBarCompact : styles.dreamBarWide,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.dreamStatusCol}>
                <View style={styles.dreamStatusRow}>
                  {dreamBusy ? (
                    <ActivityIndicator size="small" color={theme.colors.statusWarning} />
                  ) : (
                    <Icon name="Sparkles" size={14} color={dreamToneColor} />
                  )}
                  <Text style={[styles.dreamStatusText, { color: theme.colors.foreground }]}>
                    {t("knowledge.dreamingStatusLine", { status: t(dreamSpec.key) })}
                  </Text>
                </View>
                {dreamState?.error || dreamError ? (
                  <Text style={[styles.dreamErrorText, { color: theme.colors.statusDanger }]}>
                    {dreamError ?? dreamState?.error}
                  </Text>
                ) : null}
              </View>

              <FactoryButton
                theme={theme}
                size="sm"
                variant="primary"
                icon="Sparkles"
                label={dreamBusy ? t("knowledge.dreamStatusRunning") : t("knowledge.dreamNow")}
                accessibilityLabel={t("knowledge.dreamNow")}
                loading={dreamStart.isPending || dreamBusy}
                disabled={!savedMemoryEnabled}
                onPress={() => void handleDreamNow()}
              />
            </View>
          ) : null}

          {listQuery.isLoading ? (
            <FactoryLoadingBox
              theme={theme}
              label={t(isMemoryTab ? "knowledge.loadingMemoryFiles" : "knowledge.loadingSkills")}
            />
          ) : (
            <SplitPaneLayout
              compact={compact}
              sidebarWidth={300}
              sidebar={
                isMemoryTab ? (
                  <MemorySidebar
                    theme={theme}
                    t={t}
                    itemsByKey={itemsByKey}
                    topicItems={topicItems}
                    selectedFileKey={selectedFileKey}
                    topicForm={inlineForm?.kind === "topic" ? inlineForm : null}
                    inlineActions={inlineActions}
                    onToggleTopicForm={onToggleTopicForm}
                    onSelectFile={onSelectFileStable}
                  />
                ) : (
                  <SkillsSidebar
                    theme={theme}
                    t={t}
                    scope={normalizedTarget.scope}
                    skillGroups={skillGroups}
                    selectedFileKey={selectedFileKey}
                    skillForm={inlineForm && inlineForm.kind !== "topic" ? inlineForm : null}
                    inlineActions={inlineActions}
                    onToggleSkillForm={onToggleSkillForm}
                    onStartAddFile={onStartAddFile}
                    onSelectFile={onSelectFileStable}
                  />
                )
              }
              detail={editorPanel}
            />
          )}
        </View>
      )}
    </View>
  );

  if (!dialog) return content;

  return (
    <FactoryDialog
      title={dialog.title}
      subtitle={dialog.subtitle}
      icon={<Icon name="BookOpen" size={18} color={theme.colors.foreground} />}
      open={dialog.open}
      onRequestClose={handleDialogRequestClose}
      theme={theme}
      compact={compact}
      platform={dialog.platform}
      confirmation={pendingConfirmation}
      maxWidth={dialog.maxWidth ?? 1400}
      fullHeight
    >
      {content}
    </FactoryDialog>
  );
}

export interface KnowledgeManagerDialogProps {
  open: boolean;
  onRequestClose(): void;
  hostId: string;
  target: KnowledgeTarget | null;
  title: string;
  subtitle?: string;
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
  pendingToggleNotice,
  theme,
  compact,
  platform,
}: KnowledgeManagerDialogProps) {
  return (
    <KnowledgeManager
      hostId={hostId}
      target={target}
      pendingToggleNotice={pendingToggleNotice}
      dialog={{ open, title, subtitle, platform, maxWidth: 1400, onRequestClose }}
      theme={theme}
      compact={compact}
      active={open}
    />
  );
}

const styles = StyleSheet.create({
  root: { gap: 14 },
  topTabRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  flexOne: { flex: 1 },
  sectionStack: { gap: 12 },
  dreamBar: { borderWidth: 1, borderRadius: 10, padding: 12, gap: 12 },
  dreamBarCompact: { flexDirection: "column", alignItems: "stretch" },
  dreamBarWide: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  dreamStatusCol: { flex: 1, gap: 4 },
  dreamStatusRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  dreamStatusText: { fontSize: 13, fontWeight: "600" },
  dreamErrorText: { fontSize: 12, marginTop: 2 },
  sidebarStack: { gap: 10 },
  groupHeaderRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, marginTop: 4 },
  groupLabel: { fontSize: 11, fontWeight: "600" },
  inlineForm: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 8 },
  inlineInput: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 7, fontSize: 13 },
  inlineFormActions: { flexDirection: "row", justifyContent: "flex-end", gap: 6 },
  fileList: { gap: 6 },
  fileRow: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 9, gap: 3 },
  fileRowTop: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  fileRowTitle: { flex: 1, fontSize: 13, fontWeight: "600" },
  fileRowSize: { fontSize: 11, flexShrink: 0 },
  smallText: { fontSize: 11 },
  emptyListNote: { fontSize: 12 },
  skillCardsList: { gap: 10 },
  skillCard: { borderWidth: 1, borderRadius: 10, padding: 10, gap: 8 },
  skillCardTitleCol: { gap: 2 },
  skillDescription: { fontSize: 12, lineHeight: 16 },
  skillFilesTree: { gap: 5 },
  treeFileRow: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 6 },
  treeFilePath: { flex: 1, fontSize: 12 },
  addSubfileForm: { gap: 6, paddingTop: 4 },
  addFileLink: { flexDirection: "row", alignItems: "center", gap: 4, alignSelf: "flex-start", paddingVertical: 2 },
  addFileLinkText: { fontSize: 11, fontWeight: "500" },
  editorPane: { borderWidth: 1, borderRadius: 10, padding: 14, gap: 10 },
  editorHeader: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 },
  editorTitleCol: { flex: 1, minWidth: 160, gap: 2 },
  editorFileName: { fontSize: 14, fontWeight: "600" },
  editorActions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  confirmBar: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 8 },
  confirmText: { fontSize: 12, lineHeight: 17 },
  confirmActions: { flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 },
  previewBox: { borderWidth: 1, borderRadius: 8, padding: 14 },
  previewBoxCompact: { minHeight: 300 },
  previewBoxWide: { minHeight: 480 },
  codeEditor: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 14, paddingVertical: 12, fontSize: 13, fontFamily: MONOSPACE_FONT, textAlignVertical: "top" },
  codeEditorCompact: { minHeight: 340 },
  codeEditorWide: { minHeight: 500 },
  mutedText: { fontSize: 13 },
});
