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
  buildDuplicateEngineer,
  type EngineerConfig,
  isGlobalMemoryEnabled,
  type KnowledgeTarget,
  normalizeGuilds,
  slugify,
} from "../shared/types";
import { DreamSettingsCard } from "./dream-settings";
import { EngineerEditorModal } from "./engineer-editor";
import {
  getErrorMessage,
  resolveEngineerModelSummary,
  useAgentProfiles,
  useDeleteEngineer,
  useEngineersList,
  useProjectsList,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import { KnowledgeManagerDialog } from "./knowledge-manager";
import {
  ProjectAssignmentEditor,
  ProjectAssignmentsList,
} from "./project-assignments";
import { shouldUseWideTeamDialog } from "./team-dialog";
import {
  GuildTagBadge,
  PillBadge,
  SearchToolbar,
  SegmentedTabs,
  TeamButton,
  TeamEmptyCard,
  TeamErrorBanner,
  TeamIconButton,
  TeamLoadingBox,
} from "./team-ui";

type TeamScreenTab = "engineers" | "projects" | "knowledge";

const EMPTY_ENGINEERS: readonly EngineerConfig[] = [];

function resolveTabParam(tab: string | undefined): TeamScreenTab | null {
  if (tab === "projects" || tab === "engineers") return tab;
  if (tab === "knowledge" || tab === "memory" || tab === "dreaming") {
    return "knowledge";
  }
  return null;
}

export function TeamScreen({ theme, host, layout, params }: PluginScreenProps) {
  const { t } = useTeamTranslation();
  const toast = useToast();
  const deleteMutation = useDeleteEngineer();

  const [activeTab, setActiveTab] = useState<TeamScreenTab>(
    () => resolveTabParam(params.tab) ?? "engineers",
  );
  const [selectedProjectPath, setSelectedProjectPath] = useState<string | null>(() => {
    const trimmed = params.projectPath?.trim() ?? "";
    return params.tab === "projects" && trimmed.length > 0 ? trimmed : null;
  });
  const projectNavigationBlocked = useRef(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedGuild, setSelectedGuild] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingEngineer, setEditingEngineer] = useState<EngineerConfig | null>(null);
  const [duplicateDraft, setDuplicateDraft] = useState<EngineerConfig | null>(null);
  const [menuEngineerSlug, setMenuEngineerSlug] = useState<string | null>(null);
  const [deleteCandidateSlug, setDeleteCandidateSlug] = useState<string | null>(null);
  const [knowledgeEngineerSlug, setKnowledgeEngineerSlug] = useState<string | null>(null);

  useEffect(() => {
    const trimmedProjectPath = params.projectPath?.trim() ?? "";
    const resolvedTab = resolveTabParam(params.tab);
    if (resolvedTab && projectNavigationBlocked.current) {
      toast.error(t("teamScreen.finishProjectEditFirst"));
      return;
    }
    if (resolvedTab === "projects") {
      setActiveTab("projects");
      setKnowledgeEngineerSlug(null);
      if (trimmedProjectPath) {
        setEditorOpen(false);
        setMenuEngineerSlug(null);
        setDeleteCandidateSlug(null);
        setSelectedProjectPath(trimmedProjectPath);
      }
    } else if (resolvedTab) {
      setActiveTab(resolvedTab);
      setSelectedProjectPath(null);
      if (resolvedTab !== "knowledge") {
        setKnowledgeEngineerSlug(null);
      }
    }
  }, [params.tab, params.projectPath, params.requestId]);

  const engineersQuery = useEngineersList();
  const engineers = engineersQuery.data?.engineers ?? EMPTY_ENGINEERS;

  const hasProfileMode = useMemo(
    () => engineers.some((e) => e.modelConfigMode === "profile"),
    [engineers],
  );
  const profilesQuery = useAgentProfiles(hasProfileMode, host.id);
  const projectsQuery = useProjectsList(
    editorOpen || activeTab === "knowledge",
    host.id,
  );
  const defaultCwd = projectsQuery.data?.[0]?.path;

  const engineerBySlug = useMemo(
    () => new Map(engineers.map((eng) => [eng.slug, eng])),
    [engineers],
  );
  const menuEngineer = menuEngineerSlug
    ? (engineerBySlug.get(menuEngineerSlug) ?? null)
    : null;
  const deleteCandidate = deleteCandidateSlug
    ? (engineerBySlug.get(deleteCandidateSlug) ?? null)
    : null;
  const knowledgeEngineer = knowledgeEngineerSlug
    ? (engineerBySlug.get(knowledgeEngineerSlug) ?? null)
    : null;
  const globalKnowledgeTarget = useMemo<KnowledgeTarget | null>(
    () =>
      knowledgeEngineer
        ? { scope: "global", engineerSlug: knowledgeEngineer.slug }
        : null,
    [knowledgeEngineer],
  );

  const allGuilds = useMemo(
    () =>
      normalizeGuilds(engineers.flatMap((eng) => eng.guilds)).sort((a, b) =>
        a.localeCompare(b),
      ),
    [engineers],
  );

  useEffect(() => {
    if (selectedGuild === null) return;
    const selectedKey = slugify(selectedGuild);
    if (!allGuilds.some((guild) => slugify(guild) === selectedKey)) {
      setSelectedGuild(null);
    }
  }, [allGuilds, selectedGuild]);

  const allSlugs = useMemo(() => engineers.map((eng) => eng.slug), [engineers]);

  const searchIndex = useMemo(
    () =>
      engineers.map((eng) => ({
        engineer: eng,
        guildSlugs: new Set(eng.guilds.map(slugify)),
        haystack: [
          eng.name,
          eng.slug,
          eng.goal,
          eng.jobDescription,
          eng.successCriteria,
          eng.whenToCall,
          eng.whatNotToDo,
          ...eng.guilds,
        ]
          .join(" ")
          .toLowerCase(),
      })),
    [engineers],
  );

  const filteredEngineers = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const targetGuildSlug = selectedGuild !== null ? slugify(selectedGuild) : null;
    if (!needle && targetGuildSlug === null) return engineers;
    const matches: EngineerConfig[] = [];
    for (const entry of searchIndex) {
      if (targetGuildSlug !== null && !entry.guildSlugs.has(targetGuildSlug)) {
        continue;
      }
      if (needle && !entry.haystack.includes(needle)) continue;
      matches.push(entry.engineer);
    }
    return matches;
  }, [engineers, searchIndex, searchQuery, selectedGuild]);

  const handleProjectNavigationBlockedChange = useCallback((blocked: boolean) => {
    projectNavigationBlocked.current = blocked;
  }, []);

  const handleCloseProjectEditor = useCallback(() => {
    projectNavigationBlocked.current = false;
    setSelectedProjectPath(null);
  }, []);

  function handleSelectTab(nextTab: TeamScreenTab) {
    setActiveTab(nextTab);
    if (nextTab !== "knowledge") setKnowledgeEngineerSlug(null);
  }

  function openEditor(
    engineer: EngineerConfig | null,
    draft: EngineerConfig | null,
  ) {
    setMenuEngineerSlug(null);
    setEditingEngineer(engineer);
    setDuplicateDraft(draft);
    setEditorOpen(true);
  }

  const openCreateModal = () => openEditor(null, null);

  async function confirmDeleteEngineer() {
    if (!deleteCandidate) return;
    try {
      await deleteMutation.mutateAsync(deleteCandidate.slug);
      toast.show(t("teamScreen.deletedEngineer", { name: deleteCandidate.name }), {
        variant: "success",
      });
      setDeleteCandidateSlug(null);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  }

  const hasWideOverlayOpen =
    shouldUseWideTeamDialog(layout.compact, layout.platform) &&
    (editorOpen || knowledgeEngineer !== null);

  const tabs = [
    { id: "engineers", label: t("common.engineersCount", { count: engineers.length }), icon: "Users" },
    { id: "projects", label: t("common.projects"), icon: "FolderKanban" },
    { id: "knowledge", label: t("teamScreen.tabMemoryDreaming"), icon: "Sparkles" },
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

            {activeTab === "engineers" ? (
              <View style={styles.topActions}>
                <TeamIconButton
                  icon="RefreshCw"
                  onPress={() => void engineersQuery.refetch()}
                  theme={theme}
                  accessibilityLabel={t("teamScreen.refreshEngineers")}
                  size={15}
                />
                <TeamButton
                  theme={theme}
                  variant="primary"
                  icon="UserPlus"
                  label={t("common.newEngineer")}
                  onPress={openCreateModal}
                  style={layout.compact ? styles.flexOne : undefined}
                />
              </View>
            ) : null}
          </View>

          {activeTab === "engineers" ? (
            <View style={styles.engineersSection}>
              {engineers.length > 0 ? (
                <View style={styles.filtersBlock}>
                  <SearchToolbar
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder={t("teamScreen.searchPlaceholder")}
                    theme={theme}
                  />

                  {allGuilds.length > 0 ? (
                    <View style={styles.guildFiltersWrap}>
                      {[null, ...allGuilds].map((guild) => {
                        const active = selectedGuild === guild;
                        const fg = active
                          ? theme.colors.accentForeground
                          : theme.colors.foreground;
                        return (
                          <Pressable
                            key={guild ?? "__all__"}
                            accessibilityRole="button"
                            onPress={() =>
                              setSelectedGuild(guild === null || active ? null : guild)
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
                            {guild !== null ? (
                              <Icon
                                name="Tag"
                                size={11}
                                color={active ? fg : theme.colors.foregroundMuted}
                              />
                            ) : null}
                            <Text
                              style={[
                                guild === null
                                  ? styles.filterPillTextBold
                                  : styles.filterPillText,
                                { color: fg },
                              ]}
                            >
                              {guild ?? t("common.all")}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              ) : null}

              {engineersQuery.isLoading ? (
                <TeamLoadingBox theme={theme} label={t("teamScreen.loadingEngineers")} />
              ) : engineersQuery.error ? (
                <TeamErrorBanner
                  theme={theme}
                  title={t("teamScreen.loadError")}
                  message={getErrorMessage(engineersQuery.error)}
                />
              ) : engineers.length === 0 ? (
                <TeamEmptyCard
                  theme={theme}
                  icon="Users"
                  iconCircle
                  title={t("teamScreen.emptyTitle")}
                  hint={t("teamScreen.emptyHint")}
                  actionLabel={t("teamScreen.emptyCta")}
                  actionIcon="UserPlus"
                  actionVariant="primary"
                  onAction={openCreateModal}
                />
              ) : filteredEngineers.length === 0 ? (
                <TeamEmptyCard
                  theme={theme}
                  title={t("teamScreen.noMatches")}
                  actionLabel={t("teamScreen.clearFilters")}
                  onAction={() => {
                    setSearchQuery("");
                    setSelectedGuild(null);
                  }}
                />
              ) : (
                <View style={styles.cardsGrid}>
                  {filteredEngineers.map((engineer) => {
                    const modelSummary = resolveEngineerModelSummary(
                      engineer,
                      profilesQuery.data,
                      t,
                    );
                    return (
                      <View
                        key={engineer.slug}
                        style={
                          layout.compact ? styles.cardSlotCompact : styles.cardSlotWide
                        }
                      >
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => openEditor(engineer, null)}
                          style={[
                            styles.engineerCard,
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
                                {engineer.name}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={[styles.cardSlug, { color: theme.colors.accent }]}
                              >
                                @{engineer.slug}
                              </Text>
                            </View>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t("teamScreen.moreActionsFor", {
                                name: engineer.name,
                              })}
                              onPress={(event) => {
                                event.stopPropagation?.();
                                setMenuEngineerSlug(engineer.slug);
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

                          {engineer.guilds.length > 0 ? (
                            <View style={styles.cardGuildsWrap}>
                              {engineer.guilds.map((guild) => (
                                <GuildTagBadge key={guild} theme={theme} label={guild} />
                              ))}
                            </View>
                          ) : null}

                          {engineer.goal ? (
                            <Text
                              numberOfLines={3}
                              style={[styles.cardGoal, { color: theme.colors.foregroundMuted }]}
                            >
                              {engineer.goal}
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
              <SettingsSection title={t("teamScreen.engineerGlobalMemory")}>
                {engineersQuery.isLoading ? (
                  <TeamLoadingBox theme={theme} label={t("teamScreen.loadingEngineers")} />
                ) : engineersQuery.error ? (
                  <TeamErrorBanner
                    theme={theme}
                    title={t("teamScreen.loadError")}
                    message={getErrorMessage(engineersQuery.error)}
                  />
                ) : engineers.length === 0 ? (
                  <TeamEmptyCard
                    theme={theme}
                    title={t("teamScreen.noEngineersForMemory")}
                    actionLabel={t("teamScreen.emptyCta")}
                    actionIcon="UserPlus"
                    actionVariant="primary"
                    onAction={openCreateModal}
                  />
                ) : (
                  <SettingsCard>
                    {engineers.map((engineer, index) => (
                      <Pressable
                        key={engineer.slug}
                        accessibilityRole="button"
                        accessibilityLabel={t("teamScreen.manageGlobalMemoryFor", {
                          name: engineer.name,
                        })}
                        onPress={() => setKnowledgeEngineerSlug(engineer.slug)}
                        style={({ pressed }) => [
                          styles.memoryEngineerRow,
                          index > 0
                            ? [styles.rowBorderTop, { borderTopColor: theme.colors.border }]
                            : null,
                          pressed ? { backgroundColor: theme.colors.surface2 } : null,
                        ]}
                      >
                        <View style={styles.memoryEngineerInfo}>
                          <View style={styles.memoryEngineerTitleLine}>
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.memoryEngineerName,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {engineer.name}
                            </Text>
                            {!isGlobalMemoryEnabled(engineer) ? (
                              <PillBadge
                                theme={theme}
                                label={t("teamScreen.globalMemoryOff")}
                                borderColor={theme.colors.border}
                              />
                            ) : null}
                          </View>
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.memoryEngineerSlug,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            @{engineer.slug}
                          </Text>
                        </View>

                        <View style={styles.memoryEngineerAction}>
                          <Icon name="BookOpen" size={14} color={theme.colors.foregroundMuted} />
                          <Text
                            style={[
                              styles.memoryEngineerActionText,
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
        title={menuEngineer ? menuEngineer.name : t("teamScreen.engineerActions")}
        icon={<Icon name="Users" size={18} color={theme.colors.foreground} />}
        open={menuEngineer !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setMenuEngineerSlug(null);
        }}
      >
        <Modal.Content
          contentContainerStyle={[
            styles.actionModalContent,
            layout.compact ? styles.modalContentCompact : styles.modalContentWide,
          ]}
        >
          {menuEngineer ? (
            <View style={styles.actionModalList}>
              <Text
                style={[styles.actionModalHandle, { color: theme.colors.foregroundMuted }]}
              >
                @{menuEngineer.slug}
              </Text>
              {(
                [
                  {
                    key: "edit",
                    icon: "Pencil",
                    label: t("teamScreen.editEngineer"),
                    variant: "surface",
                    onPress: () => openEditor(menuEngineer, null),
                  },
                  {
                    key: "duplicate",
                    icon: "Copy",
                    label: t("common.duplicate"),
                    variant: "surface",
                    onPress: () =>
                      openEditor(null, buildDuplicateEngineer(menuEngineer, allSlugs)),
                  },
                  {
                    key: "delete",
                    icon: "Trash2",
                    label: t("common.delete"),
                    variant: "danger",
                    onPress: () => {
                      const targetSlug = menuEngineer.slug;
                      setMenuEngineerSlug(null);
                      setDeleteCandidateSlug(targetSlug);
                    },
                  },
                ] as const
              ).map((action) => (
                <TeamButton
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
            ? t("teamScreen.deleteEngineerTitle", { name: deleteCandidate.name })
            : t("teamScreen.deleteEngineerFallback")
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
            {t("teamScreen.deleteConfirm", {
              name: deleteCandidate?.name ?? "",
              slug: deleteCandidate?.slug ?? "",
            })}
          </Text>
          <View style={styles.deleteModalActions}>
            <TeamButton
              theme={theme}
              variant="secondary"
              label={t("common.cancel")}
              disabled={deleteMutation.isPending}
              onPress={() => setDeleteCandidateSlug(null)}
            />
            <TeamButton
              theme={theme}
              variant="danger"
              icon="Trash2"
              label={t("common.delete")}
              loading={deleteMutation.isPending}
              onPress={() => void confirmDeleteEngineer()}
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
          onCreateEngineer={openCreateModal}
          theme={theme}
          host={host}
          layout={layout}
        />
      ) : null}

      <EngineerEditorModal
        open={editorOpen}
        onOpenChange={setEditorOpen}
        engineer={editingEngineer}
        initialDraft={duplicateDraft}
        existingGuilds={allGuilds}
        existingSlugs={allSlugs}
        hostId={host.id}
        theme={theme}
        compact={layout.compact}
        platform={layout.platform}
        defaultCwd={defaultCwd}
      />

      {knowledgeEngineer && globalKnowledgeTarget ? (
        <KnowledgeManagerDialog
          open
          onRequestClose={() => setKnowledgeEngineerSlug(null)}
          hostId={host.id}
          target={globalKnowledgeTarget}
          title={t("engineerEditor.knowledgeDialogTitle", { name: knowledgeEngineer.name })}
          subtitle={t("engineerEditor.knowledgeDialogSubtitle", {
            slug: knowledgeEngineer.slug,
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
  engineersSection: { gap: 16 },
  knowledgeTabSection: { gap: 20 },
  memoryEngineerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  rowBorderTop: { borderTopWidth: 1 },
  memoryEngineerInfo: { flex: 1, minWidth: 0, gap: 2 },
  memoryEngineerTitleLine: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  memoryEngineerName: { fontSize: 14, fontWeight: "600" },
  memoryEngineerSlug: { fontSize: 12 },
  memoryEngineerAction: { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  memoryEngineerActionText: { fontSize: 12, fontWeight: "500" },
  filtersBlock: { gap: 10 },
  guildFiltersWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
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
  engineerCard: { borderWidth: 1, borderRadius: 12, padding: 14, gap: 10 },
  cardHeader: { flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 10 },
  cardTitleCol: { flex: 1, gap: 2 },
  cardName: { fontSize: 15, fontWeight: "600" },
  cardSlug: { fontSize: 12, fontWeight: "500" },
  cardMoreButton: { alignItems: "center", justifyContent: "center", borderRadius: 6, padding: 6 },
  cardGuildsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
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
