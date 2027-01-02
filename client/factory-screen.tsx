import type { PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProviderIcon,
  ScrollView,
  SettingsCard,
  SettingsSection,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  buildDuplicateWorker,
  isGlobalMemoryEnabled,
  type KnowledgeTarget,
  normalizeTeams,
  slugify,
  type WorkerConfig,
} from "../shared/types";
import { DreamSettingsCard } from "./dream-settings";
import { shouldUseWideFactoryDialog } from "./factory-dialog";
import {
  FactoryButton,
  FactoryEmptyCard,
  FactoryErrorBanner,
  FactoryIconButton,
  FactoryLoadingBox,
  PillBadge,
  SearchToolbar,
  SegmentedTabs,
  TeamTagBadge,
} from "./factory-ui";
import {
  getErrorMessage,
  resolveWorkerModelSummary,
  useAgentProfiles,
  useDeleteWorker,
  useProjectsList,
  useWorkersQuery,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";
import { KnowledgeManagerDialog } from "./knowledge-manager";
import {
  ProjectAssignmentEditor,
  ProjectAssignmentsList,
} from "./project-assignments";
import { WorkerEditorModal } from "./worker-editor";

type FactoryScreenTab = "workers" | "projects" | "knowledge";

const EMPTY_WORKERS: readonly WorkerConfig[] = [];

function resolveTabParam(tab: string | undefined): FactoryScreenTab | null {
  if (tab === "projects" || tab === "workers") return tab;
  if (tab === "knowledge" || tab === "memory" || tab === "dreaming") {
    return "knowledge";
  }
  return null;
}

export function FactoryScreen({ theme, host, layout, params }: PluginScreenProps) {
  const { t } = useFactoryTranslation();
  const toast = useToast();
  const deleteMutation = useDeleteWorker();

  const [activeTab, setActiveTab] = useState<FactoryScreenTab>(
    () => resolveTabParam(params.tab) ?? "workers",
  );
  const [selectedProjectPath, setSelectedProjectPath] = useState<string | null>(() => {
    const trimmed = params.projectPath?.trim() ?? "";
    return params.tab === "projects" && trimmed.length > 0 ? trimmed : null;
  });
  const projectNavigationBlocked = useRef(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTeam, setSelectedTeam] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingWorker, setEditingWorker] = useState<WorkerConfig | null>(null);
  const [duplicateDraft, setDuplicateDraft] = useState<WorkerConfig | null>(null);
  const [menuWorkerSlug, setMenuWorkerSlug] = useState<string | null>(null);
  const [deleteCandidateSlug, setDeleteCandidateSlug] = useState<string | null>(null);
  const [knowledgeWorkerSlug, setKnowledgeWorkerSlug] = useState<string | null>(null);

  useEffect(() => {
    const trimmedProjectPath = params.projectPath?.trim() ?? "";
    const resolvedTab = resolveTabParam(params.tab);
    if (resolvedTab && projectNavigationBlocked.current) {
      toast.error(t("factoryScreen.finishProjectEditFirst"));
      return;
    }
    if (resolvedTab === "projects") {
      setActiveTab("projects");
      setKnowledgeWorkerSlug(null);
      if (trimmedProjectPath) {
        setEditorOpen(false);
        setMenuWorkerSlug(null);
        setDeleteCandidateSlug(null);
        setSelectedProjectPath(trimmedProjectPath);
      }
    } else if (resolvedTab) {
      setActiveTab(resolvedTab);
      setSelectedProjectPath(null);
      if (resolvedTab !== "knowledge") {
        setKnowledgeWorkerSlug(null);
      }
    }
  }, [params.tab, params.projectPath, params.requestId]);

  const workersQuery = useWorkersQuery();
  const workers = workersQuery.data?.workers ?? EMPTY_WORKERS;

  const hasProfileMode = useMemo(
    () => workers.some((w) => w.modelConfigMode === "profile"),
    [workers],
  );
  const profilesQuery = useAgentProfiles(hasProfileMode, host.id);
  const projectsQuery = useProjectsList(
    editorOpen || activeTab === "knowledge",
    host.id,
  );
  const defaultCwd = projectsQuery.data?.[0]?.path;

  const workerBySlug = useMemo(
    () => new Map(workers.map((worker) => [worker.slug, worker])),
    [workers],
  );
  const menuWorker = menuWorkerSlug
    ? (workerBySlug.get(menuWorkerSlug) ?? null)
    : null;
  const deleteCandidate = deleteCandidateSlug
    ? (workerBySlug.get(deleteCandidateSlug) ?? null)
    : null;
  const knowledgeWorker = knowledgeWorkerSlug
    ? (workerBySlug.get(knowledgeWorkerSlug) ?? null)
    : null;
  const globalKnowledgeTarget = useMemo<KnowledgeTarget | null>(
    () =>
      knowledgeWorker
        ? { scope: "global", workerSlug: knowledgeWorker.slug }
        : null,
    [knowledgeWorker],
  );

  const allTeams = useMemo(
    () =>
      normalizeTeams(workers.flatMap((worker) => worker.teams)).sort((a, b) =>
        a.localeCompare(b),
      ),
    [workers],
  );

  useEffect(() => {
    if (selectedTeam === null) return;
    const selectedKey = slugify(selectedTeam);
    if (!allTeams.some((team) => slugify(team) === selectedKey)) {
      setSelectedTeam(null);
    }
  }, [allTeams, selectedTeam]);

  const allSlugs = useMemo(() => workers.map((worker) => worker.slug), [workers]);

  const searchIndex = useMemo(
    () =>
      workers.map((worker) => ({
        worker,
        teamSlugs: new Set(worker.teams.map(slugify)),
        haystack: [
          worker.name,
          worker.slug,
          worker.goal,
          worker.jobDescription,
          worker.successCriteria,
          worker.whenToCall,
          worker.whatNotToDo,
          ...worker.teams,
        ]
          .join(" ")
          .toLowerCase(),
      })),
    [workers],
  );

  const filteredWorkers = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const targetTeamSlug = selectedTeam !== null ? slugify(selectedTeam) : null;
    if (!needle && targetTeamSlug === null) return workers;
    const matches: WorkerConfig[] = [];
    for (const entry of searchIndex) {
      if (targetTeamSlug !== null && !entry.teamSlugs.has(targetTeamSlug)) {
        continue;
      }
      if (needle && !entry.haystack.includes(needle)) continue;
      matches.push(entry.worker);
    }
    return matches;
  }, [workers, searchIndex, searchQuery, selectedTeam]);

  const handleProjectNavigationBlockedChange = useCallback((blocked: boolean) => {
    projectNavigationBlocked.current = blocked;
  }, []);

  const handleCloseProjectEditor = useCallback(() => {
    projectNavigationBlocked.current = false;
    setSelectedProjectPath(null);
  }, []);

  function handleSelectTab(nextTab: FactoryScreenTab) {
    setActiveTab(nextTab);
    if (nextTab !== "knowledge") setKnowledgeWorkerSlug(null);
  }

  function openEditor(
    worker: WorkerConfig | null,
    draft: WorkerConfig | null,
  ) {
    setMenuWorkerSlug(null);
    setEditingWorker(worker);
    setDuplicateDraft(draft);
    setEditorOpen(true);
  }

  const openCreateModal = () => openEditor(null, null);

  async function confirmDeleteWorker() {
    if (!deleteCandidate) return;
    try {
      await deleteMutation.mutateAsync(deleteCandidate.slug);
      toast.show(t("factoryScreen.deletedWorker", { name: deleteCandidate.name }), {
        variant: "success",
      });
      setDeleteCandidateSlug(null);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  }

  const hasWideOverlayOpen =
    shouldUseWideFactoryDialog(layout.compact, layout.platform) &&
    (editorOpen || knowledgeWorker !== null);

  const tabs = [
    { id: "workers", label: t("common.workersCount", { count: workers.length }), icon: "Users" },
    { id: "projects", label: t("common.projects"), icon: "FolderKanban" },
    { id: "knowledge", label: t("factoryScreen.tabMemoryDreaming"), icon: "Sparkles" },
  ] as const;

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
      <View
        style={[styles.scrollWrapper, selectedProjectPath ? styles.hidden : null]}
        pointerEvents={hasWideOverlayOpen ? "none" : "auto"}
        aria-hidden={hasWideOverlayOpen}
        accessibilityElementsHidden={hasWideOverlayOpen}
      >
        <ScrollView
          style={styles.scrollView}
          contentContainerStyle={[
            styles.scrollContent,
            layout.compact ? styles.scrollContentCompact : styles.scrollContentWide,
          ]}
        >
          <View
            style={[
              styles.topBar,
              layout.compact ? styles.topBarCompact : styles.topBarWide,
            ]}
          >
            <SegmentedTabs
              tabs={tabs}
              activeId={activeTab}
              onSelect={handleSelectTab}
              theme={theme}
              compact={layout.compact}
            />

            {activeTab === "workers" ? (
              <View style={styles.topActions}>
                <FactoryIconButton
                  icon="RefreshCw"
                  onPress={() => void workersQuery.refetch()}
                  theme={theme}
                  accessibilityLabel={t("factoryScreen.refreshWorkers")}
                  size={15}
                />
                <FactoryButton
                  theme={theme}
                  variant="primary"
                  icon="UserPlus"
                  label={t("common.newWorker")}
                  onPress={openCreateModal}
                  style={layout.compact ? styles.flexOne : undefined}
                />
              </View>
            ) : null}
          </View>

          {activeTab === "workers" ? (
            <View style={styles.workersSection}>
              {workers.length > 0 ? (
                <View style={styles.filtersBlock}>
                  <SearchToolbar
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder={t("factoryScreen.searchPlaceholder")}
                    theme={theme}
                  />

                  {allTeams.length > 0 ? (
                    <View style={styles.teamFiltersWrap}>
                      {[null, ...allTeams].map((team) => {
                        const active = selectedTeam === team;
                        const fg = active
                          ? theme.colors.accentForeground
                          : theme.colors.foreground;
                        return (
                          <Pressable
                            key={team ?? "__all__"}
                            accessibilityRole="button"
                            onPress={() =>
                              setSelectedTeam(team === null || active ? null : team)
                            }
                            style={[
                              styles.filterPill,
                              {
                                backgroundColor: active
                                  ? theme.colors.accent
                                  : theme.colors.surface1,
                                borderColor: active
                                  ? theme.colors.accent
                                  : theme.colors.border,
                              },
                            ]}
                          >
                            {team !== null ? (
                              <Icon
                                name="Tag"
                                size={11}
                                color={active ? fg : theme.colors.foregroundMuted}
                              />
                            ) : null}
                            <Text
                              style={[
                                team === null
                                  ? styles.filterPillTextBold
                                  : styles.filterPillText,
                                { color: fg },
                              ]}
                            >
                              {team ?? t("common.all")}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {workersQuery.isLoading ? (
                <FactoryLoadingBox theme={theme} label={t("factoryScreen.loadingWorkers")} />
              ) : workersQuery.error ? (
                <FactoryErrorBanner
                  theme={theme}
                  title={t("factoryScreen.loadError")}
                  message={getErrorMessage(workersQuery.error)}
                />
              ) : workers.length === 0 ? (
                <FactoryEmptyCard
                  theme={theme}
                  icon="Factory"
                  iconCircle
                  title={t("factoryScreen.emptyTitle")}
                  hint={t("factoryScreen.emptyHint")}
                  actionLabel={t("factoryScreen.emptyCta")}
                  actionIcon="UserPlus"
                  actionVariant="primary"
                  onAction={openCreateModal}
                />
              ) : filteredWorkers.length === 0 ? (
                <FactoryEmptyCard
                  theme={theme}
                  title={t("factoryScreen.noMatches")}
                  actionLabel={t("factoryScreen.clearFilters")}
                  onAction={() => {
                    setSearchQuery("");
                    setSelectedTeam(null);
                  }}
                />
              ) : (
                <View style={styles.cardsGrid}>
                  {filteredWorkers.map((worker) => {
                    const modelSummary = resolveWorkerModelSummary(
                      worker,
                      profilesQuery.data,
                      t,
                    );
                    return (
                      <View
                        key={worker.slug}
                        style={
                          layout.compact ? styles.cardSlotCompact : styles.cardSlotWide
                        }
                      >
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => openEditor(worker, null)}
                          style={[
                            styles.workerCard,
                            {
                              backgroundColor: theme.colors.surface1,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <View style={styles.cardHeader}>
                            <View style={styles.cardTitleCol}>
                              <Text
                                numberOfLines={1}
                                style={[styles.cardName, { color: theme.colors.foreground }]}
                              >
                                {worker.name}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={[styles.cardSlug, { color: theme.colors.accent }]}
                              >
                                @{worker.slug}
                              </Text>
                            </View>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t("factoryScreen.moreActionsFor", {
                                name: worker.name,
                              })}
                              onPress={(event) => {
                                event.stopPropagation?.();
                                setMenuWorkerSlug(worker.slug);
                              }}
                              style={styles.cardMoreButton}
                            >
                              <Icon
                                name="MoreVertical"
                                size={14}
                                color={theme.colors.foregroundMuted}
                              />
                            </Pressable>
                          </View>

                          {worker.teams.length > 0 ? (
                            <View style={styles.cardTeamsWrap}>
                              {worker.teams.map((team) => (
                                <TeamTagBadge key={team} theme={theme} label={team} />
                              ))}
                            </View>
                          ) : null}

                          {worker.goal ? (
                            <Text
                              numberOfLines={3}
                              style={[styles.cardGoal, { color: theme.colors.foregroundMuted }]}
                            >
                              {worker.goal}
                            </Text>
                          ) : null}

                          <View
                            style={[styles.cardFooter, { borderTopColor: theme.colors.border }]}
                          >
                            {modelSummary.provider ? (
                              <ProviderIcon
                                provider={modelSummary.provider}
                                size={14}
                                color={theme.colors.foreground}
                              />
                            ) : (
                              <Icon
                                name="Settings"
                                size={13}
                                color={theme.colors.foregroundMuted}
                              />
                            )}
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.cardModelText,
                                { color: theme.colors.foregroundMuted },
                              ]}
                            >
                              {modelSummary.label}
                            </Text>
                          </View>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              )}
            </View>
          ) : activeTab === "projects" ? (
            <ProjectAssignmentsList
              theme={theme}
              host={host}
              layout={layout}
              onSelectProject={setSelectedProjectPath}
            />
          ) : (
            <View style={styles.knowledgeTabSection}>
              <SettingsSection title={t("factoryScreen.workerGlobalMemory")}>
                {workersQuery.isLoading ? (
                  <FactoryLoadingBox theme={theme} label={t("factoryScreen.loadingWorkers")} />
                ) : workersQuery.error ? (
                  <FactoryErrorBanner
                    theme={theme}
                    title={t("factoryScreen.loadError")}
                    message={getErrorMessage(workersQuery.error)}
                  />
                ) : workers.length === 0 ? (
                  <FactoryEmptyCard
                    theme={theme}
                    title={t("factoryScreen.noWorkersForMemory")}
                    actionLabel={t("factoryScreen.emptyCta")}
                    actionIcon="UserPlus"
                    actionVariant="primary"
                    onAction={openCreateModal}
                  />
                ) : (
                  <SettingsCard>
                    {workers.map((worker, index) => (
                      <Pressable
                        key={worker.slug}
                        accessibilityRole="button"
                        accessibilityLabel={t("factoryScreen.manageGlobalMemoryFor", {
                          name: worker.name,
                        })}
                        onPress={() => setKnowledgeWorkerSlug(worker.slug)}
                        style={({ pressed }) => [
                          styles.memoryWorkerRow,
                          index > 0
                            ? [styles.rowBorderTop, { borderTopColor: theme.colors.border }]
                            : null,
                          pressed ? { backgroundColor: theme.colors.surface2 } : null,
                        ]}
                      >
                        <View style={styles.memoryWorkerInfo}>
                          <View style={styles.memoryWorkerTitleLine}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.memoryWorkerName,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {worker.name}
                            </Text>
                            {!isGlobalMemoryEnabled(worker) ? (
                              <PillBadge
                                theme={theme}
                                label={t("factoryScreen.globalMemoryOff")}
                                borderColor={theme.colors.border}
                              />
                            ) : null}
                          </View>
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.memoryWorkerSlug,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            @{worker.slug}
                          </Text>
                        </View>

                        <View style={styles.memoryWorkerAction}>
                          <Icon name="BookOpen" size={14} color={theme.colors.foregroundMuted} />
                          <Text
                            style={[
                              styles.memoryWorkerActionText,
                              { color: theme.colors.foreground },
                            ]}
                          >
                            {t("common.manageKnowledge")}
                          </Text>
                          <Icon
                            name="ChevronRight"
                            size={15}
                            color={theme.colors.foregroundMuted}
                          />
                        </View>
                      </Pressable>
                    ))}
                  </SettingsCard>
                )}
              </SettingsSection>

              <DreamSettingsCard
                hostId={host.id}
                theme={theme}
                compact={layout.compact}
                defaultCwd={defaultCwd}
                active={activeTab === "knowledge"}
              />
            </View>
          )}
        </ScrollView>
      </View>

      <Modal
        title={menuWorker ? menuWorker.name : t("factoryScreen.workerActions")}
        icon={<Icon name="Factory" size={18} color={theme.colors.foreground} />}
        open={menuWorker !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setMenuWorkerSlug(null);
        }}
      >
        <Modal.Content
          contentContainerStyle={[
            styles.actionModalContent,
            layout.compact ? styles.modalContentCompact : styles.modalContentWide,
          ]}
        >
          {menuWorker ? (
            <View style={styles.actionModalList}>
              <Text
                style={[styles.actionModalHandle, { color: theme.colors.foregroundMuted }]}
              >
                @{menuWorker.slug}
              </Text>
              {(
                [
                  {
                    key: "edit",
                    icon: "Pencil",
                    label: t("factoryScreen.editWorker"),
                    variant: "surface",
                    onPress: () => openEditor(menuWorker, null),
                  },
                  {
                    key: "duplicate",
                    icon: "Copy",
                    label: t("common.duplicate"),
                    variant: "surface",
                    onPress: () =>
                      openEditor(null, buildDuplicateWorker(menuWorker, allSlugs)),
                  },
                  {
                    key: "delete",
                    icon: "Trash2",
                    label: t("common.delete"),
                    variant: "danger",
                    onPress: () => {
                      const targetSlug = menuWorker.slug;
                      setMenuWorkerSlug(null);
                      setDeleteCandidateSlug(targetSlug);
                    },
                  },
                ] as const
              ).map((action) => (
                <FactoryButton
                  key={action.key}
                  theme={theme}
                  variant={action.variant}
                  icon={action.icon}
                  label={action.label}
                  fullWidth
                  style={styles.actionModalButton}
                  onPress={action.onPress}
                />
              ))}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      <Modal
        title={
          deleteCandidate
            ? t("factoryScreen.deleteWorkerTitle", { name: deleteCandidate.name })
            : t("factoryScreen.deleteWorkerFallback")
        }
        icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />}
        open={deleteCandidate !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleteMutation.isPending) setDeleteCandidateSlug(null);
        }}
      >
        <Modal.Content
          contentContainerStyle={[
            styles.deleteModalContent,
            layout.compact ? styles.modalContentCompact : styles.modalContentWide,
          ]}
        >
          <Text style={[styles.deleteModalBody, { color: theme.colors.foreground }]}>
            {t("factoryScreen.deleteConfirm", {
              name: deleteCandidate?.name ?? "",
              slug: deleteCandidate?.slug ?? "",
            })}
          </Text>
          <View style={styles.deleteModalActions}>
            <FactoryButton
              theme={theme}
              variant="secondary"
              label={t("common.cancel")}
              disabled={deleteMutation.isPending}
              onPress={() => setDeleteCandidateSlug(null)}
            />
            <FactoryButton
              theme={theme}
              variant="danger"
              icon="Trash2"
              label={t("common.delete")}
              loading={deleteMutation.isPending}
              onPress={() => void confirmDeleteWorker()}
            />
          </View>
        </Modal.Content>
      </Modal>

      {selectedProjectPath ? (
        <ProjectAssignmentEditor
          key={selectedProjectPath}
          projectPath={selectedProjectPath}
          suspended={editorOpen}
          onNavigationBlockedChange={handleProjectNavigationBlockedChange}
          onClose={handleCloseProjectEditor}
          onCreateWorker={openCreateModal}
          theme={theme}
          host={host}
          layout={layout}
        />
      ) : null}

      <WorkerEditorModal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        worker={editingWorker}
        initialDraft={duplicateDraft}
        existingTeams={allTeams}
        existingSlugs={allSlugs}
        hostId={host.id}
        theme={theme}
        compact={layout.compact}
        platform={layout.platform}
        defaultCwd={defaultCwd}
      />

      {knowledgeWorker && globalKnowledgeTarget ? (
        <KnowledgeManagerDialog
          open
          onRequestClose={() => setKnowledgeWorkerSlug(null)}
          hostId={host.id}
          target={globalKnowledgeTarget}
          title={t("workerEditor.knowledgeDialogTitle", { name: knowledgeWorker.name })}
          subtitle={t("workerEditor.knowledgeDialogSubtitle", {
            slug: knowledgeWorker.slug,
          })}
          theme={theme}
          compact={layout.compact}
          platform={layout.platform}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  hidden: { display: "none" },
  scrollWrapper: { flex: 1 },
  scrollView: { flex: 1 },
  scrollContent: { gap: 18, maxWidth: 1120, width: "100%", alignSelf: "center" },
  scrollContentCompact: { padding: 14 },
  scrollContentWide: { padding: 24 },
  flexOne: { flex: 1 },
  topBar: { justifyContent: "space-between", gap: 12 },
  topBarCompact: { flexDirection: "column", alignItems: "stretch" },
  topBarWide: { flexDirection: "row", alignItems: "center" },
  topActions: { flexDirection: "row", alignItems: "center", gap: 8 },
  workersSection: { gap: 16 },
  knowledgeTabSection: { gap: 20 },
  memoryWorkerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  rowBorderTop: { borderTopWidth: 1 },
  memoryWorkerInfo: { flex: 1, minWidth: 0, gap: 2 },
  memoryWorkerTitleLine: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  memoryWorkerName: { fontSize: 14, fontWeight: "600" },
  memoryWorkerSlug: { fontSize: 12 },
  memoryWorkerAction: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  memoryWorkerActionText: { fontSize: 12, fontWeight: "500" },
  filtersBlock: { gap: 10 },
  teamFiltersWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  filterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  filterPillTextBold: { fontSize: 12, fontWeight: "600" },
  filterPillText: { fontSize: 12, fontWeight: "500" },
  cardsGrid: { flexDirection: "row", flexWrap: "wrap", gap: 12 },
  cardSlotCompact: { width: "100%" },
  cardSlotWide: { flexGrow: 1, flexShrink: 1, flexBasis: 360, minWidth: 280 },
  workerCard: { borderWidth: 1, borderRadius: 12, padding: 14, gap: 10 },
  cardHeader: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 },
  cardTitleCol: { flex: 1, gap: 2 },
  cardName: { fontSize: 15, fontWeight: "600" },
  cardSlug: { fontSize: 12, fontWeight: "500" },
  cardMoreButton: { alignItems: "center", justifyContent: "center", borderRadius: 6, padding: 6 },
  cardTeamsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  cardGoal: { fontSize: 13, lineHeight: 18 },
  cardFooter: { flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 4, borderTopWidth: 1 },
  cardModelText: { flex: 1, fontSize: 12 },
  modalContentCompact: { padding: 16 },
  modalContentWide: { padding: 24 },
  actionModalContent: { gap: 12 },
  actionModalList: { gap: 10 },
  actionModalHandle: { fontSize: 12 },
  actionModalButton: { justifyContent: "flex-start", paddingVertical: 11 },
  deleteModalContent: { gap: 16 },
  deleteModalBody: { fontSize: 14, lineHeight: 20 },
  deleteModalActions: { flexDirection: "row", justifyContent: "flex-end", gap: 10 },
});
