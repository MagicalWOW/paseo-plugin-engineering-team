import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps, ProjectRef } from "@getpaseo/plugin/client";
import { useProjects } from "@getpaseo/plugin/client";
import {
  Icon,
  ProjectIcon,
  ScrollView,
  SettingsCard,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Switch, Text, View } from "react-native";
import {
  type EngineerConfig,
  isGlobalMemoryIncluded,
  isProjectMemoryEnabled,
  isProjectSkillsEnabled,
  type KnowledgeTarget,
  type ProjectEngineerAssignment,
  type ProjectTeamConfig,
  type ProjectTeamSummary,
} from "../shared/types";
import {
  getErrorMessage,
  useEngineersList,
  useProjectsList,
  useProjectSummaries,
  useProjectTeam,
  useSaveProjectTeam,
} from "./host-data";
import { type TeamTranslator, useTeamTranslation } from "./i18n";
import { KnowledgeManagerDialog } from "./knowledge-manager";
import { DiscardConfirmation } from "./team-dialog";
import {
  PillBadge,
  SearchToolbar,
  TeamButton,
  TeamEmptyCard,
  TeamErrorBanner,
  TeamLoadingBox,
} from "./team-ui";

const EMPTY_PROJECT_CONFIG: ProjectTeamConfig = { version: 1, engineers: {} };
const EMPTY_PROJECTS: readonly never[] = [];
const EMPTY_ENGINEERS: readonly EngineerConfig[] = [];
const EMPTY_SUMMARIES: readonly ProjectTeamSummary[] = [];

const memoize: typeof memo =
  typeof memo === "function" ? memo : (((c: unknown) => c) as typeof memo);

function cloneAssignment(a: ProjectEngineerAssignment): ProjectEngineerAssignment {
  const cloned: ProjectEngineerAssignment = {};
  if (a.default === true) cloned.default = true;
  if (a.projectMemoryEnabled !== undefined) cloned.projectMemoryEnabled = a.projectMemoryEnabled;
  if (a.muteGlobalMemory !== undefined) cloned.muteGlobalMemory = a.muteGlobalMemory;
  if (a.projectSkillsEnabled !== undefined) cloned.projectSkillsEnabled = a.projectSkillsEnabled;
  return cloned;
}

function assignmentKnowledgeFlagsEqual(
  left: ProjectEngineerAssignment | undefined,
  right: ProjectEngineerAssignment | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    isProjectMemoryEnabled(left) === isProjectMemoryEnabled(right) &&
    isGlobalMemoryIncluded(left) === isGlobalMemoryIncluded(right) &&
    isProjectSkillsEnabled(left) === isProjectSkillsEnabled(right)
  );
}

function configsEqual(a: ProjectTeamConfig, b: ProjectTeamConfig): boolean {
  const keysA = Object.keys(a.engineers).sort();
  const keysB = Object.keys(b.engineers).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (key !== keysB[i]) return false;
    const left = a.engineers[key];
    const right = b.engineers[key];
    if (Boolean(left?.default) !== Boolean(right?.default)) return false;
    if (!assignmentKnowledgeFlagsEqual(left, right)) return false;
  }
  return true;
}

function cloneProjectConfig(source: ProjectTeamConfig): ProjectTeamConfig {
  const cloned: ProjectTeamConfig = { version: 1, engineers: {} };
  for (const [slug, assignment] of Object.entries(source.engineers)) {
    cloned.engineers[slug] = cloneAssignment(assignment);
  }
  return cloned;
}

function deriveProjectLabelFromPath(projectPath: string, fallback: string): string {
  const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return fallback;
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

function resolveSummaryBadge(
  summary: ProjectTeamSummary,
  theme: PluginTheme,
  t: TeamTranslator,
) {
  if (summary.status === "ok") {
    const count = summary.assignedCount ?? 0;
    return {
      icon: "Users",
      iconColor: count > 0 ? theme.colors.accent : theme.colors.foregroundMuted,
      textColor: count > 0 ? theme.colors.foreground : theme.colors.foregroundMuted,
      borderColor: theme.colors.border,
      label: t("common.engineerCount", { count }),
    };
  }
  if (summary.status === "invalid") {
    return {
      icon: "AlertTriangle",
      iconColor: theme.colors.statusDanger,
      textColor: theme.colors.statusDanger,
      borderColor: theme.colors.statusDanger,
      label: t("project.invalidConfig"),
    };
  }
  return {
    icon: "AlertCircle",
    iconColor: theme.colors.foregroundMuted,
    textColor: theme.colors.foregroundMuted,
    borderColor: theme.colors.border,
    label: t("project.unavailable"),
  };
}

function ProjectIdentity({
  projectRef,
  name,
  path,
  theme,
  fallbackIconColor,
  trailing,
}: {
  projectRef: ProjectRef | null;
  name: string;
  path: string;
  theme: PluginTheme;
  fallbackIconColor?: string;
  trailing?: ReactNode;
}) {
  return (
    <>
      <View style={styles.projectRowIcon}>
        {projectRef ? (
          <ProjectIcon project={projectRef} displayName={name} size={20} />
        ) : (
          <Icon name="FolderKanban" size={18} color={fallbackIconColor ?? theme.colors.foregroundMuted} />
        )}
      </View>
      <View style={styles.projectRowMain}>
        <Text numberOfLines={1} style={[styles.projectRowName, { color: theme.colors.foreground }]}>
          {name}
        </Text>
        <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.smallMutedText, { color: theme.colors.foregroundMuted }]}>
          {path}
        </Text>
        {trailing}
      </View>
    </>
  );
}

interface ProjectEngineerCardProps {
  engineer: EngineerConfig;
  assignment: ProjectEngineerAssignment | undefined;
  savedAssignment: ProjectEngineerAssignment | undefined;
  expanded: boolean;
  editingDisabled: boolean;
  theme: PluginTheme;
  t: TeamTranslator;
  starButton: ReactNode;
  onToggleExpanded(slug: string): void;
  onToggleEngineer(engineer: EngineerConfig, assigned: boolean): void;
  onFlagChange(
    slug: string,
    field: "projectMemoryEnabled" | "muteGlobalMemory" | "projectSkillsEnabled",
    nextVal: boolean,
  ): void;
  onManageKnowledge(engineer: EngineerConfig): void;
}

const ProjectEngineerCard = memoize(
  function ProjectEngineerCard({
    engineer,
    assignment,
    savedAssignment,
    expanded,
    editingDisabled,
    theme,
    t,
    starButton,
    onToggleExpanded,
    onToggleEngineer,
    onFlagChange,
    onManageKnowledge,
  }: ProjectEngineerCardProps) {
    const hasUnsavedKnowledgeToggles =
      savedAssignment && !assignmentKnowledgeFlagsEqual(assignment, savedAssignment);

    const identity = (
      <View style={styles.projectRowMain}>
        <Text numberOfLines={1} style={[styles.projectRowName, { color: theme.colors.foreground }]}>
          {engineer.name}
        </Text>
        <Text numberOfLines={1} style={[styles.smallMutedText, { color: theme.colors.foregroundMuted }]}>
          @{engineer.slug}
        </Text>
      </View>
    );

    return (
      <SettingsCard>
        <View style={styles.assignedCardHeader}>
          {assignment ? (
            <>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("project.settingsFor", { name: engineer.name })}
                accessibilityState={{ expanded }}
                onPress={() => onToggleExpanded(engineer.slug)}
                style={styles.disclosure}
              >
                <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={18} color={theme.colors.foreground} />
                {identity}
              </Pressable>
              {starButton}
            </>
          ) : (
            <View style={styles.disclosure}>
              <View style={styles.chevronSpacer} />
              {identity}
            </View>
          )}
          <Switch
            accessibilityLabel={t("project.assignToProject", { name: engineer.name })}
            value={Boolean(assignment)}
            disabled={editingDisabled}
            thumbColor={theme.colors.accentForeground}
            trackColor={{ false: theme.colors.border, true: theme.colors.accent }}
            onValueChange={(nextAssigned) => onToggleEngineer(engineer, nextAssigned)}
          />
        </View>
        {assignment && expanded ? (
          <View style={styles.cardBody}>
            <View style={[styles.knowledgeTogglesCard, { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border }]}>
              <SettingsSwitch
                label={t("project.projectMemoryLabel")}
                value={isProjectMemoryEnabled(assignment)}
                disabled={editingDisabled}
                onValueChange={(nextVal) => onFlagChange(engineer.slug, "projectMemoryEnabled", nextVal)}
              />
              <SettingsSwitch
                label={t("project.projectSkillsLabel")}
                value={isProjectSkillsEnabled(assignment)}
                disabled={editingDisabled}
                onValueChange={(nextVal) => onFlagChange(engineer.slug, "projectSkillsEnabled", nextVal)}
              />
              <SettingsSwitch
                label={t("common.globalMemoryLabel")}
                value={isGlobalMemoryIncluded(assignment)}
                disabled={editingDisabled}
                onValueChange={(nextVal) => onFlagChange(engineer.slug, "muteGlobalMemory", !nextVal)}
              />
              <View style={[styles.manageKnowledgeRow, { borderTopColor: theme.colors.border }]}>
                {savedAssignment ? (
                  <View style={styles.manageKnowledgeGroup}>
                    <TeamButton
                      theme={theme}
                      size="sm"
                      icon="BookOpen"
                      label={t("common.manageKnowledge")}
                      disabled={editingDisabled}
                      onPress={() => onManageKnowledge(engineer)}
                    />
                    {hasUnsavedKnowledgeToggles ? (
                      <Text style={[styles.smallMutedText, { color: theme.colors.foregroundMuted }]}>
                        {t("project.unsavedToggleHint")}
                      </Text>
                    ) : null}
                  </View>
                ) : (
                  <Text style={[styles.smallMutedText, { color: theme.colors.foregroundMuted }]}>
                    {t("common.saveFirstHint")}
                  </Text>
                )}
              </View>
            </View>
          </View>
        ) : null}
      </SettingsCard>
    );
  },
  (prev, next) =>
    prev.engineer === next.engineer &&
    prev.assignment === next.assignment &&
    prev.savedAssignment === next.savedAssignment &&
    prev.expanded === next.expanded &&
    prev.editingDisabled === next.editingDisabled &&
    prev.theme === next.theme &&
    prev.t === next.t,
);

export interface ProjectAssignmentsListProps extends PluginHostProps {
  onSelectProject(projectPath: string): void;
}

export function ProjectAssignmentsList({
  theme,
  host,
  layout,
  onSelectProject,
}: ProjectAssignmentsListProps) {
  const { t } = useTeamTranslation();
  const projectsQuery = useProjectsList(true, host.id);
  const projectRefs = useProjects();
  const summariesQuery = useProjectSummaries(true);
  const summaries = summariesQuery.data?.summaries ?? EMPTY_SUMMARIES;
  const hasAnyDefault = summaries.some((s) => Boolean(s.defaultSlug));
  const engineersQuery = useEngineersList(hasAnyDefault);

  const [searchQuery, setSearchQuery] = useState("");
  const projects = projectsQuery.data ?? EMPTY_PROJECTS;
  const engineers = engineersQuery.data?.engineers ?? EMPTY_ENGINEERS;

  const engineerNameBySlug = useMemo(
    () => new Map(engineers.map((eng) => [eng.slug, eng.name])),
    [engineers],
  );

  const summaryLookups = useMemo(() => {
    const byPath = new Map<string, ProjectTeamSummary>();
    const byId = new Map<string, ProjectTeamSummary>();
    for (const summary of summaries) {
      if (summary.projectPath) byPath.set(summary.projectPath, summary);
      byId.set(summary.projectId, summary);
    }
    return { byPath, byId };
  }, [summaries]);

  const projectRefById = useMemo(() => {
    const map = new Map<string, ProjectRef>();
    for (const ref of projectRefs) {
      if (ref.hostId === host.id || !map.has(ref.id)) map.set(ref.id, ref);
    }
    return map;
  }, [host.id, projectRefs]);

  const filteredProjects = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(needle) || p.path.toLowerCase().includes(needle),
    );
  }, [projects, searchQuery]);

  const isRefreshing = projectsQuery.isFetching || summariesQuery.isFetching;

  return (
    <View style={styles.listRoot}>
      <SearchToolbar
        value={searchQuery}
        onChangeText={setSearchQuery}
        placeholder={t("project.searchProjectsPlaceholder")}
        theme={theme}
        onRefresh={() => {
          void projectsQuery.refetch();
          void summariesQuery.refetch();
        }}
        refreshing={isRefreshing}
        refreshLabel={t("project.refreshProjects")}
      />

      {summariesQuery.error ? (
        <TeamErrorBanner theme={theme} tone="muted" icon="AlertCircle" message={t("project.summariesError")} />
      ) : null}

      {projectsQuery.isLoading ? (
        <TeamLoadingBox theme={theme} label={t("project.loadingProjects")} />
      ) : projectsQuery.error ? (
        <TeamErrorBanner
          theme={theme}
          title={t("project.loadProjectsError")}
          message={getErrorMessage(projectsQuery.error)}
        />
      ) : projects.length === 0 ? (
        <TeamEmptyCard
          theme={theme}
          icon="FolderKanban"
          title={t("project.noProjectsTitle")}
          hint={t("project.noProjectsHint")}
        />
      ) : filteredProjects.length === 0 ? (
        <TeamEmptyCard
          theme={theme}
          title={t("project.noMatchingProjects")}
          actionLabel={t("project.clearSearch")}
          onAction={() => setSearchQuery("")}
        />
      ) : (
        <View style={styles.projectRowsList}>
          {filteredProjects.map((project) => {
            const summary =
              summaryLookups.byId.get(project.id) ??
              (project.path ? summaryLookups.byPath.get(project.path) : undefined) ??
              null;
            const defaultLabel = summary?.defaultSlug
              ? (engineerNameBySlug.get(summary.defaultSlug) ?? `@${summary.defaultSlug}`)
              : null;

            const statusBadge = summary ? (
              <View style={[styles.projectBadgesWrap, layout.compact ? styles.projectBadgesCompact : styles.projectBadgesWide]}>
                <PillBadge theme={theme} {...resolveSummaryBadge(summary, theme, t)} />
                {defaultLabel ? (
                  <PillBadge
                    theme={theme}
                    icon="Star"
                    iconColor={theme.colors.accent}
                    label={defaultLabel}
                    textColor={theme.colors.foreground}
                    borderColor={theme.colors.accent}
                    truncate
                  />
                ) : null}
              </View>
            ) : summariesQuery.isLoading ? (
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            ) : null;

            return (
              <Pressable
                key={project.id}
                accessibilityRole="button"
                accessibilityLabel={t("project.configureTeamFor", { name: project.name })}
                onPress={() => onSelectProject(project.path)}
                style={({ pressed }) => [
                  styles.projectRowCard,
                  {
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <ProjectIdentity
                  projectRef={projectRefById.get(project.id) ?? null}
                  name={project.name}
                  path={project.path}
                  theme={theme}
                  trailing={layout.compact && statusBadge ? <View style={styles.compactBadgesSlot}>{statusBadge}</View> : null}
                />
                {!layout.compact ? statusBadge : null}
                <Icon name="ChevronRight" size={16} color={theme.colors.foregroundMuted} />
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

export interface ProjectAssignmentEditorProps extends PluginHostProps {
  projectPath: string;
  suspended?: boolean;
  onClose(): void;
  onCreateEngineer?: () => void;
  onNavigationBlockedChange?: (blocked: boolean) => void;
}

export function ProjectAssignmentEditor({
  theme,
  host,
  layout,
  projectPath,
  onNavigationBlockedChange,
  suspended = false,
  onClose,
  onCreateEngineer,
}: ProjectAssignmentEditorProps) {
  const { t } = useTeamTranslation();
  const toast = useToast();
  const cleanPath = projectPath.trim();
  const isActive = cleanPath.length > 0;

  const projectsQuery = useProjectsList(isActive, host.id);
  const projectRefs = useProjects();
  const engineersQuery = useEngineersList(isActive);
  const projectTeamQuery = useProjectTeam(cleanPath, isActive);
  const saveProjectTeam = useSaveProjectTeam();

  const initialConfig = projectTeamQuery.data?.config ?? EMPTY_PROJECT_CONFIG;
  const [draftConfig, setDraftConfig] = useState<ProjectTeamConfig>(() => cloneProjectConfig(initialConfig));
  const [syncedConfig, setSyncedConfig] = useState<ProjectTeamConfig>(() => cloneProjectConfig(initialConfig));
  const [remoteChangedWhileDirty, setRemoteChangedWhileDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [knowledgeEngineer, setKnowledgeEngineer] = useState<EngineerConfig | null>(null);
  const [expandedSlugs, setExpandedSlugs] = useState<Set<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");

  // Restore staged settings if a switch is turned off and back on before saving.
  const removedAssignments = useRef(new Map<string, ProjectEngineerAssignment>());
  const draftConfigRef = useRef(draftConfig);
  draftConfigRef.current = draftConfig;
  const syncedConfigRef = useRef(syncedConfig);
  syncedConfigRef.current = syncedConfig;

  function applySyncedConfig(next: ProjectTeamConfig) {
    const cloned = cloneProjectConfig(next);
    syncedConfigRef.current = cloned;
    setSyncedConfig(cloned);
    draftConfigRef.current = cloned;
    setDraftConfig(cloned);
    setRemoteChangedWhileDirty(false);
  }

  // Dirty-aware sync: apply server refetches only when the user has no unsaved local edits.
  useEffect(() => {
    const incoming = projectTeamQuery.data?.config;
    if (!incoming || !cleanPath) return;
    if (!configsEqual(draftConfigRef.current, syncedConfigRef.current)) {
      setRemoteChangedWhileDirty(!configsEqual(incoming, syncedConfigRef.current));
      return;
    }
    if (configsEqual(syncedConfigRef.current, incoming)) {
      setRemoteChangedWhileDirty(false);
      return;
    }
    removedAssignments.current.clear();
    applySyncedConfig(incoming);
  }, [cleanPath, projectTeamQuery.data?.config]);

  const projects = projectsQuery.data ?? EMPTY_PROJECTS;
  const selectedProject = useMemo(
    () => projects.find((entry) => entry.path === cleanPath) ?? null,
    [projects, cleanPath],
  );
  const selectedProjectRef = useMemo(() => {
    if (!selectedProject) return null;
    return (
      projectRefs.find((ref) => ref.id === selectedProject.id && ref.hostId === host.id) ??
      projectRefs.find((ref) => ref.id === selectedProject.id) ??
      null
    );
  }, [host.id, projectRefs, selectedProject]);

  const savedConfig: ProjectTeamConfig = projectTeamQuery.data?.config ?? EMPTY_PROJECT_CONFIG;
  const savedConfigRef = useRef(savedConfig);
  savedConfigRef.current = savedConfig;

  const parseError = projectTeamQuery.data?.parseError ?? null;
  const hasParseError = Boolean(parseError);
  const fetchError = projectTeamQuery.error ? getErrorMessage(projectTeamQuery.error) : null;
  const hasBlockingFetchError = Boolean(fetchError) && !projectTeamQuery.data;
  const editingDisabled =
    saveProjectTeam.isPending || hasParseError || hasBlockingFetchError || projectTeamQuery.isLoading;

  const isDirty = useMemo(
    () =>
      cleanPath.length > 0 &&
      !hasBlockingFetchError &&
      !projectTeamQuery.isLoading &&
      (hasParseError
        ? !configsEqual(draftConfig, syncedConfig)
        : !configsEqual(draftConfig, savedConfig)),
    [cleanPath.length, draftConfig, hasBlockingFetchError, hasParseError, projectTeamQuery.isLoading, savedConfig, syncedConfig],
  );

  useEffect(() => {
    if (!isDirty && confirmingDiscard) setConfirmingDiscard(false);
  }, [isDirty, confirmingDiscard]);

  const engineers = engineersQuery.data?.engineers ?? EMPTY_ENGINEERS;
  const knownEngineerSlugs = useMemo(() => new Set(engineers.map((entry) => entry.slug)), [engineers]);
  const orphanedSlugs = useMemo(
    () => Object.keys(draftConfig.engineers).filter((slug) => !knownEngineerSlugs.has(slug)).sort(),
    [draftConfig.engineers, knownEngineerSlugs],
  );
  const indexedEngineers = useMemo(
    () =>
      engineers.map((eng) => ({
        engineer: eng,
        haystack: [eng.name, `@${eng.slug}`, ...eng.guilds].join(" ").toLowerCase(),
      })),
    [engineers],
  );
  const visibleEngineers = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return engineers;
    const out: EngineerConfig[] = [];
    for (const item of indexedEngineers) {
      if (item.haystack.includes(needle)) out.push(item.engineer);
    }
    return out;
  }, [engineers, indexedEngineers, searchQuery]);

  const navigationBlocked = isDirty || saveProjectTeam.isPending || suspended || !!knowledgeEngineer;
  useEffect(() => {
    onNavigationBlockedChange?.(navigationBlocked);
  }, [navigationBlocked, onNavigationBlockedChange]);

  function clearEditNotices() {
    setSaveError(null);
    setConfirmingDiscard(false);
  }

  function handleRemoveOrphanedSlug(slug: string) {
    if (editingDisabled) return;
    clearEditNotices();
    setDraftConfig((prev) => {
      if (!prev.engineers[slug]) return prev;
      const nextEngineers = { ...prev.engineers };
      delete nextEngineers[slug];
      return { version: 1, engineers: nextEngineers };
    });
  }

  function handleToggleEngineer(engineer: EngineerConfig, assigned: boolean) {
    if (editingDisabled) return;
    clearEditNotices();
    const previous = draftConfigRef.current.engineers[engineer.slug];
    if (!assigned && previous) {
      removedAssignments.current.set(engineer.slug, previous);
      setExpandedSlugs((prev) => {
        if (!prev.has(engineer.slug)) return prev;
        const next = new Set(prev);
        next.delete(engineer.slug);
        return next;
      });
    }
    const removed = removedAssignments.current.get(engineer.slug);
    setDraftConfig((prev) => {
      const nextEngineers = { ...prev.engineers };
      if (assigned) {
        const restored: ProjectEngineerAssignment = removed ? cloneAssignment(removed) : {};
        if (Object.values(nextEngineers).some((entry) => entry.default)) delete restored.default;
        nextEngineers[engineer.slug] = restored;
      } else {
        delete nextEngineers[engineer.slug];
      }
      return { version: 1, engineers: nextEngineers };
    });
  }

  function toggleExpanded(slug: string) {
    setExpandedSlugs((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) next.delete(slug);
      else next.add(slug);
      return next;
    });
  }

  function handleToggleDefault(engineer: EngineerConfig, makeDefault: boolean) {
    if (editingDisabled) return;
    clearEditNotices();
    setDraftConfig((prev) => {
      if (!prev.engineers[engineer.slug]) return prev;
      const nextEngineers: ProjectTeamConfig["engineers"] = {};
      for (const [slug, assignment] of Object.entries(prev.engineers)) {
        const shouldBeDefault = makeDefault && slug === engineer.slug;
        if (Boolean(assignment.default) === shouldBeDefault) {
          nextEngineers[slug] = assignment;
          continue;
        }
        const cloned = cloneAssignment(assignment);
        if (shouldBeDefault) cloned.default = true;
        else delete cloned.default;
        nextEngineers[slug] = cloned;
      }
      return { version: 1, engineers: nextEngineers };
    });
  }

  function handleAssignmentFlagChange(
    slug: string,
    field: "projectMemoryEnabled" | "muteGlobalMemory" | "projectSkillsEnabled",
    nextVal: boolean,
  ) {
    if (editingDisabled) return;
    clearEditNotices();
    setDraftConfig((prev) => {
      const existing = prev.engineers[slug];
      if (!existing) return prev;
      const cloned = cloneAssignment(existing);
      const savedAssignment = savedConfigRef.current.engineers[slug];
      const defaultValue = field === "muteGlobalMemory" ? false : true;
      if (nextVal === defaultValue && savedAssignment?.[field] === undefined) delete cloned[field];
      else cloned[field] = nextVal;
      return { version: 1, engineers: { ...prev.engineers, [slug]: cloned } };
    });
  }

  function handleReset() {
    removedAssignments.current.clear();
    setExpandedSlugs(new Set());
    applySyncedConfig(savedConfig);
    clearEditNotices();
  }

  async function handleSave() {
    if (!cleanPath || editingDisabled || !isDirty) return;
    try {
      setSaveError(null);
      const saved = await saveProjectTeam.mutateAsync({ projectPath: cleanPath, config: draftConfig });
      applySyncedConfig(saved.config);
      setConfirmingDiscard(false);
      toast.show(t("project.savedToast"), { variant: "success" });
      onClose();
    } catch (error) {
      const message = getErrorMessage(error);
      setSaveError(message);
      setConfirmingDiscard(false);
      toast.error(message);
    }
  }

  function handleRequestClose() {
    if (suspended || knowledgeEngineer !== null || saveProjectTeam.isPending) return;
    if (confirmingDiscard) {
      setConfirmingDiscard(false);
      return;
    }
    if (isDirty) {
      setConfirmingDiscard(true);
      return;
    }
    onClose();
  }

  const projectTitle =
    selectedProject?.name ?? deriveProjectLabelFromPath(cleanPath, t("project.defaultTitle"));
  const configPathLabel =
    projectTeamQuery.data?.configPath ??
    (cleanPath ? `${cleanPath}/.paseo/engineers.json` : ".paseo/engineers.json");
  const saveBlockedByState = hasParseError || hasBlockingFetchError || projectTeamQuery.isLoading;

  const discardConfirmationNode =
    confirmingDiscard && isDirty ? (
      <DiscardConfirmation
        message={
          hasParseError
            ? t("project.discardParseError")
            : saveBlockedByState
              ? t("project.discardSaveBlocked")
              : t("project.discardMessage")
        }
        theme={theme}
        compact={layout.compact}
        busy={saveProjectTeam.isPending}
        onKeepEditing={() => setConfirmingDiscard(false)}
        onDiscard={() => {
          setConfirmingDiscard(false);
          onClose();
        }}
        onSave={saveBlockedByState ? undefined : () => void handleSave()}
      />
    ) : undefined;

  const projectKnowledgeTarget = useMemo<KnowledgeTarget | null>(
    () =>
      knowledgeEngineer && cleanPath
        ? { scope: "project", projectPath: cleanPath, engineerSlug: knowledgeEngineer.slug }
        : null,
    [cleanPath, knowledgeEngineer],
  );

  const hidden = suspended || knowledgeEngineer !== null;
  const knowledgePendingToggleNotice =
    knowledgeEngineer &&
    draftConfig.engineers[knowledgeEngineer.slug] &&
    savedConfig.engineers[knowledgeEngineer.slug] &&
    !assignmentKnowledgeFlagsEqual(
      draftConfig.engineers[knowledgeEngineer.slug],
      savedConfig.engineers[knowledgeEngineer.slug],
    )
      ? t("project.pendingToggleNotice")
      : undefined;

  return (
    <>
      <View
        style={[styles.editor, { paddingHorizontal: layout.compact ? 14 : 24 }]}
        pointerEvents={hidden ? "none" : "auto"}
        aria-hidden={hidden}
        accessibilityElementsHidden={hidden}
      >
        <View style={styles.projectHeader}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("project.backToProjects")}
            disabled={saveProjectTeam.isPending}
            onPress={handleRequestClose}
            style={styles.backButton}
          >
            <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
            <Text style={[styles.semiboldText, { color: theme.colors.foreground }]}>
              {t("common.projects")}
            </Text>
          </Pressable>
          <ProjectIdentity
            projectRef={selectedProject ? selectedProjectRef : null}
            name={projectTitle}
            path={cleanPath}
            theme={theme}
            fallbackIconColor={theme.colors.foreground}
          />
        </View>

        <ScrollView
          key={discardConfirmationNode ? "confirm" : "team"}
          style={styles.scroller}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.listRoot}
        >
          {discardConfirmationNode ?? (
            <>
              {parseError ? (
                <TeamErrorBanner
                  theme={theme}
                  icon="AlertTriangle"
                  title={t("project.parseErrorTitle")}
                  message={`${parseError}\n${t("project.parseErrorHint", { configPath: configPathLabel })}`}
                />
              ) : null}
              {fetchError ? (
                <TeamErrorBanner
                  theme={theme}
                  title={t("project.loadConfigErrorTitle")}
                  message={fetchError}
                  icon="AlertTriangle"
                  actionLabel={t("common.retry")}
                  actionIcon="RefreshCw"
                  onAction={() => void projectTeamQuery.refetch()}
                />
              ) : null}
              {saveError ? <TeamErrorBanner theme={theme} message={saveError} icon="AlertTriangle" /> : null}
              {isDirty && remoteChangedWhileDirty ? (
                <TeamErrorBanner theme={theme} tone="warning" message={t("project.remoteChangedNotice")} />
              ) : null}

              {engineersQuery.isLoading || projectTeamQuery.isLoading ? (
                <TeamLoadingBox theme={theme} label={t("project.loadingProjectTeam")} />
              ) : engineersQuery.error && !engineersQuery.data ? (
                <TeamErrorBanner
                  theme={theme}
                  message={t("project.loadEngineersError", { error: String(engineersQuery.error) })}
                  actionLabel={t("common.retry")}
                  actionIcon="RefreshCw"
                  onAction={() => void engineersQuery.refetch()}
                />
              ) : (
                <>
                  {orphanedSlugs.length > 0 ? (
                    <View style={[styles.orphanBanner, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.statusWarning }]}>
                      <View style={styles.orphanHeader}>
                        <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
                        <Text style={[styles.semiboldText, styles.shrinkOne, { color: theme.colors.foreground }]}>
                          {t("project.orphanTitle", { count: orphanedSlugs.length })}
                        </Text>
                      </View>
                      <Text style={[styles.smallMutedText, { color: theme.colors.foregroundMuted }]}>
                        {t("project.orphanHint")}
                      </Text>
                      <View style={styles.orphanList}>
                        {orphanedSlugs.map((slug) => (
                          <View
                            key={slug}
                            style={[styles.orphanRow, { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border }]}
                          >
                            <Text numberOfLines={1} style={[styles.semiboldText, styles.flexOne, { color: theme.colors.foreground }]}>
                              @{slug}
                            </Text>
                            <TeamButton
                              theme={theme}
                              variant="danger"
                              size="sm"
                              icon="Trash2"
                              label={t("common.remove")}
                              accessibilityLabel={t("project.removeOrphanA11y", { slug })}
                              disabled={editingDisabled}
                              onPress={() => handleRemoveOrphanedSlug(slug)}
                            />
                          </View>
                        ))}
                      </View>
                    </View>
                  ) : null}

                  {engineers.length === 0 ? (
                    <TeamEmptyCard
                      theme={theme}
                      icon="Users"
                      title={t("project.noGlobalEngineersTitle")}
                      hint={t("project.noGlobalEngineersHint")}
                      actionLabel={onCreateEngineer ? t("project.createFirstEngineer") : undefined}
                      actionIcon="UserPlus"
                      actionVariant="primary"
                      onAction={onCreateEngineer}
                    />
                  ) : (
                    <>
                      <SearchToolbar
                        value={searchQuery}
                        onChangeText={setSearchQuery}
                        placeholder={t("project.searchEngineersPlaceholder")}
                        theme={theme}
                      />
                      {visibleEngineers.length === 0 ? (
                        <TeamEmptyCard theme={theme} compact title={t("project.noMatchingEngineers")} />
                      ) : null}
                      {visibleEngineers.map((engineer) => {
                        const assignment = draftConfig.engineers[engineer.slug];
                        const isDefault = Boolean(assignment?.default);
                        return (
                          <ProjectEngineerCard
                            key={engineer.slug}
                            engineer={engineer}
                            assignment={assignment}
                            savedAssignment={savedConfig.engineers[engineer.slug]}
                            expanded={expandedSlugs.has(engineer.slug)}
                            editingDisabled={editingDisabled}
                            theme={theme}
                            t={t}
                            onToggleExpanded={toggleExpanded}
                            onToggleEngineer={handleToggleEngineer}
                            onFlagChange={handleAssignmentFlagChange}
                            onManageKnowledge={setKnowledgeEngineer}
                            starButton={
                              assignment ? (
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityState={{ selected: isDefault, disabled: editingDisabled }}
                                  accessibilityLabel={
                                    isDefault
                                      ? t("project.clearDefaultFor", { name: engineer.name })
                                      : t("project.setDefaultFor", { name: engineer.name })
                                  }
                                  disabled={editingDisabled}
                                  hitSlop={4}
                                  onPress={() => handleToggleDefault(engineer, !isDefault)}
                                  style={[
                                    styles.starToggleButton,
                                    {
                                      backgroundColor: isDefault ? theme.colors.accent : theme.colors.surface2,
                                      borderColor: isDefault ? theme.colors.accent : theme.colors.border,
                                      opacity: editingDisabled ? 0.6 : 1,
                                    },
                                  ]}
                                >
                                  <Icon
                                    name="Star"
                                    size={15}
                                    color={isDefault ? theme.colors.accentForeground : theme.colors.foregroundMuted}
                                  />
                                </Pressable>
                              ) : null
                            }
                          />
                        );
                      })}
                    </>
                  )}
                </>
              )}
            </>
          )}
        </ScrollView>

        {discardConfirmationNode ? null : (
          <View style={[styles.dialogFooterRow, { borderColor: theme.colors.border }]}>
            <View style={styles.dialogFooterLeft}>
              {isDirty ? (
                <TeamButton
                  theme={theme}
                  variant="surface"
                  label={t("common.reset")}
                  disabled={editingDisabled}
                  onPress={handleReset}
                  style={layout.compact ? styles.compactFooterButton : undefined}
                />
              ) : null}
            </View>
            <View style={styles.dialogFooterRight}>
              <Pressable
                accessibilityRole="button"
                disabled={saveProjectTeam.isPending}
                onPress={handleRequestClose}
                style={[
                  styles.cancelFooterButton,
                  layout.compact && styles.compactFooterButton,
                  { backgroundColor: theme.colors.surface2 },
                ]}
              >
                <Text style={[styles.semiboldText, { color: theme.colors.foreground }]}>
                  {t("common.cancel")}
                </Text>
              </Pressable>
              <TeamButton
                theme={theme}
                variant="primary"
                icon="Check"
                label={t("common.saveChanges")}
                disabled={!isDirty || editingDisabled}
                loading={saveProjectTeam.isPending}
                onPress={() => void handleSave()}
                style={layout.compact ? styles.compactFooterButton : undefined}
              />
            </View>
          </View>
        )}
      </View>

      {!suspended && knowledgeEngineer ? (
        <KnowledgeManagerDialog
          open
          onRequestClose={() => setKnowledgeEngineer(null)}
          hostId={host.id}
          target={projectKnowledgeTarget}
          title={t("project.knowledgeDialogTitle", { name: knowledgeEngineer.name })}
          subtitle={`${projectTitle} · @${knowledgeEngineer.slug}`}
          pendingToggleNotice={knowledgePendingToggleNotice}
          theme={theme}
          compact={layout.compact}
          platform={layout.platform}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  listRoot: { gap: 14 },
  flexOne: { flex: 1 },
  shrinkOne: { flexShrink: 1 },
  projectRowsList: { gap: 10 },
  projectRowCard: { flexDirection: "row", alignItems: "center", gap: 12, borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 12 },
  projectRowIcon: { width: 24, height: 24, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  projectRowMain: { flex: 1, minWidth: 0, gap: 2 },
  projectRowName: { fontSize: 14, fontWeight: "600" },
  smallMutedText: { fontSize: 12 },
  semiboldText: { fontSize: 13, fontWeight: "600" },
  compactBadgesSlot: { marginTop: 6 },
  projectBadgesWrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 },
  projectBadgesCompact: { justifyContent: "flex-start" },
  projectBadgesWide: { justifyContent: "flex-end", maxWidth: 320 },
  editor: { flex: 1, width: "100%", maxWidth: 1120, alignSelf: "center" },
  scroller: { flex: 1 },
  projectHeader: { flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 12 },
  backButton: { flexDirection: "row", alignItems: "center", minHeight: 44, paddingRight: 6 },
  dialogFooterRow: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", borderTopWidth: 1, paddingVertical: 10, gap: 8 },
  dialogFooterLeft: { flexGrow: 1, flexDirection: "row", alignItems: "center", gap: 8 },
  dialogFooterRight: { maxWidth: "100%", flexWrap: "wrap", flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 10 },
  compactFooterButton: { paddingHorizontal: 7, minHeight: 44 },
  cancelFooterButton: { borderRadius: 8, paddingHorizontal: 16, paddingVertical: 10, alignItems: "center", justifyContent: "center" },
  assignedCardHeader: { flexDirection: "row", alignItems: "center", paddingHorizontal: 12, gap: 10 },
  disclosure: { flex: 1, minWidth: 0, flexDirection: "row", minHeight: 52, paddingVertical: 8, gap: 8, alignItems: "center" },
  chevronSpacer: { width: 18 },
  cardBody: { paddingTop: 10, paddingHorizontal: 14, paddingBottom: 14, gap: 10 },
  starToggleButton: { width: 34, height: 34, borderRadius: 8, borderWidth: 1, alignItems: "center", justifyContent: "center", flexShrink: 0 },
  knowledgeTogglesCard: { borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  manageKnowledgeRow: { borderTopWidth: 1, paddingHorizontal: 14, paddingVertical: 10 },
  manageKnowledgeGroup: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10 },
  orphanBanner: { borderWidth: 1, borderRadius: 10, padding: 12, gap: 8, marginBottom: 12 },
  orphanHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  orphanList: { gap: 6 },
  orphanRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, borderWidth: 1, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 },
});
