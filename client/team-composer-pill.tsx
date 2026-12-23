import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
  PluginTabLocation,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  ScrollView,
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
  type ActiveEngineerInstance,
  engineerGuildSlugs,
  type GuildSummary,
  type WorkspaceEngineerEntry,
} from "../shared/types";
import {
  type TeamSyncHub,
  useStartOrMessageEngineer,
  useWorkspaceTeam,
  withTeamSyncHub,
} from "./host-data";
import { EngineerTeamRow, GuildChip, StatusDot } from "./team-ui";

/**
 * Filter assigned Engineers by an optional guild slug.
 * Returns all assigned Engineers when `selectedGuildSlug` is null/empty.
 */
export function filterEngineersByGuild(
  assigned: readonly WorkspaceEngineerEntry[],
  selectedGuildSlug: string | null,
): WorkspaceEngineerEntry[] {
  if (!selectedGuildSlug) {
    return [...assigned];
  }
  return assigned.filter((entry) =>
    engineerGuildSlugs(entry.engineer).includes(selectedGuildSlug),
  );
}

/**
 * Reconcile the selected guild filter against the latest workspace guilds list.
 * Resets to null if the filtered guild no longer exists.
 */
export function reconcileSelectedGuild(
  guilds: readonly GuildSummary[],
  selectedGuildSlug: string | null,
): string | null {
  if (!selectedGuildSlug) return null;
  return guilds.some((guild) => guild.slug === selectedGuildSlug)
    ? selectedGuildSlug
    : null;
}

/**
 * Format an active tab's status label so open waiting tabs ("open") are never
 * confused with unstarted Engineers ("not started").
 */
export function formatActiveInstanceStatus(
  status: string,
  isCurrent: boolean,
): string {
  if (isCurrent) return "current";
  if (status === "running") return "running";
  if (status === "idle") return "open";
  return status;
}

/**
 * Build a readable label for one instance when an Engineer has multiple active tabs.
 */
export function formatInstanceLabel(
  engineerName: string,
  instance: ActiveEngineerInstance,
  index: number,
  allInstances: readonly ActiveEngineerInstance[],
): string {
  const rawTitle = instance.title?.trim() ?? "";
  if (!rawTitle) {
    return `${engineerName} #${index + 1}`;
  }
  const hasDuplicateTitle =
    allInstances.filter((item) => (item.title?.trim() ?? "") === rawTitle).length > 1;
  return hasDuplicateTitle ? `${rawTitle} #${index + 1}` : rawTitle;
}

/**
 * Focus an existing `paseo/agent` tab in the workspace layout if already visible,
 * or reveal/open and focus it when hidden (e.g. collapsed Explorer) or newly created.
 */
export function focusAgentTabInWorkspace(
  workspaceLayout: PluginWorkspaceLayout,
  targetAgentId: string,
): PluginTabLocation {
  const layoutState = workspaceLayout.get();
  const existingTab = layoutState.tabs.find(
    (tab) =>
      tab.panelId === "paseo/agent" && tab.params.agentId === targetAgentId,
  );

  if (existingTab) {
    const isInVisiblePane =
      existingTab.paneId === null ||
      layoutState.panes.some((pane) => pane.id === existingTab.paneId);

    if (isInVisiblePane) {
      workspaceLayout.focus(existingTab.id);
      return { tabId: existingTab.id, paneId: existingTab.paneId };
    }
  }

  const location = workspaceLayout.open(
    {
      panelId: "paseo/agent",
      params: { agentId: targetAgentId },
    },
    { intent: "reveal" },
  );
  if (location?.tabId) {
    workspaceLayout.focus(location.tabId);
  }
  return location;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getEngineerStatusTone(
  instances: readonly ActiveEngineerInstance[],
): "active" | "running" | "idle" {
  if (instances.length === 0) return "idle";
  if (instances.some((inst) => inst.status === "running")) return "running";
  return "active";
}

export function createTeamComposerPill(
  _client: PluginClientContext,
  syncHub: TeamSyncHub,
) {
  function TeamSwitcherPopoverBase({
    theme,
    layout,
    workspaceId,
    agentId,
    close,
    openScreen,
  }: PluginComposerPillPopoverProps) {
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const teamQuery = useWorkspaceTeam(workspaceId);
    const startOrMessage = useStartOrMessageEngineer();

    const assigned = teamQuery.data?.assigned ?? [];
    const guilds = teamQuery.data?.guilds ?? [];
    const projectPath = teamQuery.data?.projectPath ?? null;
    const parseError = teamQuery.data?.parseError ?? null;

    const [selectedGuildSlug, setSelectedGuildSlug] = useState<string | null>(null);
    const [startingSlugs, setStartingSlugs] = useState<ReadonlySet<string>>(
      () => new Set(),
    );
    const [actionError, setActionError] = useState<string | null>(null);

    const startingSlugsRef = useRef<Set<string>>(new Set());
    const mountedRef = useRef(true);
    const workspaceIdRef = useRef(workspaceId);
    workspaceIdRef.current = workspaceId;

    useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    // Reset filter and transient error state when switching workspaces.
    useEffect(() => {
      setSelectedGuildSlug(null);
      setActionError(null);
      startingSlugsRef.current.clear();
      setStartingSlugs(new Set());
    }, [workspaceId]);

    // Reconcile selected guild filter when the workspace roster updates.
    useEffect(() => {
      const nextGuild = reconcileSelectedGuild(guilds, selectedGuildSlug);
      if (nextGuild !== selectedGuildSlug) {
        setSelectedGuildSlug(nextGuild);
      }
    }, [guilds, selectedGuildSlug]);

    const filteredEngineers = useMemo(
      () => filterEngineersByGuild(assigned, selectedGuildSlug),
      [assigned, selectedGuildSlug],
    );

    const selectedGuild = useMemo(
      () =>
        selectedGuildSlug
          ? (guilds.find((guild) => guild.slug === selectedGuildSlug) ?? null)
          : null,
      [guilds, selectedGuildSlug],
    );

    function openProjectSettings() {
      close();
      openScreen({
        screenId: "engineering-team",
        params: projectPath
          ? { tab: "projects", projectPath, requestId: String(Date.now()) }
          : { tab: "projects" },
      });
    }

    function switchToAgentTab(targetAgentId: string): boolean {
      setActionError(null);
      try {
        focusAgentTabInWorkspace(workspaceLayout, targetAgentId);
        close();
        return true;
      } catch (error) {
        const message = getErrorMessage(error);
        setActionError(message);
        toast.error(message);
        return false;
      }
    }

    async function handleStartIdleEngineer(entry: WorkspaceEngineerEntry) {
      const slug = entry.engineer.slug;
      if (startingSlugsRef.current.has(slug)) {
        return;
      }

      const targetWorkspaceId = workspaceId;
      startingSlugsRef.current.add(slug);
      setStartingSlugs(new Set(startingSlugsRef.current));
      setActionError(null);

      try {
        const result = await startOrMessage.mutateAsync({
          workspaceId: targetWorkspaceId,
          engineerSlug: slug,
          startOnly: true,
          source: "ui",
        });

        if (!mountedRef.current || workspaceIdRef.current !== targetWorkspaceId) {
          return;
        }

        switchToAgentTab(result.agentId);
      } catch (error) {
        if (!mountedRef.current || workspaceIdRef.current !== targetWorkspaceId) {
          return;
        }
        const message = getErrorMessage(error);
        setActionError(message);
        toast.error(message);
      } finally {
        if (workspaceIdRef.current === targetWorkspaceId) {
          startingSlugsRef.current.delete(slug);
          if (mountedRef.current) {
            setStartingSlugs(new Set(startingSlugsRef.current));
          }
        }
      }
    }

    function handleEngineerRowPress(entry: WorkspaceEngineerEntry) {
      if (entry.activeInstances.length > 0) {
        switchToAgentTab(entry.activeInstances[0].agentId);
        return;
      }
      void handleStartIdleEngineer(entry);
    }

    const engineersHeading = selectedGuild
      ? `Engineers in ${selectedGuild.name} (${filteredEngineers.length})`
      : `Engineers (${assigned.length})`;

    return (
      <View
        style={[
          layout.compact ? styles.popoverCompact : styles.popoverWide,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            layout.compact ? styles.scrollContentCompact : styles.scrollContentWide,
          ]}
        >
          <View style={styles.headerRow}>
            <View style={styles.headerTitleRow}>
              <Icon name="Users" size={16} color={theme.colors.accent} />
              <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                Engineering Team
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Manage Project Team"
              onPress={openProjectSettings}
              style={styles.manageButton}
            >
              <Icon name="Settings" size={13} color={theme.colors.foregroundMuted} />
              <Text style={[styles.manageText, { color: theme.colors.foregroundMuted }]}>
                Manage
              </Text>
            </Pressable>
          </View>

          {parseError ? (
            <View
              style={[
                styles.errorBanner,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <View style={styles.errorBannerHeader}>
                <Icon
                  name="AlertTriangle"
                  size={14}
                  color={theme.colors.statusDanger}
                />
                <Text
                  style={[styles.errorBannerTitle, { color: theme.colors.statusDanger }]}
                >
                  Malformed .paseo/engineers.json
                </Text>
              </View>
              <Text style={[styles.errorBannerBody, { color: theme.colors.foreground }]}>
                {parseError}
              </Text>
            </View>
          ) : null}

          {teamQuery.error && teamQuery.data ? (
            <View
              style={[
                styles.errorBanner,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <View style={styles.errorBannerHeader}>
                <Icon
                  name="AlertTriangle"
                  size={14}
                  color={theme.colors.statusDanger}
                />
                <Text
                  style={[styles.errorBannerBody, { color: theme.colors.statusDanger }]}
                >
                  Could not refresh workspace team: {getErrorMessage(teamQuery.error)}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                onPress={() => void teamQuery.refetch()}
                style={[
                  styles.retryButton,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.retryText, { color: theme.colors.foreground }]}>
                  Retry
                </Text>
              </Pressable>
            </View>
          ) : null}

          {actionError ? (
            <View
              style={[
                styles.errorBanner,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <View style={styles.errorBannerHeader}>
                <Icon
                  name="AlertTriangle"
                  size={14}
                  color={theme.colors.statusDanger}
                />
                <Text
                  style={[styles.errorBannerBody, { color: theme.colors.statusDanger }]}
                >
                  {actionError}
                </Text>
              </View>
            </View>
          ) : null}

          {teamQuery.isLoading && !teamQuery.data ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator size="small" color={theme.colors.accent} />
              <Text style={[styles.loadingText, { color: theme.colors.foregroundMuted }]}>
                Loading workspace team...
              </Text>
            </View>
          ) : teamQuery.error && !teamQuery.data ? (
            <View
              style={[
                styles.errorBanner,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.statusDanger,
                },
              ]}
            >
              <Text style={[styles.errorBannerTitle, { color: theme.colors.statusDanger }]}>
                Could not load workspace team
              </Text>
              <Text
                style={[styles.errorBannerBody, { color: theme.colors.foregroundMuted }]}
              >
                {getErrorMessage(teamQuery.error)}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void teamQuery.refetch()}
                style={[
                  styles.retryButton,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.retryText, { color: theme.colors.foreground }]}>
                  Retry
                </Text>
              </Pressable>
            </View>
          ) : assigned.length === 0 ? (
            <View
              style={[
                styles.emptyCard,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="Users" size={20} color={theme.colors.foregroundMuted} />
              <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
                No Engineers assigned to this project
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={openProjectSettings}
                style={[
                  styles.emptyActionButton,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Icon name="Settings" size={13} color={theme.colors.foreground} />
                <Text style={[styles.emptyActionText, { color: theme.colors.foreground }]}>
                  Manage Project Team
                </Text>
              </Pressable>
            </View>
          ) : (
            <>
              {guilds.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                    Guilds
                  </Text>
                  <View style={styles.guildsWrap}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Show all Engineers"
                      accessibilityState={{ selected: selectedGuildSlug === null }}
                      onPress={() => setSelectedGuildSlug(null)}
                      style={[
                        styles.allGuildChip,
                        {
                          backgroundColor:
                            selectedGuildSlug === null
                              ? theme.colors.surface2
                              : theme.colors.surface1,
                          borderColor:
                            selectedGuildSlug === null
                              ? theme.colors.accent
                              : theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.allGuildChipLabel,
                          { color: theme.colors.foreground },
                        ]}
                      >
                        All
                      </Text>
                      <Text
                        style={[
                          styles.allGuildChipCount,
                          { color: theme.colors.foregroundMuted },
                        ]}
                      >
                        {assigned.length}
                      </Text>
                    </Pressable>

                    {guilds.map((guild) => {
                      const isSelected = selectedGuildSlug === guild.slug;
                      return (
                        <GuildChip
                          key={guild.slug}
                          theme={theme}
                          name={guild.name}
                          slug={guild.slug}
                          activeCount={guild.activeCount}
                          countLabel={String(guild.engineerSlugs.length)}
                          selected={isSelected}
                          accessibilityLabel={`Filter by guild ${guild.name}`}
                          onSelect={() =>
                            setSelectedGuildSlug(isSelected ? null : guild.slug)
                          }
                        />
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                  {engineersHeading}
                </Text>

                {filteredEngineers.length === 0 ? (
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
                      No Engineers in this guild
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setSelectedGuildSlug(null)}
                      style={[
                        styles.emptyActionButton,
                        {
                          backgroundColor: theme.colors.surface2,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text
                        style={[styles.emptyActionText, { color: theme.colors.foreground }]}
                      >
                        Show all Engineers
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  filteredEngineers.map((entry) => {
                    const activeCount = entry.activeInstances.length;
                    const isStarting = startingSlugs.has(entry.engineer.slug);
                    const hasCurrentTab = entry.activeInstances.some(
                      (inst) => inst.agentId === agentId,
                    );
                    const statusTone = getEngineerStatusTone(entry.activeInstances);
                    const subtitle = isStarting
                      ? `@${entry.engineer.slug} · starting...`
                      : activeCount > 1
                        ? `@${entry.engineer.slug} · ${activeCount} open`
                        : activeCount === 1
                          ? `@${entry.engineer.slug} · ${
                              hasCurrentTab
                                ? "current tab"
                                : formatActiveInstanceStatus(
                                    entry.activeInstances[0].status,
                                    false,
                                  )
                            }`
                          : `@${entry.engineer.slug} · not started`;

                    return (
                      <EngineerTeamRow
                        key={entry.engineer.slug}
                        theme={theme}
                        name={entry.engineer.name}
                        subtitle={subtitle}
                        activeCount={activeCount}
                        statusTone={statusTone}
                        selected={hasCurrentTab}
                        disabled={isStarting}
                        accessibilityLabel={
                          activeCount > 0
                            ? `Switch to ${entry.engineer.name}`
                            : `Start ${entry.engineer.name}`
                        }
                        onPress={() => handleEngineerRowPress(entry)}
                        trailing={
                          isStarting ? (
                            <ActivityIndicator
                              size="small"
                              color={theme.colors.accent}
                            />
                          ) : activeCount > 0 ? (
                            <Icon
                              name="ChevronRight"
                              size={14}
                              color={theme.colors.foregroundMuted}
                            />
                          ) : (
                            <View
                              style={[
                                styles.startBadge,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <Icon
                                name="Play"
                                size={10}
                                color={theme.colors.foreground}
                              />
                              <Text
                                style={[
                                  styles.startBadgeText,
                                  { color: theme.colors.foreground },
                                ]}
                              >
                                Start
                              </Text>
                            </View>
                          )
                        }
                      >
                        {activeCount > 1 ? (
                          <View
                            style={[
                              styles.instancesList,
                              { borderTopColor: theme.colors.border },
                            ]}
                          >
                            {entry.activeInstances.map((inst, idx) => {
                              const isCurrentInstance = inst.agentId === agentId;
                              const instanceLabel = formatInstanceLabel(
                                entry.engineer.name,
                                inst,
                                idx,
                                entry.activeInstances,
                              );
                              return (
                                <Pressable
                                  key={inst.agentId}
                                  accessibilityRole="button"
                                  accessibilityLabel={`Switch to ${instanceLabel}`}
                                  accessibilityState={{ selected: isCurrentInstance }}
                                  onPress={() => switchToAgentTab(inst.agentId)}
                                  style={[
                                    styles.instanceRow,
                                    {
                                      backgroundColor: isCurrentInstance
                                        ? theme.colors.surface0
                                        : "transparent",
                                      borderColor: isCurrentInstance
                                        ? theme.colors.accent
                                        : theme.colors.border,
                                    },
                                  ]}
                                >
                                  <StatusDot
                                    theme={theme}
                                    size={6}
                                    tone={
                                      inst.status === "running"
                                        ? "running"
                                        : "active"
                                    }
                                  />
                                  <Text
                                    numberOfLines={1}
                                    style={[
                                      styles.instanceLabel,
                                      { color: theme.colors.foreground },
                                    ]}
                                  >
                                    {instanceLabel}
                                  </Text>
                                  <Text
                                    style={[
                                      styles.instanceStatus,
                                      { color: theme.colors.foregroundMuted },
                                    ]}
                                  >
                                    {formatActiveInstanceStatus(
                                      inst.status,
                                      isCurrentInstance,
                                    )}
                                  </Text>
                                  <Icon
                                    name="ChevronRight"
                                    size={11}
                                    color={theme.colors.foregroundMuted}
                                  />
                                </Pressable>
                              );
                            })}
                          </View>
                        ) : null}
                      </EngineerTeamRow>
                    );
                  })
                )}
              </View>
            </>
          )}
        </ScrollView>
      </View>
    );
  }

  const TeamSwitcherPopover = withTeamSyncHub(
    syncHub,
    TeamSwitcherPopoverBase,
  );

  function TeamComposerPillBase({
    workspaceId,
    openPopover,
  }: PluginComposerPillItemProps) {
    const teamQuery = useWorkspaceTeam(workspaceId);
    const assigned = teamQuery.data?.assigned ?? [];
    const hasParseError = Boolean(teamQuery.data?.parseError);

    if (assigned.length === 0 && !hasParseError) {
      return null;
    }

    const activeCount = assigned.reduce(
      (sum, entry) => sum + entry.activeInstances.length,
      0,
    );

    return (
      <ComposerPill
        icon="Users"
        label={activeCount > 0 ? `Engineers · ${activeCount}` : "Engineers"}
        title="Engineering Team"
        onPress={() => openPopover(TeamSwitcherPopover)}
      />
    );
  }

  return withTeamSyncHub(syncHub, TeamComposerPillBase);
}

const styles = StyleSheet.create({
  popoverCompact: {
    width: "100%",
    maxHeight: 520,
  },
  popoverWide: {
    width: 360,
    maxHeight: 480,
  },
  scrollContent: {
    gap: 14,
  },
  scrollContentCompact: {
    padding: 14,
  },
  scrollContentWide: {
    padding: 16,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  headerTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  manageButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  manageText: {
    fontSize: 12,
  },
  errorBanner: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  errorBannerHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  errorBannerTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  errorBannerBody: {
    flex: 1,
    fontSize: 12,
  },
  retryButton: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    marginTop: 4,
  },
  retryText: {
    fontSize: 12,
    fontWeight: "600",
  },
  loadingBox: {
    padding: 20,
    alignItems: "center",
    gap: 8,
  },
  loadingText: {
    fontSize: 12,
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 14,
    alignItems: "center",
    gap: 8,
  },
  emptyTitle: {
    fontSize: 13,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyActionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  emptyActionText: {
    fontSize: 12,
    fontWeight: "600",
  },
  sectionBlock: {
    gap: 6,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  guildsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  allGuildChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  allGuildChipLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
  allGuildChipCount: {
    fontSize: 11,
  },
  startBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  startBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  instancesList: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 4,
  },
  instanceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  instanceLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  instanceStatus: {
    fontSize: 11,
  },
});
