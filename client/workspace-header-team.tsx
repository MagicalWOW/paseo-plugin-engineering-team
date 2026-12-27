import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import {
  getErrorMessage,
  type TeamSyncHub,
  useMessageGuild,
  useStartOrMessageEngineer,
  useWorkspaceTeam,
  withTeamSyncHub,
} from "./host-data";
import { messages, useTeamTranslation } from "./i18n";
import {
  EngineerTeamRow,
  focusAgentTabInWorkspace,
  formatActiveInstanceStatus,
  getEngineerStatusTone,
  GuildChip,
  QuickMessageBar,
  TeamLoadingBox,
} from "./team-ui";

const WORKSPACE_LIST_PAGE_LIMIT = 200;
const WORKSPACE_LIST_MAX_PAGES = 25;
const HEADER_BUTTON_TITLE = messages.message("nav.engineeringTeam");
const HEADER_BUTTON_LABEL = messages.message("nav.engineers");
const EMPTY_ASSIGNED: readonly never[] = [];
const EMPTY_GUILDS: readonly never[] = [];

export function registerWorkspaceTeamHeaderButtons(
  client: PluginClientContext,
  syncHub: TeamSyncHub,
): () => void {
  function WorkspaceTeamHeaderPopoverBase({
    theme,
    layout,
    workspaceId,
    close,
  }: PluginButtonContentProps) {
    const { t } = useTeamTranslation();
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const teamQuery = useWorkspaceTeam(workspaceId);
    const startOrMessage = useStartOrMessageEngineer();
    const messageGuild = useMessageGuild();

    const [activeGuildSlug, setActiveGuildSlug] = useState<string | null>(null);
    const [pendingSlug, setPendingSlug] = useState<string | null>(null);

    const assigned = teamQuery.data?.assigned ?? EMPTY_ASSIGNED;
    const guilds = teamQuery.data?.guilds ?? EMPTY_GUILDS;
    const projectPath = teamQuery.data?.projectPath ?? null;
    const projectName = teamQuery.data?.projectName ?? null;

    useEffect(() => {
      setActiveGuildSlug(null);
      setPendingSlug(null);
    }, [workspaceId]);

    function focusAgentTab(agentId: string) {
      try {
        focusAgentTabInWorkspace(workspaceLayout, agentId);
        close();
      } catch (error) {
        toast.error(getErrorMessage(error));
      }
    }

    async function handleStartEngineer(engineerSlug: string, forceNew: boolean) {
      try {
        setPendingSlug(engineerSlug);
        const result = await startOrMessage.mutateAsync({
          workspaceId,
          engineerSlug,
          forceNew,
          source: "ui",
        });
        toast.show(
          result.action === "started"
            ? t("workspacePanel.startedToast", { name: result.engineerName })
            : t("workspacePanel.focusedToast", { name: result.engineerName }),
          { variant: "success" },
        );
        focusAgentTab(result.agentId);
      } catch (error) {
        toast.error(getErrorMessage(error));
      } finally {
        setPendingSlug(null);
      }
    }

    async function handleSendGuildMessage(
      guildSlug: string,
      guildName: string,
      text: string,
    ): Promise<boolean> {
      if (!text) return false;
      try {
        const result = await messageGuild.mutateAsync({
          workspaceId,
          guild: guildSlug,
          message: text,
          source: "ui",
        });
        setActiveGuildSlug(null);
        if (result.deliveries.length > 0) {
          toast.show(
            t("workspacePanel.notifiedGuildToast", {
              count: result.deliveries.length,
              guild: guildName,
            }),
            { variant: "success" },
          );
        } else if (result.warnings.length > 0) {
          toast.show(result.warnings[0], { variant: "warning" });
        }
        return true;
      } catch (error) {
        toast.error(getErrorMessage(error));
        return false;
      }
    }

    const activeGuild = activeGuildSlug
      ? guilds.find((guild) => guild.slug === activeGuildSlug) ?? null
      : null;

    return (
      <View
        style={[
          styles.popoverBase,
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
            <View style={styles.headerTitleCol}>
              <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                {t("nav.engineeringTeam")}
              </Text>
              {projectName ? (
                <Text
                  numberOfLines={1}
                  style={[styles.projectSubtitle, { color: theme.colors.foregroundMuted }]}
                >
                  {projectName}
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                try {
                  workspaceLayout.open({ panelId: "team" });
                  close();
                } catch (error) {
                  toast.error(getErrorMessage(error));
                }
              }}
              style={[
                styles.openPanelButton,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Text style={[styles.openPanelText, { color: theme.colors.foreground }]}>
                {t("headerPopover.openPanel")}
              </Text>
            </Pressable>
          </View>

          {teamQuery.isLoading ? (
            <TeamLoadingBox theme={theme} label={t("common.loadingWorkspaceTeam")} />
          ) : assigned.length === 0 ? (
            <View
              style={[
                styles.emptyBox,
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
              <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
                {t("headerPopover.emptyHint")}
              </Text>
            </View>
          ) : (
            <>
              <View style={styles.engineersList}>
                {assigned.map((entry) => {
                  const activeCount = entry.activeInstances.length;
                  const firstActive = entry.activeInstances[0];
                  const isPending = pendingSlug === entry.engineer.slug;

                  return (
                    <EngineerTeamRow
                      key={entry.engineer.slug}
                      theme={theme}
                      name={entry.engineer.name}
                      subtitle={`@${entry.engineer.slug} · ${
                        activeCount > 0
                          ? t("headerPopover.activeWithStatus", {
                              count: activeCount,
                              status: formatActiveInstanceStatus(
                                firstActive.status,
                                false,
                                t,
                              ),
                            })
                          : t("headerPopover.notRunning")
                      }`}
                      activeCount={activeCount}
                      statusTone={getEngineerStatusTone(entry.activeInstances)}
                      trailing={
                        activeCount > 0 ? (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              disabled={isPending}
                              onPress={() => focusAgentTab(firstActive.agentId)}
                              style={[
                                styles.focusButton,
                                { backgroundColor: theme.colors.accent },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.actionButtonText,
                                  { color: theme.colors.accentForeground },
                                ]}
                              >
                                {t("headerPopover.focusTab")}
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={t(
                                "headerPopover.startAnotherEngineer",
                                { name: entry.engineer.name },
                              )}
                              disabled={isPending}
                              onPress={() =>
                                void handleStartEngineer(entry.engineer.slug, true)
                              }
                              style={[
                                styles.secondaryIconButton,
                                {
                                  backgroundColor: theme.colors.surface2,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              {isPending ? (
                                <ActivityIndicator
                                  size="small"
                                  color={theme.colors.foreground}
                                />
                              ) : (
                                <Icon
                                  name="Plus"
                                  size={13}
                                  color={theme.colors.foreground}
                                />
                              )}
                            </Pressable>
                          </>
                        ) : (
                          <Pressable
                            accessibilityRole="button"
                            disabled={isPending}
                            onPress={() =>
                              void handleStartEngineer(entry.engineer.slug, false)
                            }
                            style={[
                              styles.startButton,
                              {
                                backgroundColor: theme.colors.surface2,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            {isPending ? (
                              <ActivityIndicator
                                size="small"
                                color={theme.colors.foreground}
                              />
                            ) : (
                              <Icon
                                name="UserCheck"
                                size={12}
                                color={theme.colors.foreground}
                              />
                            )}
                            <Text
                              style={[
                                styles.actionButtonText,
                                { color: theme.colors.foreground },
                              ]}
                            >
                              {t("common.start")}
                            </Text>
                          </Pressable>
                        )
                      }
                    />
                  );
                })}
              </View>

              {guilds.length > 0 ? (
                <View style={styles.guildsSection}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("common.guilds")}
                  </Text>
                  <View style={styles.guildsWrap}>
                    {guilds.map((guild) => {
                      const selected = activeGuildSlug === guild.slug;
                      return (
                        <GuildChip
                          key={guild.slug}
                          theme={theme}
                          name={guild.name}
                          countLabel={t("common.activeCount", { count: guild.activeCount })}
                          selected={selected}
                          onSelect={() =>
                            setActiveGuildSlug(selected ? null : guild.slug)
                          }
                        />
                      );
                    })}
                  </View>

                  {activeGuild ? (
                    <QuickMessageBar
                      theme={theme}
                      placeholder={t("headerPopover.messageGuildPlaceholder", {
                        slug: activeGuild.slug,
                      })}
                      submitLabel={t("workspacePanel.notifyTarget", {
                        slug: activeGuild.slug,
                      })}
                      requireMessage
                      busy={messageGuild.isPending}
                      compact={layout.compact}
                      minHeight={54}
                      numberOfLines={2}
                      inputSurface="surface1"
                      resetKey={`${workspaceId}:${activeGuild.slug}`}
                      onSubmit={(text) =>
                        handleSendGuildMessage(activeGuild.slug, activeGuild.name, text)
                      }
                    />
                  ) : null}
                </View>
              ) : null}
            </>
          )}

          <Pressable
            accessibilityRole="button"
            onPress={() => {
              close();
              client.openScreen({
                screenId: "engineering-team",
                params: projectPath
                  ? { tab: "projects", projectPath, requestId: String(Date.now()) }
                  : { tab: "projects" },
              });
            }}
            style={[
              styles.manageButton,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Settings" size={14} color={theme.colors.foreground} />
            <Text style={[styles.manageButtonText, { color: theme.colors.foreground }]}>
              {t("common.manageProjectTeam")}
            </Text>
          </Pressable>
        </ScrollView>
      </View>
    );
  }

  const WorkspaceTeamHeaderPopover = withTeamSyncHub(
    syncHub,
    WorkspaceTeamHeaderPopoverBase,
  );

  const registrations = new Map<string, PluginButtonRegistration<PluginText>>();
  const liveAddedIds = new Set<string>();
  const liveRemovedIds = new Set<string>();
  let initialLoadComplete = false;
  let disposed = false;
  let workspaceListRelease: (() => Promise<void>) | null = null;
  let workspaceUpdateUnsub: (() => void) | null = null;

  function ensureHeaderButton(workspaceId: string) {
    if (disposed || registrations.has(workspaceId)) return;
    const reg = client.addHeaderButton({
      id: "engineering-team",
      workspaceId,
      button: {
        title: HEADER_BUTTON_TITLE,
        icon: "Users",
        label: HEADER_BUTTON_LABEL,
        behavior: {
          kind: "popover",
          Content: WorkspaceTeamHeaderPopover,
        },
      },
    });
    registrations.set(workspaceId, reg);
  }

  function removeHeaderButton(workspaceId: string) {
    const reg = registrations.get(workspaceId);
    if (!reg) return;
    reg.remove();
    registrations.delete(workspaceId);
  }

  function syncWorkspaceIds(fetchedIds: Set<string>) {
    if (disposed) return;
    const mergedIds = new Set<string>();
    for (const id of fetchedIds) {
      if (!liveRemovedIds.has(id)) {
        mergedIds.add(id);
      }
    }
    for (const id of liveAddedIds) {
      mergedIds.add(id);
    }

    for (const id of mergedIds) {
      ensureHeaderButton(id);
    }
    for (const existingId of Array.from(registrations.keys())) {
      if (!mergedIds.has(existingId)) {
        removeHeaderButton(existingId);
      }
    }
    initialLoadComplete = true;
    liveAddedIds.clear();
    liveRemovedIds.clear();
  }

  async function loadAllWorkspaces(subscribe: boolean): Promise<Set<string>> {
    const activeIds = new Set<string>();
    let cursor: string | undefined;

    for (let pageIndex = 0; pageIndex < WORKSPACE_LIST_MAX_PAGES; pageIndex++) {
      const result = await client.paseo.workspaces.list({
        ...(subscribe && pageIndex === 0 ? { subscribe: {} } : {}),
        page: {
          limit: WORKSPACE_LIST_PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        },
      });

      if (subscribe && pageIndex === 0 && result.subscription) {
        const sub = result.subscription;
        if (disposed) {
          void sub.release().catch(() => {});
          return activeIds;
        }
        workspaceListRelease = () => sub.release();
      }

      if (disposed) return activeIds;

      for (const ws of result.entries) {
        if (!ws.archivingAt && !ws.background) {
          activeIds.add(ws.id);
        }
      }

      if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) {
        break;
      }
      cursor = result.pageInfo.nextCursor;
    }

    return activeIds;
  }

  function recordWorkspacePresence(workspaceId: string, present: boolean) {
    if (!initialLoadComplete) {
      if (present) {
        liveRemovedIds.delete(workspaceId);
        liveAddedIds.add(workspaceId);
      } else {
        liveAddedIds.delete(workspaceId);
        liveRemovedIds.add(workspaceId);
      }
    }
    if (present) ensureHeaderButton(workspaceId);
    else removeHeaderButton(workspaceId);
  }

  workspaceUpdateUnsub = client.paseo.workspaces.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "remove") {
      recordWorkspacePresence(update.id, false);
      return;
    }
    if (update.workspace) {
      recordWorkspacePresence(
        update.workspace.id,
        !update.workspace.archivingAt && !update.workspace.background,
      );
    }
  });

  void (async () => {
    try {
      const activeIds = await loadAllWorkspaces(true);
      syncWorkspaceIds(activeIds);
    } catch {
      try {
        const activeIds = await loadAllWorkspaces(false);
        syncWorkspaceIds(activeIds);
      } catch {
        // Ignore transient host errors.
      }
    }
  })();

  return () => {
    disposed = true;
    if (workspaceUpdateUnsub) {
      workspaceUpdateUnsub();
      workspaceUpdateUnsub = null;
    }
    if (workspaceListRelease) {
      void workspaceListRelease().catch(() => {});
      workspaceListRelease = null;
    }
    for (const reg of registrations.values()) {
      reg.remove();
    }
    registrations.clear();
  };
}

const styles = StyleSheet.create({
  popoverBase: {
    maxHeight: 520,
  },
  popoverCompact: {
    width: "100%",
  },
  popoverWide: {
    width: 380,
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
    gap: 8,
  },
  headerTitleCol: {
    flex: 1,
  },
  headerTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  projectSubtitle: {
    fontSize: 12,
  },
  openPanelButton: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  openPanelText: {
    fontSize: 11,
    fontWeight: "500",
  },
  emptyBox: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 16,
    alignItems: "center",
    gap: 8,
  },
  emptyTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 12,
    textAlign: "center",
  },
  engineersList: {
    gap: 8,
  },
  focusButton: {
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  secondaryIconButton: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  startButton: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  actionButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  guildsSection: {
    gap: 8,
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
  manageButton: {
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 9,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  manageButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
