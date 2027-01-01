import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginText,
} from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  getErrorMessage,
  type TeamSyncHub,
  useWorkspaceEngineerActions,
  useWorkspaceTeam,
  withTeamSyncHub,
} from "./host-data";
import { messages, useTeamTranslation } from "./i18n";
import {
  EngineerTeamRow,
  formatActiveInstanceStatus,
  getEngineerStatusTone,
  GuildChip,
  QuickMessageBar,
  TeamButton,
  TeamEmptyCard,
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
    const actions = useWorkspaceEngineerActions(workspaceId, workspaceLayout, {
      toast,
      t,
      onFocused: close,
    });

    const [activeGuildSlug, setActiveGuildSlug] = useState<string | null>(null);
    const assigned = teamQuery.data?.assigned ?? EMPTY_ASSIGNED;
    const guilds = teamQuery.data?.guilds ?? EMPTY_GUILDS;
    const projectPath = teamQuery.data?.projectPath ?? null;
    const projectName = teamQuery.data?.projectName ?? null;

    useEffect(() => {
      setActiveGuildSlug(null);
    }, [workspaceId]);

    const activeGuild = activeGuildSlug
      ? (guilds.find((g) => g.slug === activeGuildSlug) ?? null)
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
            <TeamButton
              theme={theme}
              variant="surface"
              size="sm"
              label={t("headerPopover.openPanel")}
              onPress={() => {
                try {
                  workspaceLayout.open({ panelId: "team" });
                  close();
                } catch (error) {
                  toast.error(getErrorMessage(error));
                }
              }}
            />
          </View>

          {teamQuery.isLoading ? (
            <TeamLoadingBox theme={theme} label={t("common.loadingWorkspaceTeam")} />
          ) : assigned.length === 0 ? (
            <TeamEmptyCard
              theme={theme}
              compact
              icon="Users"
              title={t("common.noEngineersAssignedToProject")}
              hint={t("headerPopover.emptyHint")}
            />
          ) : (
            <>
              <View style={styles.listStack}>
                {assigned.map((entry) => {
                  const activeCount = entry.activeInstances.length;
                  const firstActive = entry.activeInstances[0];
                  const isPending = actions.pendingSlug === entry.engineer.slug;

                  return (
                    <EngineerTeamRow
                      key={entry.engineer.slug}
                      theme={theme}
                      name={entry.engineer.name}
                      subtitle={`@${entry.engineer.slug} · ${
                        activeCount > 0
                          ? t("headerPopover.activeWithStatus", {
                              count: activeCount,
                              status: formatActiveInstanceStatus(firstActive.status, false, t),
                            })
                          : t("headerPopover.notRunning")
                      }`}
                      activeCount={activeCount}
                      statusTone={getEngineerStatusTone(entry.activeInstances)}
                      trailing={
                        activeCount > 0 ? (
                          <>
                            <TeamButton
                              theme={theme}
                              variant="primary"
                              size="sm"
                              label={t("headerPopover.focusTab")}
                              disabled={isPending}
                              onPress={() => actions.focusAgentTab(firstActive.agentId)}
                            />
                            <TeamButton
                              theme={theme}
                              variant="secondary"
                              size="sm"
                              icon="Plus"
                              accessibilityLabel={t("headerPopover.startAnotherEngineer", {
                                name: entry.engineer.name,
                              })}
                              loading={isPending}
                              onPress={() =>
                                void actions.handleStartEngineer(entry.engineer.slug, true)
                              }
                            />
                          </>
                        ) : (
                          <TeamButton
                            theme={theme}
                            variant="secondary"
                            size="sm"
                            icon="UserCheck"
                            label={t("common.start")}
                            loading={isPending}
                            onPress={() =>
                              void actions.handleStartEngineer(entry.engineer.slug, false)
                            }
                          />
                        )
                      }
                    />
                  );
                })}
              </View>

              {guilds.length > 0 ? (
                <View style={styles.listStack}>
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
                          onSelect={() => setActiveGuildSlug(selected ? null : guild.slug)}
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
                      submitLabel={t("workspacePanel.notifyTarget", { slug: activeGuild.slug })}
                      requireMessage
                      busy={actions.isMessagingGuild}
                      compact={layout.compact}
                      minHeight={54}
                      numberOfLines={2}
                      inputSurface="surface1"
                      resetKey={`${workspaceId}:${activeGuild.slug}`}
                      onSubmit={async (text) => {
                        const sent = await actions.handleSendGuildMessage(activeGuild.slug, text, {
                          guildLabel: activeGuild.name,
                        });
                        if (sent) setActiveGuildSlug(null);
                        return sent;
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
            </>
          )}

          <TeamButton
            theme={theme}
            variant="surface"
            fullWidth
            icon="Settings"
            label={t("common.manageProjectTeam")}
            onPress={() => {
              close();
              client.openScreen({
                screenId: "engineering-team",
                params: projectPath
                  ? { tab: "projects", projectPath, requestId: String(Date.now()) }
                  : { tab: "projects" },
              });
            }}
          />
        </ScrollView>
      </View>
    );
  }

  const WorkspaceTeamHeaderPopover = withTeamSyncHub(syncHub, WorkspaceTeamHeaderPopoverBase);
  const registrations = new Map<string, PluginButtonRegistration<PluginText>>();
  const liveAddedIds = new Set<string>();
  const liveRemovedIds = new Set<string>();
  let initialLoadComplete = false;
  let disposed = false;
  let workspaceListRelease: (() => Promise<void>) | null = null;
  let workspaceUpdateUnsub: (() => void) | null = null;

  function ensureHeaderButton(workspaceId: string) {
    if (disposed || registrations.has(workspaceId)) return;
    registrations.set(
      workspaceId,
      client.addHeaderButton({
        id: "engineering-team",
        workspaceId,
        button: {
          title: HEADER_BUTTON_TITLE,
          icon: "Users",
          label: HEADER_BUTTON_LABEL,
          behavior: { kind: "popover", Content: WorkspaceTeamHeaderPopover },
        },
      }),
    );
  }

  function removeHeaderButton(workspaceId: string) {
    const reg = registrations.get(workspaceId);
    if (!reg) return;
    reg.remove();
    registrations.delete(workspaceId);
  }

  function syncWorkspaceIds(fetchedIds: Set<string>) {
    if (disposed) return;
    const mergedIds = new Set<string>(liveAddedIds);
    for (const id of fetchedIds) {
      if (!liveRemovedIds.has(id)) mergedIds.add(id);
    }
    for (const id of mergedIds) ensureHeaderButton(id);
    for (const existingId of Array.from(registrations.keys())) {
      if (!mergedIds.has(existingId)) removeHeaderButton(existingId);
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
        page: { limit: WORKSPACE_LIST_PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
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
        if (!ws.archivingAt && !ws.background) activeIds.add(ws.id);
      }
      if (!result.pageInfo?.hasMore || !result.pageInfo.nextCursor) break;
      cursor = result.pageInfo.nextCursor;
    }

    return activeIds;
  }

  function recordWorkspacePresence(workspaceId: string, present: boolean) {
    if (!initialLoadComplete) {
      (present ? liveRemovedIds : liveAddedIds).delete(workspaceId);
      (present ? liveAddedIds : liveRemovedIds).add(workspaceId);
    }
    if (present) ensureHeaderButton(workspaceId);
    else removeHeaderButton(workspaceId);
  }

  workspaceUpdateUnsub = client.paseo.workspaces.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "remove") {
      recordWorkspacePresence(update.id, false);
    } else if (update.workspace) {
      recordWorkspacePresence(
        update.workspace.id,
        !update.workspace.archivingAt && !update.workspace.background,
      );
    }
  });

  void (async () => {
    try {
      syncWorkspaceIds(await loadAllWorkspaces(true));
    } catch {
      try {
        syncWorkspaceIds(await loadAllWorkspaces(false));
      } catch {
        // Ignore transient host errors.
      }
    }
  })();

  return () => {
    disposed = true;
    workspaceUpdateUnsub?.();
    workspaceUpdateUnsub = null;
    if (workspaceListRelease) {
      void workspaceListRelease().catch(() => {});
      workspaceListRelease = null;
    }
    for (const reg of registrations.values()) reg.remove();
    registrations.clear();
  };
}

const styles = StyleSheet.create({
  popoverBase: { maxHeight: 520 },
  popoverCompact: { width: "100%" },
  popoverWide: { width: 380 },
  scrollContent: { gap: 14 },
  scrollContentCompact: { padding: 14 },
  scrollContentWide: { padding: 16 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  headerTitleCol: { flex: 1 },
  headerTitle: { fontSize: 15, fontWeight: "600" },
  projectSubtitle: { fontSize: 12 },
  listStack: { gap: 8 },
  sectionLabel: { fontSize: 11, fontWeight: "600" },
  guildsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});
