import type { PluginHostProps } from "@getpaseo/plugin/client";
import { useProjects } from "@getpaseo/plugin/client";
import {
  Icon,
  ProjectIcon,
  SettingsCard,
  SettingsSection,
  SettingsSwitch,
  TextInput,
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
  useEngineersList,
  useProjectsList,
  useProjectSummaries,
  useProjectTeam,
  useSaveProjectTeam,
} from "./host-data";
import { KnowledgeManagerDialog } from "./knowledge-manager";
import { DiscardConfirmation, TeamDialog } from "./team-dialog";
import { CollapsibleSectionHeader } from "./team-ui";

const EMPTY_PROJECT_CONFIG: ProjectTeamConfig = { version: 1, engineers: {} };

function cloneAssignment(
  assignment: ProjectEngineerAssignment,
): ProjectEngineerAssignment {
  const cloned: ProjectEngineerAssignment = {
    instructions: assignment.instructions ?? "",
  };
  if (assignment.default === true) {
    cloned.default = true;
  }
  if (assignment.projectMemoryEnabled !== undefined) {
    cloned.projectMemoryEnabled = assignment.projectMemoryEnabled;
  }
  if (assignment.muteGlobalMemory !== undefined) {
    cloned.muteGlobalMemory = assignment.muteGlobalMemory;
  }
  if (assignment.projectSkillsEnabled !== undefined) {
    cloned.projectSkillsEnabled = assignment.projectSkillsEnabled;
  }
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
    if ((left?.instructions ?? "") !== (right?.instructions ?? "")) {
      return false;
    }
    if (Boolean(left?.default) !== Boolean(right?.default)) {
      return false;
    }
    if (!assignmentKnowledgeFlagsEqual(left, right)) {
      return false;
    }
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

function deriveProjectLabelFromPath(projectPath: string): string {
  const trimmed = projectPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "Project Team";
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export interface ProjectAssignmentsListProps extends PluginHostProps {
  onSelectProject(projectPath: string): void;
}

export function ProjectAssignmentsList({
  theme,
  host,
  layout,
  onSelectProject,
}: ProjectAssignmentsListProps) {
  const projectsQuery = useProjectsList(true, host.id);
  const projectRefs = useProjects();
  const summariesQuery = useProjectSummaries(true);
  const engineersQuery = useEngineersList();

  const [searchQuery, setSearchQuery] = useState("");

  const projects = projectsQuery.data ?? [];
  const engineers = engineersQuery.data?.engineers ?? [];

  const engineerNameBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (const engineer of engineers) {
      map.set(engineer.slug, engineer.name);
    }
    return map;
  }, [engineers]);

  const summaryLookups = useMemo(() => {
    const byPath = new Map<string, ProjectTeamSummary>();
    const byId = new Map<string, ProjectTeamSummary>();
    for (const summary of summariesQuery.data?.summaries ?? []) {
      if (summary.projectPath) {
        byPath.set(summary.projectPath, summary);
      }
      byId.set(summary.projectId, summary);
    }
    return { byPath, byId };
  }, [summariesQuery.data?.summaries]);

  const projectRefById = useMemo(() => {
    const map = new Map<string, (typeof projectRefs)[number]>();
    for (const ref of projectRefs) {
      if (ref.hostId === host.id) {
        map.set(ref.id, ref);
      } else if (!map.has(ref.id)) {
        map.set(ref.id, ref);
      }
    }
    return map;
  }, [host.id, projectRefs]);

  const filteredProjects = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return projects;
    return projects.filter(
      (project) =>
        project.name.toLowerCase().includes(needle) ||
        project.path.toLowerCase().includes(needle),
    );
  }, [projects, searchQuery]);

  const isRefreshing = projectsQuery.isFetching || summariesQuery.isFetching;

  function handleRefresh() {
    void projectsQuery.refetch();
    void summariesQuery.refetch();
  }

  return (
    <View style={styles.listRoot}>
      <View style={styles.searchToolbar}>
        <TextInput
          value={searchQuery}
          onChangeText={setSearchQuery}
          placeholder="Search projects by name or path..."
          placeholderTextColor={theme.colors.foregroundMuted}
          style={[
            styles.searchInput,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              color: theme.colors.foreground,
            },
          ]}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh projects"
          disabled={isRefreshing}
          onPress={handleRefresh}
          style={[
            styles.refreshButton,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              opacity: isRefreshing ? 0.6 : 1,
            },
          ]}
        >
          {isRefreshing ? (
            <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
          ) : (
            <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
          )}
        </Pressable>
      </View>

      {summariesQuery.error ? (
        <View
          style={[
            styles.subtleWarningBanner,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="AlertCircle" size={14} color={theme.colors.foregroundMuted} />
          <Text
            style={[styles.subtleWarningText, { color: theme.colors.foregroundMuted }]}
          >
            Could not load project summary counts. You can still select any project to
            configure its team.
          </Text>
        </View>
      ) : null}

      {projectsQuery.isLoading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={[styles.loadingText, { color: theme.colors.foregroundMuted }]}>
            Loading projects...
          </Text>
        </View>
      ) : projectsQuery.error ? (
        <View
          style={[
            styles.errorCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Text style={[styles.errorTitle, { color: theme.colors.statusDanger }]}>
            Could not load projects
          </Text>
          <Text style={[styles.errorBody, { color: theme.colors.foregroundMuted }]}>
            {projectsQuery.error instanceof Error
              ? projectsQuery.error.message
              : String(projectsQuery.error)}
          </Text>
        </View>
      ) : projects.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="FolderKanban" size={24} color={theme.colors.foregroundMuted} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            No Paseo projects found
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            Add a project in Paseo first to assign Engineers to it.
          </Text>
        </View>
      ) : filteredProjects.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            No matching projects
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setSearchQuery("")}
            style={[
              styles.clearSearchButton,
              { backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Text style={[styles.clearSearchText, { color: theme.colors.foreground }]}>
              Clear search
            </Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.projectRowsList}>
          {filteredProjects.map((project) => {
            const projectRef = projectRefById.get(project.id) ?? null;
            const summary =
              summaryLookups.byId.get(project.id) ??
              (project.path ? summaryLookups.byPath.get(project.path) : undefined) ??
              null;

            const defaultLabel = summary?.defaultSlug
              ? (engineerNameBySlug.get(summary.defaultSlug) ?? `@${summary.defaultSlug}`)
              : null;

            const badgesNode = summary ? (
              <View
                style={[
                  styles.projectBadgesWrap,
                  layout.compact ? styles.projectBadgesCompact : styles.projectBadgesWide,
                ]}
              >
                {summary.status === "ok" ? (
                  <View
                    style={[
                      styles.statusBadge,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon
                      name="Users"
                      size={11}
                      color={
                        (summary.assignedCount ?? 0) > 0
                          ? theme.colors.accent
                          : theme.colors.foregroundMuted
                      }
                    />
                    <Text
                      style={[
                        styles.statusBadgeText,
                        {
                          color:
                            (summary.assignedCount ?? 0) > 0
                              ? theme.colors.foreground
                              : theme.colors.foregroundMuted,
                        },
                      ]}
                    >
                      {summary.assignedCount ?? 0}{" "}
                      {(summary.assignedCount ?? 0) === 1 ? "Engineer" : "Engineers"}
                    </Text>
                  </View>
                ) : summary.status === "invalid" ? (
                  <View
                    style={[
                      styles.statusBadge,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.statusDanger,
                      },
                    ]}
                  >
                    <Icon
                      name="AlertTriangle"
                      size={11}
                      color={theme.colors.statusDanger}
                    />
                    <Text
                      style={[
                        styles.statusBadgeText,
                        { color: theme.colors.statusDanger },
                      ]}
                    >
                      Invalid config
                    </Text>
                  </View>
                ) : (
                  <View
                    style={[
                      styles.statusBadge,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon
                      name="AlertCircle"
                      size={11}
                      color={theme.colors.foregroundMuted}
                    />
                    <Text
                      style={[
                        styles.statusBadgeText,
                        { color: theme.colors.foregroundMuted },
                      ]}
                    >
                      Unavailable
                    </Text>
                  </View>
                )}

                {defaultLabel ? (
                  <View
                    style={[
                      styles.statusBadge,
                      {
                        backgroundColor: theme.colors.surface2,
                        borderColor: theme.colors.accent,
                      },
                    ]}
                  >
                    <Icon name="Star" size={11} color={theme.colors.accent} />
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.statusBadgeText,
                        styles.defaultBadgeText,
                        { color: theme.colors.foreground },
                      ]}
                    >
                      {defaultLabel}
                    </Text>
                  </View>
                ) : null}
              </View>
            ) : summariesQuery.isLoading ? (
              <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
            ) : null;

            return (
              <Pressable
                key={project.id}
                accessibilityRole="button"
                accessibilityLabel={`Configure team for ${project.name}`}
                onPress={() => onSelectProject(project.path)}
                style={({ pressed }) => [
                  styles.projectRowCard,
                  {
                    backgroundColor: pressed
                      ? theme.colors.surface2
                      : theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View style={styles.projectRowIcon}>
                  {projectRef ? (
                    <ProjectIcon
                      project={projectRef}
                      displayName={project.name}
                      size={20}
                    />
                  ) : (
                    <Icon
                      name="FolderKanban"
                      size={18}
                      color={theme.colors.foregroundMuted}
                    />
                  )}
                </View>

                <View style={styles.projectRowMain}>
                  <Text
                    numberOfLines={1}
                    style={[styles.projectRowName, { color: theme.colors.foreground }]}
                  >
                    {project.name}
                  </Text>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="middle"
                    style={[
                      styles.projectRowPath,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {project.path}
                  </Text>
                  {layout.compact && badgesNode ? (
                    <View style={styles.compactBadgesSlot}>{badgesNode}</View>
                  ) : null}
                </View>

                {!layout.compact && badgesNode ? badgesNode : null}

                <Icon
                  name="ChevronRight"
                  size={16}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
            );
          })}
        </View>
      )}
    </View>
  );
}

export interface ProjectAssignmentDialogProps extends PluginHostProps {
  projectPath: string | null;
  open: boolean;
  suspended?: boolean;
  onClose(): void;
  onCreateEngineer?: () => void;
  onEditEngineer?: (engineer: EngineerConfig) => void;
}

export function ProjectAssignmentDialog({
  theme,
  host,
  layout,
  projectPath,
  open,
  suspended = false,
  onClose,
  onCreateEngineer,
}: ProjectAssignmentDialogProps) {
  const toast = useToast();
  const cleanPath = projectPath?.trim() ?? "";
  const isActive = open && cleanPath.length > 0;

  const projectsQuery = useProjectsList(isActive, host.id);
  const projectRefs = useProjects();
  const engineersQuery = useEngineersList(isActive);
  const projectTeamQuery = useProjectTeam(cleanPath, isActive);
  const saveProjectTeam = useSaveProjectTeam();

  const [draftConfig, setDraftConfig] = useState<ProjectTeamConfig>(() =>
    projectTeamQuery.data?.config
      ? cloneProjectConfig(projectTeamQuery.data.config)
      : cloneProjectConfig(EMPTY_PROJECT_CONFIG),
  );
  const [syncedConfig, setSyncedConfig] = useState<ProjectTeamConfig>(() =>
    projectTeamQuery.data?.config
      ? cloneProjectConfig(projectTeamQuery.data.config)
      : cloneProjectConfig(EMPTY_PROJECT_CONFIG),
  );
  const [remoteChangedWhileDirty, setRemoteChangedWhileDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [knowledgeEngineer, setKnowledgeEngineer] = useState<EngineerConfig | null>(
    null,
  );
  const [expandedKnowledgeSlugs, setExpandedKnowledgeSlugs] = useState<Set<string>>(
    () => new Set(),
  );

  const draftConfigRef = useRef<ProjectTeamConfig>(draftConfig);
  draftConfigRef.current = draftConfig;
  const wasOpenRef = useRef<boolean>(open);
  const syncedPathRef = useRef<string>(cleanPath);
  const syncedConfigRef = useRef<ProjectTeamConfig>(syncedConfig);
  syncedConfigRef.current = syncedConfig;

  // Reset local draft cleanly if projectPath changes or dialog opens/closes without a remount.
  useEffect(() => {
    const reopened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open) {
      setConfirmingDiscard(false);
      setKnowledgeEngineer(null);
    }
    if (syncedPathRef.current !== cleanPath || reopened) {
      syncedPathRef.current = cleanPath;
      const fresh = projectTeamQuery.data?.config
        ? cloneProjectConfig(projectTeamQuery.data.config)
        : cloneProjectConfig(EMPTY_PROJECT_CONFIG);
      const syncedFresh = cloneProjectConfig(fresh);
      syncedConfigRef.current = syncedFresh;
      setSyncedConfig(syncedFresh);
      draftConfigRef.current = fresh;
      setDraftConfig(fresh);
      setRemoteChangedWhileDirty(false);
      setSaveError(null);
      setConfirmingDiscard(false);
      setKnowledgeEngineer(null);
      setExpandedKnowledgeSlugs(new Set());
    }
  }, [open, cleanPath, projectTeamQuery.data?.config]);

  // Dirty-aware sync: apply server refetches only when the user has no unsaved local edits.
  useEffect(() => {
    const incoming = projectTeamQuery.data?.config;
    if (!incoming || !cleanPath) return;

    const pathMatches = syncedPathRef.current === cleanPath;
    const hasUnsavedEdits =
      pathMatches && !configsEqual(draftConfigRef.current, syncedConfigRef.current);

    if (!hasUnsavedEdits) {
      if (
        pathMatches &&
        configsEqual(syncedConfigRef.current, incoming) &&
        configsEqual(draftConfigRef.current, incoming)
      ) {
        setRemoteChangedWhileDirty(false);
        return;
      }
      const cloned = cloneProjectConfig(incoming);
      const syncedCloned = cloneProjectConfig(cloned);
      syncedPathRef.current = cleanPath;
      syncedConfigRef.current = syncedCloned;
      setSyncedConfig(syncedCloned);
      draftConfigRef.current = cloned;
      setDraftConfig(cloned);
      setRemoteChangedWhileDirty(false);
    } else {
      setRemoteChangedWhileDirty(!configsEqual(incoming, syncedConfigRef.current));
    }
  }, [cleanPath, projectTeamQuery.data?.config]);

  const projects = projectsQuery.data ?? [];
  const selectedProject = useMemo(
    () => projects.find((entry) => entry.path === cleanPath) ?? null,
    [projects, cleanPath],
  );

  const selectedProjectRef = useMemo(() => {
    if (!selectedProject) return null;
    return (
      projectRefs.find(
        (ref) => ref.id === selectedProject.id && ref.hostId === host.id,
      ) ??
      projectRefs.find((ref) => ref.id === selectedProject.id) ??
      null
    );
  }, [host.id, projectRefs, selectedProject]);

  const savedConfig: ProjectTeamConfig =
    projectTeamQuery.data?.config ?? EMPTY_PROJECT_CONFIG;
  const parseError = projectTeamQuery.data?.parseError ?? null;
  const hasParseError = Boolean(parseError);
  const fetchError = projectTeamQuery.error
    ? projectTeamQuery.error instanceof Error
      ? projectTeamQuery.error.message
      : String(projectTeamQuery.error)
    : null;
  const hasBlockingFetchError = Boolean(fetchError) && !projectTeamQuery.data;
  const editingDisabled =
    saveProjectTeam.isPending ||
    hasParseError ||
    hasBlockingFetchError ||
    projectTeamQuery.isLoading;

  const isDirty =
    cleanPath.length > 0 &&
    !hasBlockingFetchError &&
    !projectTeamQuery.isLoading &&
    (hasParseError
      ? !configsEqual(draftConfig, syncedConfig)
      : !configsEqual(draftConfig, savedConfig));

  useEffect(() => {
    if (!isDirty && confirmingDiscard) {
      setConfirmingDiscard(false);
    }
  }, [isDirty, confirmingDiscard]);

  const engineers = engineersQuery.data?.engineers ?? [];
  const knownEngineerSlugs = useMemo(
    () => new Set(engineers.map((entry) => entry.slug)),
    [engineers],
  );
  const orphanedSlugs = useMemo(
    () =>
      Object.keys(draftConfig.engineers)
        .filter((slug) => !knownEngineerSlugs.has(slug))
        .sort(),
    [draftConfig.engineers, knownEngineerSlugs],
  );
  const { assignedEngineers, unassignedEngineers } = useMemo(() => {
    const assigned: EngineerConfig[] = [];
    const unassigned: EngineerConfig[] = [];
    for (const engineer of engineers) {
      if (draftConfig.engineers[engineer.slug]) {
        assigned.push(engineer);
      } else {
        unassigned.push(engineer);
      }
    }
    return { assignedEngineers: assigned, unassignedEngineers: unassigned };
  }, [engineers, draftConfig.engineers]);

  function handleRemoveOrphanedSlug(slug: string) {
    if (editingDisabled) return;
    setSaveError(null);
    setConfirmingDiscard(false);
    setDraftConfig((prev) => {
      if (!prev.engineers[slug]) return prev;
      const nextEngineers = { ...prev.engineers };
      delete nextEngineers[slug];
      return {
        version: 1,
        engineers: nextEngineers,
      };
    });
  }

  function handleToggleEngineer(engineer: EngineerConfig, assigned: boolean) {
    if (editingDisabled) return;
    setSaveError(null);
    setConfirmingDiscard(false);
    if (!assigned) {
      setExpandedKnowledgeSlugs((prev) => {
        if (!prev.has(engineer.slug)) return prev;
        const next = new Set(prev);
        next.delete(engineer.slug);
        return next;
      });
    }
    setDraftConfig((prev) => {
      const nextEngineers = { ...prev.engineers };
      if (assigned) {
        nextEngineers[engineer.slug] = nextEngineers[engineer.slug] ?? {
          instructions: "",
        };
      } else {
        delete nextEngineers[engineer.slug];
      }
      return {
        version: 1,
        engineers: nextEngineers,
      };
    });
  }

  function toggleKnowledgeExpanded(slug: string) {
    setExpandedKnowledgeSlugs((prev) => {
      const next = new Set(prev);
      if (next.has(slug)) {
        next.delete(slug);
      } else {
        next.add(slug);
      }
      return next;
    });
  }

  function handleToggleDefault(engineer: EngineerConfig, makeDefault: boolean) {
    if (editingDisabled) return;
    setSaveError(null);
    setConfirmingDiscard(false);
    setDraftConfig((prev) => {
      if (!prev.engineers[engineer.slug]) return prev;
      const nextEngineers: ProjectTeamConfig["engineers"] = {};
      for (const [slug, assignment] of Object.entries(prev.engineers)) {
        const cloned = cloneAssignment(assignment);
        if (makeDefault && slug === engineer.slug) {
          cloned.default = true;
        } else {
          delete cloned.default;
        }
        nextEngineers[slug] = cloned;
      }
      return {
        version: 1,
        engineers: nextEngineers,
      };
    });
  }

  function handleInstructionsChange(slug: string, instructions: string) {
    if (editingDisabled) return;
    setSaveError(null);
    setConfirmingDiscard(false);
    setDraftConfig((prev) => {
      const existing = prev.engineers[slug];
      if (!existing) return prev;
      const cloned = cloneAssignment(existing);
      cloned.instructions = instructions;
      return {
        version: 1,
        engineers: {
          ...prev.engineers,
          [slug]: cloned,
        },
      };
    });
  }

  function handleAssignmentFlagChange(
    slug: string,
    field: "projectMemoryEnabled" | "muteGlobalMemory" | "projectSkillsEnabled",
    nextVal: boolean,
  ) {
    if (editingDisabled) return;
    setSaveError(null);
    setConfirmingDiscard(false);
    setDraftConfig((prev) => {
      const existing = prev.engineers[slug];
      if (!existing) return prev;
      const cloned = cloneAssignment(existing);
      const savedAssignment = savedConfig.engineers[slug];
      const defaultValue = field === "muteGlobalMemory" ? false : true;
      if (nextVal === defaultValue && savedAssignment?.[field] === undefined) {
        delete cloned[field];
      } else {
        cloned[field] = nextVal;
      }
      return {
        version: 1,
        engineers: {
          ...prev.engineers,
          [slug]: cloned,
        },
      };
    });
  }

  function handleReset() {
    const cloned = cloneProjectConfig(savedConfig);
    const syncedCloned = cloneProjectConfig(cloned);
    syncedConfigRef.current = syncedCloned;
    setSyncedConfig(syncedCloned);
    draftConfigRef.current = cloned;
    setDraftConfig(cloned);
    setRemoteChangedWhileDirty(false);
    setSaveError(null);
    setConfirmingDiscard(false);
  }

  async function handleSave() {
    if (!cleanPath || hasParseError || saveProjectTeam.isPending) return;
    try {
      setSaveError(null);
      const saved = await saveProjectTeam.mutateAsync({
        projectPath: cleanPath,
        config: draftConfig,
      });
      const confirmed = cloneProjectConfig(saved.config);
      const syncedConfirmed = cloneProjectConfig(confirmed);
      syncedPathRef.current = cleanPath;
      syncedConfigRef.current = syncedConfirmed;
      setSyncedConfig(syncedConfirmed);
      draftConfigRef.current = confirmed;
      setDraftConfig(confirmed);
      setRemoteChangedWhileDirty(false);
      setConfirmingDiscard(false);
      toast.show("Saved project team configuration", { variant: "success" });
      onClose();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSaveError(message);
      setConfirmingDiscard(false);
      toast.error(message);
    }
  }

  function handleRequestClose() {
    if (
      !open ||
      suspended ||
      knowledgeEngineer !== null ||
      saveProjectTeam.isPending
    ) {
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
    onClose();
  }

  const dialogTitle = selectedProject?.name ?? deriveProjectLabelFromPath(cleanPath);
  const configPathLabel =
    projectTeamQuery.data?.configPath ??
    (cleanPath ? `${cleanPath}/.paseo/engineers.json` : ".paseo/engineers.json");

  const dialogIcon =
    selectedProject && selectedProjectRef ? (
      <ProjectIcon
        project={selectedProjectRef}
        displayName={selectedProject.name}
        size={20}
      />
    ) : (
      <Icon name="FolderKanban" size={18} color={theme.colors.foreground} />
    );

  const footerNode = (
    <View
      style={[
        styles.dialogFooterRow,
        layout.compact ? styles.dialogFooterCompact : styles.dialogFooterWide,
      ]}
    >
      <View style={styles.dialogFooterLeft}>
        {isDirty ? (
          <Pressable
            accessibilityRole="button"
            disabled={editingDisabled}
            onPress={handleReset}
            style={[
              styles.resetButton,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                opacity: editingDisabled ? 0.6 : 1,
              },
            ]}
          >
            <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
              Reset
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View style={styles.dialogFooterRight}>
        <Pressable
          accessibilityRole="button"
          disabled={saveProjectTeam.isPending}
          onPress={handleRequestClose}
          style={[
            styles.cancelFooterButton,
            { backgroundColor: theme.colors.surface2 },
          ]}
        >
          <Text style={[styles.buttonText, { color: theme.colors.foreground }]}>
            Cancel
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          disabled={!isDirty || editingDisabled}
          onPress={() => void handleSave()}
          style={[
            styles.saveFooterButton,
            {
              backgroundColor: theme.colors.accent,
              opacity: !isDirty || editingDisabled ? 0.55 : 1,
            },
          ]}
        >
          {saveProjectTeam.isPending ? (
            <ActivityIndicator size="small" color={theme.colors.accentForeground} />
          ) : (
            <Icon name="Check" size={15} color={theme.colors.accentForeground} />
          )}
          <Text
            style={[styles.buttonText, { color: theme.colors.accentForeground }]}
          >
            Save changes
          </Text>
        </Pressable>
      </View>
    </View>
  );

  const saveBlockedByState =
    hasParseError || hasBlockingFetchError || projectTeamQuery.isLoading;

  const discardConfirmationNode =
    confirmingDiscard && isDirty ? (
      <DiscardConfirmation
        message={
          hasParseError
            ? "You have unsaved changes, and the project configuration file currently has a parse error. Keep editing or discard your changes?"
            : saveBlockedByState
              ? "You have unsaved changes, and saving is currently unavailable. Keep editing or discard your changes?"
              : "You have unsaved changes. Keep editing, discard, or save before closing?"
        }
        theme={theme}
        compact={layout.compact}
        busy={saveProjectTeam.isPending}
        saveLabel="Save & close"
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
        ? {
            scope: "project",
            projectPath: cleanPath,
            engineerSlug: knowledgeEngineer.slug,
          }
        : null,
    [cleanPath, knowledgeEngineer],
  );

  return (
    <>
      <TeamDialog
        title={dialogTitle}
        subtitle={cleanPath || undefined}
        icon={dialogIcon}
        open={open}
        suspended={suspended || knowledgeEngineer !== null}
        onRequestClose={handleRequestClose}
        theme={theme}
        compact={layout.compact}
        platform={layout.platform}
        footer={footerNode}
        confirmation={discardConfirmationNode}
      >

      {parseError ? (
        <View
          style={[
            styles.parseErrorBanner,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <View style={styles.parseErrorHeader}>
            <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
            <Text style={[styles.parseErrorTitle, { color: theme.colors.statusDanger }]}>
              Could not parse project team configuration
            </Text>
          </View>
          <Text style={[styles.parseErrorBody, { color: theme.colors.foreground }]}>
            {parseError}
          </Text>
          <Text style={[styles.parseErrorHint, { color: theme.colors.foregroundMuted }]}>
            Fix {configPathLabel} manually before making changes here. Editing is disabled
            to avoid overwriting the file.
          </Text>
        </View>
      ) : null}

      {fetchError ? (
        <View
          style={[
            styles.parseErrorBanner,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <View style={styles.parseErrorHeader}>
            <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
            <Text style={[styles.parseErrorTitle, { color: theme.colors.statusDanger }]}>
              Could not load project team configuration
            </Text>
          </View>
          <Text style={[styles.parseErrorBody, { color: theme.colors.foreground }]}>
            {fetchError}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void projectTeamQuery.refetch()}
            style={[
              styles.retryButton,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foreground} />
            <Text style={[styles.retryButtonText, { color: theme.colors.foreground }]}>
              Retry
            </Text>
          </Pressable>
        </View>
      ) : null}

      {saveError ? (
        <View
          style={[
            styles.saveErrorBanner,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusDanger,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={15} color={theme.colors.statusDanger} />
          <Text style={[styles.saveErrorText, { color: theme.colors.statusDanger }]}>
            {saveError}
          </Text>
        </View>
      ) : null}

      {isDirty && remoteChangedWhileDirty ? (
        <View
          style={[
            styles.remoteChangedBanner,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={15} color={theme.colors.statusWarning} />
          <Text style={[styles.remoteChangedText, { color: theme.colors.foreground }]}>
            The saved file changed on disk while you were editing. Save changes to apply
            your draft or Reset to reload.
          </Text>
        </View>
      ) : null}

      {engineersQuery.isLoading || projectTeamQuery.isLoading ? (
        <View style={styles.loadingBox}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={[styles.loadingText, { color: theme.colors.foregroundMuted }]}>
            Loading project team...
          </Text>
        </View>
      ) : engineers.length === 0 ? (
        <View
          style={[
            styles.emptyCard,
            {
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Icon name="Users" size={26} color={theme.colors.foregroundMuted} />
          <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
            No global Engineers defined yet
          </Text>
          <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
            Create Engineers first, then assign them to this project with custom
            instructions.
          </Text>
          {onCreateEngineer ? (
            <Pressable
              accessibilityRole="button"
              onPress={onCreateEngineer}
              style={[
                styles.createFirstButton,
                { backgroundColor: theme.colors.accent },
              ]}
            >
              <Icon name="UserPlus" size={15} color={theme.colors.accentForeground} />
              <Text
                style={[styles.buttonText, { color: theme.colors.accentForeground }]}
              >
                Create first Engineer
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : (
        <>
          {!engineersQuery.isLoading && orphanedSlugs.length > 0 ? (
            <View
              style={[
                styles.orphanBanner,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.statusWarning,
                },
              ]}
            >
              <View style={styles.parseErrorHeader}>
                <Icon
                  name="AlertTriangle"
                  size={15}
                  color={theme.colors.statusWarning}
                />
                <Text
                  style={[styles.parseErrorTitle, { color: theme.colors.foreground }]}
                >
                  Unknown Engineer {orphanedSlugs.length === 1 ? "entry" : "entries"} in
                  config
                </Text>
              </View>
              <Text
                style={[styles.parseErrorHint, { color: theme.colors.foregroundMuted }]}
              >
                These handles are listed in .paseo/engineers.json but no longer exist as
                global Engineers on this host.
              </Text>
              <View style={styles.orphanList}>
                {orphanedSlugs.map((slug) => (
                  <View
                    key={slug}
                    style={[
                      styles.orphanRow,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.orphanSlug, { color: theme.colors.foreground }]}
                    >
                      @{slug}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Remove unknown engineer @${slug}`}
                      disabled={editingDisabled}
                      onPress={() => handleRemoveOrphanedSlug(slug)}
                      style={[
                        styles.orphanRemoveBtn,
                        {
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.border,
                          opacity: editingDisabled ? 0.6 : 1,
                        },
                      ]}
                    >
                      <Icon
                        name="Trash2"
                        size={12}
                        color={theme.colors.statusDanger}
                      />
                      <Text
                        style={[
                          styles.orphanRemoveText,
                          { color: theme.colors.statusDanger },
                        ]}
                      >
                        Remove
                      </Text>
                    </Pressable>
                  </View>
                ))}
              </View>
            </View>
          ) : null}

          <SettingsSection title={`Assigned (${assignedEngineers.length})`}>
            {assignedEngineers.length === 0 ? (
              <Text
                style={[
                  styles.emptyAssignedText,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                No Engineers assigned yet.
              </Text>
            ) : (
              <View style={styles.engineersList}>
                {assignedEngineers.map((engineer) => {
                  const assignment = draftConfig.engineers[engineer.slug];
                  if (!assignment) return null;
                  const savedAssignment = savedConfig.engineers[engineer.slug];
                  const isDefault = Boolean(assignment.default);
                  const hasUnsavedKnowledgeToggles =
                    Boolean(savedAssignment) &&
                    !assignmentKnowledgeFlagsEqual(assignment, savedAssignment);
                  const projectMemoryOn = isProjectMemoryEnabled(assignment);
                  const globalMemoryOn = isGlobalMemoryIncluded(assignment);
                  const projectSkillsOn = isProjectSkillsEnabled(assignment);
                  const activeKnowledgeCount =
                    (projectMemoryOn ? 1 : 0) +
                    (projectSkillsOn ? 1 : 0) +
                    (globalMemoryOn ? 1 : 0);
                  const knowledgeSummaryLabel =
                    activeKnowledgeCount === 3
                      ? "All active"
                      : activeKnowledgeCount === 0
                        ? "Off"
                        : `${activeKnowledgeCount}/3 active`;
                  const knowledgeSummaryTone: "active" | "partial" | "off" =
                    activeKnowledgeCount === 3
                      ? "active"
                      : activeKnowledgeCount === 0
                        ? "off"
                        : "partial";
                  const isKnowledgeExpanded = expandedKnowledgeSlugs.has(
                    engineer.slug,
                  );

                  return (
                    <SettingsCard key={engineer.slug}>
                      <View style={styles.assignedCardHeader}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{
                            selected: isDefault,
                            disabled: editingDisabled,
                          }}
                          accessibilityLabel={
                            isDefault
                              ? `Clear ${engineer.name} as default for new workspaces`
                              : `Set ${engineer.name} as default for new workspaces`
                          }
                          disabled={editingDisabled}
                          hitSlop={4}
                          onPress={() => handleToggleDefault(engineer, !isDefault)}
                          style={[
                            styles.starToggleButton,
                            {
                              backgroundColor: isDefault
                                ? theme.colors.accent
                                : theme.colors.surface2,
                              borderColor: isDefault
                                ? theme.colors.accent
                                : theme.colors.border,
                              opacity: editingDisabled ? 0.6 : 1,
                            },
                          ]}
                        >
                          <Icon
                            name="Star"
                            size={15}
                            color={
                              isDefault
                                ? theme.colors.accentForeground
                                : theme.colors.foregroundMuted
                            }
                          />
                        </Pressable>
                        <View style={styles.assignedSwitchWrap}>
                          <SettingsSwitch
                            label={engineer.name}
                            hint={`@${engineer.slug}`}
                            value={true}
                            disabled={editingDisabled}
                            onValueChange={(nextAssigned) =>
                              handleToggleEngineer(engineer, nextAssigned)
                            }
                          />
                        </View>
                      </View>

                      <View style={styles.cardBody}>
                        <View style={styles.instructionsBlock}>
                          <Text
                            style={[
                              styles.instructionsLabel,
                              { color: theme.colors.foreground },
                            ]}
                          >
                            Instructions
                          </Text>
                          <TextInput
                            value={assignment.instructions}
                            onChangeText={(text) =>
                              handleInstructionsChange(engineer.slug, text)
                            }
                            placeholder="Project-specific rules or conventions..."
                            placeholderTextColor={theme.colors.foregroundMuted}
                            multiline
                            numberOfLines={2}
                            editable={!editingDisabled}
                            style={[
                              styles.instructionsInput,
                              {
                                backgroundColor: theme.colors.surface0,
                                borderColor: theme.colors.border,
                                color: theme.colors.foreground,
                              },
                            ]}
                          />
                        </View>

                        <View
                          style={[
                            styles.knowledgeTogglesCard,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <CollapsibleSectionHeader
                            theme={theme}
                            title="Memory & Skills"
                            summaryLabel={knowledgeSummaryLabel}
                            summaryTone={knowledgeSummaryTone}
                            expanded={isKnowledgeExpanded}
                            accessibilityLabel={`Memory & Skills for ${engineer.name}, ${knowledgeSummaryLabel}`}
                            onToggle={() => toggleKnowledgeExpanded(engineer.slug)}
                          />

                          {isKnowledgeExpanded ? (
                            <View
                              style={[
                                styles.knowledgeDisclosureBody,
                                { borderTopColor: theme.colors.border },
                              ]}
                            >
                              <SettingsSwitch
                                label="Project Memory & Decisions"
                                hint="Keep memory.md and decisions.md for this project."
                                value={projectMemoryOn}
                                disabled={editingDisabled}
                                onValueChange={(nextVal) =>
                                  handleAssignmentFlagChange(
                                    engineer.slug,
                                    "projectMemoryEnabled",
                                    nextVal,
                                  )
                                }
                              />

                              <SettingsSwitch
                                label="Project Skills"
                                hint="Use project skills for this Engineer."
                                value={projectSkillsOn}
                                disabled={editingDisabled}
                                onValueChange={(nextVal) =>
                                  handleAssignmentFlagChange(
                                    engineer.slug,
                                    "projectSkillsEnabled",
                                    nextVal,
                                  )
                                }
                              />

                              <SettingsSwitch
                                label="Global Memory & Decisions"
                                hint="Include this Engineer's global memory and decisions."
                                value={globalMemoryOn}
                                disabled={editingDisabled}
                                onValueChange={(nextVal) =>
                                  handleAssignmentFlagChange(
                                    engineer.slug,
                                    "muteGlobalMemory",
                                    !nextVal,
                                  )
                                }
                              />

                              <View
                                style={[
                                  styles.manageKnowledgeRow,
                                  { borderTopColor: theme.colors.border },
                                ]}
                              >
                                {savedAssignment ? (
                                  <View style={styles.manageKnowledgeGroup}>
                                    <Pressable
                                      accessibilityRole="button"
                                      disabled={editingDisabled}
                                      onPress={() => setKnowledgeEngineer(engineer)}
                                      style={[
                                        styles.manageKnowledgeBtn,
                                        {
                                          backgroundColor: theme.colors.surface2,
                                          borderColor: theme.colors.border,
                                          opacity: editingDisabled ? 0.6 : 1,
                                        },
                                      ]}
                                    >
                                      <Icon
                                        name="BookOpen"
                                        size={13}
                                        color={theme.colors.foreground}
                                      />
                                      <Text
                                        style={[
                                          styles.manageKnowledgeBtnText,
                                          { color: theme.colors.foreground },
                                        ]}
                                      >
                                        Manage Knowledge
                                      </Text>
                                    </Pressable>
                                    {hasUnsavedKnowledgeToggles ? (
                                      <Text
                                        style={[
                                          styles.saveFirstHint,
                                          { color: theme.colors.foregroundMuted },
                                        ]}
                                      >
                                        Unsaved toggle changes apply after saving.
                                      </Text>
                                    ) : null}
                                  </View>
                                ) : (
                                  <Text
                                    style={[
                                      styles.saveFirstHint,
                                      { color: theme.colors.foregroundMuted },
                                    ]}
                                  >
                                    Save first to manage files.
                                  </Text>
                                )}
                              </View>
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </SettingsCard>
                  );
                })}
              </View>
            )}
          </SettingsSection>

          {unassignedEngineers.length > 0 ? (
            <SettingsSection title={`Available (${unassignedEngineers.length})`}>
              <SettingsCard>
                {unassignedEngineers.map((engineer) => (
                  <SettingsSwitch
                    key={engineer.slug}
                    label={engineer.name}
                    hint={`@${engineer.slug}`}
                    value={false}
                    disabled={editingDisabled}
                    onValueChange={(nextAssigned) =>
                      handleToggleEngineer(engineer, nextAssigned)
                    }
                  />
                ))}
              </SettingsCard>
            </SettingsSection>
          ) : null}
        </>
      )}
      </TeamDialog>

      {open && !suspended && knowledgeEngineer ? (
        <KnowledgeManagerDialog
          open
          onRequestClose={() => setKnowledgeEngineer(null)}
          hostId={host.id}
          target={projectKnowledgeTarget}
          title={`${knowledgeEngineer.name} · Project Knowledge`}
          subtitle={`${dialogTitle} · @${knowledgeEngineer.slug}`}
          pendingToggleNotice={(() => {
            const draftEntry = draftConfig.engineers[knowledgeEngineer.slug];
            const savedEntry = savedConfig.engineers[knowledgeEngineer.slug];
            if (!draftEntry || !savedEntry) return undefined;
            return !assignmentKnowledgeFlagsEqual(draftEntry, savedEntry)
              ? "Unsaved Memory & Skills toggle changes apply after saving project settings."
              : undefined;
          })()}
          theme={theme}
          compact={layout.compact}
          platform={layout.platform}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  listRoot: {
    gap: 14,
  },
  searchToolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  refreshButton: {
    borderWidth: 1,
    borderRadius: 8,
    width: 38,
    height: 38,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  subtleWarningBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  subtleWarningText: {
    flex: 1,
    fontSize: 12,
  },
  errorCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 20,
    gap: 8,
  },
  errorTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  errorBody: {
    fontSize: 13,
  },
  projectRowsList: {
    gap: 10,
  },
  projectRowCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  projectRowIcon: {
    width: 24,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  projectRowMain: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  projectRowName: {
    fontSize: 14,
    fontWeight: "600",
  },
  projectRowPath: {
    fontSize: 12,
  },
  compactBadgesSlot: {
    marginTop: 6,
  },
  projectBadgesWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  projectBadgesCompact: {
    justifyContent: "flex-start",
  },
  projectBadgesWide: {
    justifyContent: "flex-end",
    maxWidth: 320,
  },
  statusBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  statusBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  defaultBadgeText: {
    maxWidth: 140,
  },
  clearSearchButton: {
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  clearSearchText: {
    fontSize: 13,
  },
  parseErrorBanner: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 6,
  },
  parseErrorHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  parseErrorTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  parseErrorBody: {
    fontSize: 12,
  },
  parseErrorHint: {
    fontSize: 12,
  },
  retryButton: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    marginTop: 4,
  },
  retryButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  saveErrorBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    padding: 12,
  },
  saveErrorText: {
    flex: 1,
    fontSize: 13,
  },
  remoteChangedBanner: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
  },
  remoteChangedText: {
    flex: 1,
    fontSize: 12,
  },
  dialogFooterRow: {
    justifyContent: "space-between",
    gap: 10,
  },
  dialogFooterCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  dialogFooterWide: {
    flexDirection: "row",
    alignItems: "center",
  },
  dialogFooterLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  dialogFooterRight: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 10,
  },
  resetButton: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  cancelFooterButton: {
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  saveFooterButton: {
    borderRadius: 8,
    paddingHorizontal: 18,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  buttonText: {
    fontSize: 13,
    fontWeight: "600",
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 24,
    alignItems: "center",
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 13,
    textAlign: "center",
  },
  createFirstButton: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    marginTop: 4,
  },
  loadingBox: {
    padding: 24,
    alignItems: "center",
    gap: 8,
  },
  loadingText: {
    fontSize: 13,
  },
  engineersList: {
    gap: 12,
  },
  emptyAssignedText: {
    fontSize: 13,
    paddingVertical: 4,
  },
  assignedCardHeader: {
    flexDirection: "row",
    alignItems: "center",
    paddingLeft: 14,
  },
  assignedSwitchWrap: {
    flex: 1,
    minWidth: 0,
  },
  cardBody: {
    paddingHorizontal: 14,
    paddingBottom: 14,
    gap: 10,
  },
  starToggleButton: {
    width: 34,
    height: 34,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  instructionsBlock: {
    gap: 6,
  },
  knowledgeTogglesCard: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  knowledgeDisclosureBody: {
    borderTopWidth: 1,
  },
  manageKnowledgeRow: {
    borderTopWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  manageKnowledgeGroup: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 10,
  },
  orphanBanner: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 8,
    marginBottom: 12,
  },
  orphanList: {
    gap: 6,
  },
  orphanRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  orphanSlug: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  orphanRemoveBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  orphanRemoveText: {
    fontSize: 12,
    fontWeight: "600",
  },
  manageKnowledgeBtn: {
    alignSelf: "flex-start",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 11,
    paddingVertical: 7,
  },
  manageKnowledgeBtnText: {
    fontSize: 12,
    fontWeight: "600",
  },
  saveFirstHint: {
    fontSize: 12,
  },
  instructionsLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  instructionsInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    minHeight: 64,
    textAlignVertical: "top",
  },
});
