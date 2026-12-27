import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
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
  engineerGuildSlugs,
  type GuildSummary,
  type WorkspaceEngineerEntry,
} from "../shared/types";
import {
  getErrorMessage,
  type TeamSyncHub,
  useStartOrMessageEngineer,
  useWorkspaceTeam,
  withTeamSyncHub,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import {
  countActiveInstances,
  EngineerTeamRow,
  focusAgentTabInWorkspace,
  formatActiveInstanceStatus,
  formatInstanceLabel,
  getEngineerStatusTone,
  GuildChip,
  StatusDot,
  TeamErrorBanner,
  TeamLoadingBox,
} from "./team-ui";

export {
  focusAgentTabInWorkspace,
  formatActiveInstanceStatus,
  formatInstanceLabel,
};

const EMPTY_ASSIGNED: readonly WorkspaceEngineerEntry[] = [];
const EMPTY_GUILDS: readonly GuildSummary[] = [];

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
    const { t } = useTeamTranslation();
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const teamQuery = useWorkspaceTeam(workspaceId);
    const startOrMessage = useStartOrMessageEngineer();

    const assigned = teamQuery.data?.assigned ?? EMPTY_ASSIGNED;
    const guilds = teamQuery.data?.guilds ?? EMPTY_GUILDS;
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
      if (startingSlugsRef.current.size > 0) {
        startingSlugsRef.current.clear();
        setStartingSlugs(new Set());
      }
    }, [workspaceId]);

    const effectiveGuildSlug = reconcileSelectedGuild(guilds, selectedGuildSlug);

    const filteredEngineers = useMemo(
      () => filterEngineersByGuild(assigned, effectiveGuildSlug),
      [assigned, effectiveGuildSlug],
    );

    const selectedGuild = useMemo(
      () =>
        effectiveGuildSlug
          ? (guilds.find((guild) => guild.slug === effectiveGuildSlug) ?? null)
          : null,
      [guilds, effectiveGuildSlug],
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
      ? t("composerPill.engineersInGuild", {
          name: selectedGuild.name,
          count: filteredEngineers.length,
        })
      : t("common.engineersCount", { count: assigned.length });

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
                {t("nav.engineeringTeam")}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("common.manageProjectTeam")}
              onPress={openProjectSettings}
              style={styles.manageButton}
            >
              <Icon name="Settings" size={13} color={theme.colors.foregroundMuted} />
              <Text style={[styles.manageText, { color: theme.colors.foregroundMuted }]}>
                {t("common.manage")}
              </Text>
            </Pressable>
          </View>

          {parseError ? (
            <TeamErrorBanner
              theme={theme}
              title={t("common.malformedConfig")}
              message={parseError}
              icon="AlertTriangle"
            />
          ) : null}

          {teamQuery.error && teamQuery.data ? (
            <TeamErrorBanner
              theme={theme}
              message={t("composerPill.refreshError", {
                error: getErrorMessage(teamQuery.error),
              })}
              icon="AlertTriangle"
              actionLabel={t("common.retry")}
              onAction={() => void teamQuery.refetch()}
            />
          ) : null}

          {actionError ? (
            <TeamErrorBanner
              theme={theme}
              message={actionError}
              icon="AlertTriangle"
            />
          ) : null}

          {teamQuery.isLoading && !teamQuery.data ? (
            <TeamLoadingBox theme={theme} label={t("common.loadingWorkspaceTeam")} />
          ) : teamQuery.error && !teamQuery.data ? (
            <TeamErrorBanner
              theme={theme}
              title={t("composerPill.loadError")}
              message={getErrorMessage(teamQuery.error)}
              actionLabel={t("common.retry")}
              onAction={() => void teamQuery.refetch()}
            />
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
                {t("common.noEngineersAssignedToProject")}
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
                  {t("common.manageProjectTeam")}
                </Text>
              </Pressable>
            </View>
          ) : (
            <>
              {guilds.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("common.guilds")}
                  </Text>
                  <View style={styles.guildsWrap}>
                    <GuildChip
                      theme={theme}
                      name={t("common.all")}
                      countLabel={String(assigned.length)}
                      selected={effectiveGuildSlug === null}
                      showIcon={false}
                      accessibilityLabel={t("composerPill.showAllEngineers")}
                      onSelect={() => setSelectedGuildSlug(null)}
                    />

                    {guilds.map((guild) => {
                      const isSelected = effectiveGuildSlug === guild.slug;
                      return (
                        <GuildChip
                          key={guild.slug}
                          theme={theme}
                          name={guild.name}
                          countLabel={String(guild.engineerSlugs.length)}
                          selected={isSelected}
                          accessibilityLabel={t("composerPill.filterByGuild", {
                            name: guild.name,
                          })}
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
                      {t("composerPill.noEngineersInGuild")}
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
                        {t("composerPill.showAllEngineers")}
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
                      ? `@${entry.engineer.slug} · ${t("composerPill.statusStarting")}`
                      : activeCount > 1
                        ? `@${entry.engineer.slug} · ${t("composerPill.statusOpenCount", {
                            count: activeCount,
                          })}`
                        : activeCount === 1
                          ? `@${entry.engineer.slug} · ${
                              hasCurrentTab
                                ? t("composerPill.statusCurrentTab")
                                : formatActiveInstanceStatus(
                                    entry.activeInstances[0].status,
                                    false,
                                    t,
                                  )
                            }`
                          : `@${entry.engineer.slug} · ${t("composerPill.statusNotStarted")}`;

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
                            ? t("composerPill.switchTo", { name: entry.engineer.name })
                            : t("composerPill.startEngineer", {
                                name: entry.engineer.name,
                              })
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
                                {t("common.start")}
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
                                  accessibilityLabel={t("composerPill.switchTo", {
                                    name: instanceLabel,
                                  })}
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
                                      t,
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
    const { t } = useTeamTranslation();
    const teamQuery = useWorkspaceTeam(workspaceId);
    const assigned = teamQuery.data?.assigned ?? EMPTY_ASSIGNED;
    const hasParseError = Boolean(teamQuery.data?.parseError);

    if (assigned.length === 0 && !hasParseError) {
      return null;
    }

    const activeCount = countActiveInstances(assigned);

    return (
      <ComposerPill
        icon="Users"
        label={
          activeCount > 0
            ? t("composerPill.labelWithCount", { count: activeCount })
            : t("nav.engineers")
        }
        title={t("nav.engineeringTeam")}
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
