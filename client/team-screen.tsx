import type { PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ProviderIcon,
  ScrollView,
  SettingsSection,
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
  buildDuplicateEngineer,
  type EngineerConfig,
  type KnowledgeTarget,
  normalizeGuilds,
  slugify,
} from "../shared/types";
import { DreamSettingsCard } from "./dream-settings";
import { EngineerEditorModal } from "./engineer-editor";
import {
  resolveEngineerModelSummary,
  useAgentProfiles,
  useDeleteEngineer,
  useEngineersList,
  useProjectsList,
} from "./host-data";
import { KnowledgeManager } from "./knowledge-manager";
import {
  ProjectAssignmentEditor,
  ProjectAssignmentsList,
} from "./project-assignments";
import { shouldUseWideTeamDialog } from "./team-dialog";
import { GuildTagBadge } from "./team-ui";

type TeamScreenTab = "engineers" | "projects" | "knowledge";

const SHARED_KNOWLEDGE_TARGET: KnowledgeTarget = { scope: "shared" };

function resolveTabParam(tab: string | undefined): TeamScreenTab | null {
  if (tab === "projects") return "projects";
  if (tab === "engineers") return "engineers";
  if (tab === "knowledge" || tab === "skills" || tab === "dreaming") {
    return "knowledge";
  }
  return null;
}

export function TeamScreen({ theme, host, layout, params }: PluginScreenProps) {
  const toast = useToast();
  const deleteMutation = useDeleteEngineer();

  const initialTab: TeamScreenTab = resolveTabParam(params.tab) ?? "engineers";
  const [activeTab, setActiveTab] = useState<TeamScreenTab>(initialTab);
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

  useEffect(() => {
    const trimmedProjectPath = params.projectPath?.trim() ?? "";
    const resolvedTab = resolveTabParam(params.tab);
    if (resolvedTab && projectNavigationBlocked.current) {
      toast.error("Finish editing the project team before navigating away.");
      return;
    }
    if (resolvedTab === "projects") {
      setActiveTab("projects");
      if (trimmedProjectPath) {
        setEditorOpen(false);
        setMenuEngineerSlug(null);
        setDeleteCandidateSlug(null);
        setSelectedProjectPath(trimmedProjectPath);
      }
    } else if (resolvedTab) {
      setActiveTab(resolvedTab);
      setSelectedProjectPath(null);
    }
  }, [params.tab, params.projectPath, params.requestId]);

  const engineersQuery = useEngineersList();
  const profilesQuery = useAgentProfiles(true, host.id);
  const projectsQuery = useProjectsList(true, host.id);

  const engineers = engineersQuery.data?.engineers ?? [];
  const defaultCwd = projectsQuery.data?.[0]?.path;

  const menuEngineer = useMemo(
    () =>
      menuEngineerSlug
        ? (engineers.find((eng) => eng.slug === menuEngineerSlug) ?? null)
        : null,
    [engineers, menuEngineerSlug],
  );
  const deleteCandidate = useMemo(
    () =>
      deleteCandidateSlug
        ? (engineers.find((eng) => eng.slug === deleteCandidateSlug) ?? null)
        : null,
    [deleteCandidateSlug, engineers],
  );

  const allGuilds = useMemo(() => {
    const raw: string[] = [];
    for (const eng of engineers) {
      raw.push(...eng.guilds);
    }
    return normalizeGuilds(raw).sort((a, b) => a.localeCompare(b));
  }, [engineers]);

  useEffect(() => {
    if (selectedGuild === null) return;
    const selectedKey = slugify(selectedGuild);
    const stillExists = allGuilds.some((guild) => slugify(guild) === selectedKey);
    if (!stillExists) {
      setSelectedGuild(null);
    }
  }, [allGuilds, selectedGuild]);

  const allSlugs = useMemo(() => engineers.map((eng) => eng.slug), [engineers]);

  const filteredEngineers = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return engineers.filter((eng) => {
      if (selectedGuild !== null) {
        const targetSlug = slugify(selectedGuild);
        const inGuild = eng.guilds.some((g) => slugify(g) === targetSlug);
        if (!inGuild) return false;
      }
      if (!needle) return true;
      const haystack = [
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
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [engineers, searchQuery, selectedGuild]);

  function openCreateModal() {
    setMenuEngineerSlug(null);
    setEditingEngineer(null);
    setDuplicateDraft(null);
    setEditorOpen(true);
  }

  function openEditModal(engineer: EngineerConfig) {
    setMenuEngineerSlug(null);
    setEditingEngineer(engineer);
    setDuplicateDraft(null);
    setEditorOpen(true);
  }

  function openDuplicateModal(engineer: EngineerConfig) {
    setMenuEngineerSlug(null);
    setEditingEngineer(null);
    setDuplicateDraft(buildDuplicateEngineer(engineer, allSlugs));
    setEditorOpen(true);
  }

  async function confirmDeleteEngineer() {
    if (!deleteCandidate) return;
    try {
      await deleteMutation.mutateAsync(deleteCandidate.slug);
      toast.show(`Deleted ${deleteCandidate.name}`, { variant: "success" });
      setDeleteCandidateSlug(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toast.error(message);
    }
  }

  const hasWideOverlayOpen =
    shouldUseWideTeamDialog(layout.compact, layout.platform) &&
    editorOpen;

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
          <View
            style={[
              styles.segmentedControl,
              layout.compact ? styles.alignStretch : styles.alignStart,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            {(
              [
                { id: "engineers", label: `Engineers (${engineers.length})`, icon: "Users" },
                { id: "projects", label: "Projects", icon: "FolderKanban" },
                { id: "knowledge", label: "Skills & Dreaming", icon: "Sparkles" },
              ] as const
            ).map((tab) => {
              const selected = activeTab === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="button"
                  onPress={() => setActiveTab(tab.id)}
                  style={[
                    styles.segmentTab,
                    layout.compact ? styles.flexOne : null,
                    {
                      backgroundColor: selected
                        ? theme.colors.surface2
                        : "transparent",
                    },
                  ]}
                >
                  <Icon
                    name={tab.icon}
                    size={15}
                    color={
                      selected ? theme.colors.foreground : theme.colors.foregroundMuted
                    }
                  />
                  <Text
                    style={[
                      styles.segmentTabLabel,
                      selected ? styles.fontSemiBold : styles.fontMedium,
                      {
                        color: selected
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted,
                      },
                    ]}
                  >
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {activeTab === "engineers" ? (
            <View style={styles.topActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Refresh Engineers"
                onPress={() => void engineersQuery.refetch()}
                style={[
                  styles.refreshButton,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={openCreateModal}
                style={[
                  styles.newEngineerButton,
                  layout.compact ? styles.flexOne : null,
                  { backgroundColor: theme.colors.accent },
                ]}
              >
                <Icon name="UserPlus" size={15} color={theme.colors.accentForeground} />
                <Text
                  style={[
                    styles.newEngineerText,
                    { color: theme.colors.accentForeground },
                  ]}
                >
                  New Engineer
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {activeTab === "engineers" ? (
          <View style={styles.engineersSection}>
            {engineers.length > 0 ? (
              <View style={styles.filtersBlock}>
                <TextInput
                  value={searchQuery}
                  onChangeText={setSearchQuery}
                  placeholder="Search Engineers by name, @handle, guild, or goal..."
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

                {allGuilds.length > 0 ? (
                  <View style={styles.guildFiltersWrap}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setSelectedGuild(null)}
                      style={[
                        styles.allFilterPill,
                        {
                          backgroundColor:
                            selectedGuild === null
                              ? theme.colors.accent
                              : theme.colors.surface1,
                          borderColor:
                            selectedGuild === null
                              ? theme.colors.accent
                              : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.filterPillTextBold,
                          {
                            color:
                              selectedGuild === null
                                ? theme.colors.accentForeground
                                : theme.colors.foreground,
                          },
                        ]}
                      >
                        All
                      </Text>
                    </Pressable>

                    {allGuilds.map((guild) => {
                      const active = selectedGuild === guild;
                      return (
                        <Pressable
                          key={guild}
                          accessibilityRole="button"
                          onPress={() => setSelectedGuild(active ? null : guild)}
                          style={[
                            styles.guildFilterPill,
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
                          <Icon
                            name="Tag"
                            size={11}
                            color={
                              active
                                ? theme.colors.accentForeground
                                : theme.colors.foregroundMuted
                            }
                          />
                          <Text
                            style={[
                              styles.filterPillText,
                              {
                                color: active
                                  ? theme.colors.accentForeground
                                  : theme.colors.foreground,
                              },
                            ]}
                          >
                            {guild}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            ) : null}

            {engineersQuery.isLoading ? (
              <View style={styles.loadingBox}>
                <ActivityIndicator size="small" color={theme.colors.accent} />
                <Text style={[styles.loadingText, { color: theme.colors.foregroundMuted }]}>
                  Loading Engineers...
                </Text>
              </View>
            ) : engineersQuery.error ? (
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
                  Could not load Engineers
                </Text>
                <Text style={[styles.errorBody, { color: theme.colors.foregroundMuted }]}>
                  {engineersQuery.error instanceof Error
                    ? engineersQuery.error.message
                    : String(engineersQuery.error)}
                </Text>
              </View>
            ) : engineers.length === 0 ? (
              <View
                style={[
                  styles.emptyStateCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <View
                  style={[
                    styles.emptyIconCircle,
                    { backgroundColor: theme.colors.surface2 },
                  ]}
                >
                  <Icon name="Users" size={24} color={theme.colors.accent} />
                </View>
                <Text style={[styles.emptyStateTitle, { color: theme.colors.foreground }]}>
                  Build your Engineering Team
                </Text>
                <Text
                  style={[styles.emptyStateHint, { color: theme.colors.foregroundMuted }]}
                >
                  Define reusable Engineers with clear roles, guilds, and model
                  configurations, then assign them to your projects.
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={openCreateModal}
                  style={[
                    styles.emptyCtaButton,
                    { backgroundColor: theme.colors.accent },
                  ]}
                >
                  <Icon
                    name="UserPlus"
                    size={16}
                    color={theme.colors.accentForeground}
                  />
                  <Text
                    style={[
                      styles.emptyCtaText,
                      { color: theme.colors.accentForeground },
                    ]}
                  >
                    Create your first Engineer
                  </Text>
                </Pressable>
              </View>
            ) : filteredEngineers.length === 0 ? (
              <View
                style={[
                  styles.noMatchesCard,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.noMatchesTitle, { color: theme.colors.foreground }]}>
                  No matching Engineers
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setSearchQuery("");
                    setSelectedGuild(null);
                  }}
                  style={[
                    styles.clearFiltersButton,
                    { backgroundColor: theme.colors.surface2 },
                  ]}
                >
                  <Text style={[styles.clearFiltersText, { color: theme.colors.foreground }]}>
                    Clear filters
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={styles.cardsGrid}>
                {filteredEngineers.map((engineer) => {
                  const modelSummary = resolveEngineerModelSummary(
                    engineer,
                    profilesQuery.data,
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
                        onPress={() => openEditModal(engineer)}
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
                              style={[
                                styles.cardName,
                                { color: theme.colors.foreground },
                              ]}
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
                            accessibilityLabel={`More actions for ${engineer.name}`}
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
                            style={[
                              styles.cardGoal,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {engineer.goal}
                          </Text>
                        ) : null}

                        <View
                          style={[
                            styles.cardFooter,
                            { borderTopColor: theme.colors.border },
                          ]}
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
            <DreamSettingsCard
              hostId={host.id}
              theme={theme}
              compact={layout.compact}
              defaultCwd={defaultCwd}
              active={activeTab === "knowledge"}
            />

            <SettingsSection title="Team Global Skills">
              <KnowledgeManager
                hostId={host.id}
                target={SHARED_KNOWLEDGE_TARGET}
                theme={theme}
                compact={layout.compact}
                active={activeTab === "knowledge"}
              />
            </SettingsSection>
          </View>
        )}
        </ScrollView>
      </View>

      <Modal
        title={menuEngineer ? menuEngineer.name : "Engineer Actions"}
        icon={<Icon name="Users" size={18} color={theme.colors.foreground} />}
        open={menuEngineer !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setMenuEngineerSlug(null);
          }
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

              <Pressable
                accessibilityRole="button"
                onPress={() => openEditModal(menuEngineer)}
                style={[
                  styles.actionModalRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="Pencil" size={15} color={theme.colors.foreground} />
                <Text
                  style={[styles.actionModalRowText, { color: theme.colors.foreground }]}
                >
                  Edit Engineer
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => openDuplicateModal(menuEngineer)}
                style={[
                  styles.actionModalRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="Copy" size={15} color={theme.colors.foreground} />
                <Text
                  style={[styles.actionModalRowText, { color: theme.colors.foreground }]}
                >
                  Duplicate
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const targetSlug = menuEngineer.slug;
                  setMenuEngineerSlug(null);
                  setDeleteCandidateSlug(targetSlug);
                }}
                style={[
                  styles.actionModalRow,
                  {
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="Trash2" size={15} color={theme.colors.statusDanger} />
                <Text
                  style={[
                    styles.actionModalRowText,
                    { color: theme.colors.statusDanger },
                  ]}
                >
                  Delete
                </Text>
              </Pressable>
            </View>
          ) : null}
        </Modal.Content>
      </Modal>

      <Modal
        title={deleteCandidate ? `Delete ${deleteCandidate.name}` : "Delete Engineer"}
        icon={<Icon name="Trash2" size={18} color={theme.colors.statusDanger} />}
        open={deleteCandidate !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleteMutation.isPending) {
            setDeleteCandidateSlug(null);
          }
        }}
      >
        <Modal.Content
          contentContainerStyle={[
            styles.deleteModalContent,
            layout.compact ? styles.modalContentCompact : styles.modalContentWide,
          ]}
        >
          <Text style={[styles.deleteModalBody, { color: theme.colors.foreground }]}>
            Delete global Engineer{" "}
            <Text style={styles.fontSemiBold}>{deleteCandidate?.name}</Text> (@
            {deleteCandidate?.slug})? This removes their global definition file.
          </Text>

          <View style={styles.deleteModalActions}>
            <Pressable
              accessibilityRole="button"
              disabled={deleteMutation.isPending}
              onPress={() => setDeleteCandidateSlug(null)}
              style={[
                styles.cancelButton,
                { backgroundColor: theme.colors.surface2 },
              ]}
            >
              <Text style={[styles.modalButtonText, { color: theme.colors.foreground }]}>
                Cancel
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              disabled={deleteMutation.isPending}
              onPress={() => void confirmDeleteEngineer()}
              style={[
                styles.deleteButton,
                {
                  backgroundColor: theme.colors.statusDanger,
                  opacity: deleteMutation.isPending ? 0.7 : 1,
                },
              ]}
            >
              {deleteMutation.isPending ? (
                <ActivityIndicator size="small" color={theme.colors.accentForeground} />
              ) : (
                <Icon name="Trash2" size={14} color={theme.colors.accentForeground} />
              )}
              <Text
                style={[
                  styles.modalButtonText,
                  { color: theme.colors.accentForeground },
                ]}
              >
                Delete
              </Text>
            </Pressable>
          </View>
        </Modal.Content>
      </Modal>

      {selectedProjectPath ? (
        <ProjectAssignmentEditor
          key={selectedProjectPath}
          projectPath={selectedProjectPath}
          suspended={editorOpen}
          onNavigationBlockedChange={(blocked) => {
            projectNavigationBlocked.current = blocked;
          }}
          onClose={() => {
            projectNavigationBlocked.current = false;
            setSelectedProjectPath(null);
          }}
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
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  hidden: { display: "none" },
  scrollWrapper: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    gap: 18,
    maxWidth: 1120,
    width: "100%",
    alignSelf: "center",
  },
  scrollContentCompact: {
    padding: 14,
  },
  scrollContentWide: {
    padding: 24,
  },
  flexOne: {
    flex: 1,
  },
  alignStretch: {
    alignSelf: "stretch",
  },
  alignStart: {
    alignSelf: "flex-start",
  },
  fontSemiBold: {
    fontWeight: "600",
  },
  fontMedium: {
    fontWeight: "500",
  },
  topBar: {
    justifyContent: "space-between",
    gap: 12,
  },
  topBarCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  topBarWide: {
    flexDirection: "row",
    alignItems: "center",
  },
  segmentedControl: {
    flexDirection: "row",
    flexWrap: "wrap",
    borderWidth: 1,
    borderRadius: 10,
    padding: 3,
  },
  segmentTab: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 7,
  },
  segmentTabLabel: {
    fontSize: 13,
  },
  topActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  refreshButton: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 9,
  },
  newEngineerButton: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  newEngineerText: {
    fontSize: 13,
    fontWeight: "600",
  },
  engineersSection: {
    gap: 16,
  },
  knowledgeTabSection: {
    gap: 20,
  },
  filtersBlock: {
    gap: 10,
  },
  searchInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  guildFiltersWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  allFilterPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 5,
  },
  guildFilterPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  filterPillTextBold: {
    fontSize: 12,
    fontWeight: "600",
  },
  filterPillText: {
    fontSize: 12,
    fontWeight: "500",
  },
  loadingBox: {
    padding: 32,
    alignItems: "center",
    gap: 10,
  },
  loadingText: {
    fontSize: 13,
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
  emptyStateCard: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 32,
    alignItems: "center",
    gap: 12,
  },
  emptyIconCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyStateTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  emptyStateHint: {
    fontSize: 13,
    textAlign: "center",
    maxWidth: 440,
  },
  emptyCtaButton: {
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  emptyCtaText: {
    fontSize: 14,
    fontWeight: "600",
  },
  noMatchesCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 24,
    alignItems: "center",
    gap: 10,
  },
  noMatchesTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  clearFiltersButton: {
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  clearFiltersText: {
    fontSize: 13,
  },
  cardsGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
  },
  cardSlotCompact: {
    width: "100%",
  },
  cardSlotWide: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 360,
    minWidth: 280,
  },
  engineerCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 10,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: 10,
  },
  cardTitleCol: {
    flex: 1,
    gap: 2,
  },
  cardName: {
    fontSize: 15,
    fontWeight: "600",
  },
  cardSlug: {
    fontSize: 12,
    fontWeight: "500",
  },
  cardMoreButton: {
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 6,
  },
  cardGuildsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  cardGoal: {
    fontSize: 13,
    lineHeight: 18,
  },
  cardFooter: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingTop: 4,
    borderTopWidth: 1,
  },
  cardModelText: {
    flex: 1,
    fontSize: 12,
  },
  modalContentCompact: {
    padding: 16,
  },
  modalContentWide: {
    padding: 24,
  },
  actionModalContent: {
    gap: 12,
  },
  actionModalList: {
    gap: 10,
  },
  actionModalHandle: {
    fontSize: 12,
  },
  actionModalRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  actionModalRowText: {
    fontSize: 14,
    fontWeight: "500",
  },
  deleteModalContent: {
    gap: 16,
  },
  deleteModalBody: {
    fontSize: 14,
    lineHeight: 20,
  },
  deleteModalActions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 10,
  },
  cancelButton: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  deleteButton: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  modalButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
