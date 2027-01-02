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
  FactoryButton,
  FactoryEmptyCard,
  FactoryLoadingBox,
  formatActiveInstanceStatus,
  getWorkerStatusTone,
  QuickMessageBar,
  TeamChip,
  WorkerRow,
} from "./factory-ui";
import {
  type FactorySyncHub,
  getErrorMessage,
  useWorkspaceWorkerActions,
  useWorkspaceWorkforceQuery,
  withFactorySyncHub,
} from "./host-data";
import { messages, useFactoryTranslation } from "./i18n";

const WORKSPACE_LIST_PAGE_LIMIT = 200;
const WORKSPACE_LIST_MAX_PAGES = 25;
const HEADER_BUTTON_TITLE = messages.message("nav.factory");
const HEADER_BUTTON_LABEL = messages.message("nav.workers");
const EMPTY_ASSIGNED: readonly never[] = [];
const EMPTY_TEAMS: readonly never[] = [];

export function registerWorkspaceFactoryHeaderButtons(
  client: PluginClientContext,
  syncHub: FactorySyncHub,
): () => void {
  function WorkspaceFactoryHeaderPopoverBase({
    theme,
    layout,
    workspaceId,
    close,
  }: PluginButtonContentProps) {
    const { t } = useFactoryTranslation();
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const workforceQuery = useWorkspaceWorkforceQuery(workspaceId);
    const actions = useWorkspaceWorkerActions(workspaceId, workspaceLayout, {
      toast,
      t,
      onFocused: close,
    });

    const [activeTeamSlug, setActiveTeamSlug] = useState<string | null>(null);
    const assigned = workforceQuery.data?.assigned ?? EMPTY_ASSIGNED;
    const teams = workforceQuery.data?.teams ?? EMPTY_TEAMS;
    const projectPath = workforceQuery.data?.projectPath ?? null;
    const projectName = workforceQuery.data?.projectName ?? null;

    useEffect(() => {
      setActiveTeamSlug(null);
    }, [workspaceId]);

    const activeTeam = activeTeamSlug
      ? (teams.find((team) => team.slug === activeTeamSlug) ?? null)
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
                {t("nav.factory")}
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
            <FactoryButton
              theme={theme}
              variant="surface"
              size="sm"
              label={t("headerPopover.openPanel")}
              onPress={() => {
                try {
                  workspaceLayout.open({ panelId: "factory" });
                  close();
                } catch (error) {
                  toast.error(getErrorMessage(error));
                }
              }}
            />
          </View>

          {workforceQuery.isLoading ? (
            <FactoryLoadingBox theme={theme} label={t("common.loadingWorkspaceWorkforce")} />
          ) : assigned.length === 0 ? (
            <FactoryEmptyCard
              theme={theme}
              compact
              icon="Factory"
              title={t("common.noWorkersAssignedToProject")}
              hint={t("headerPopover.emptyHint")}
            />
          ) : (
            <>
              <View style={styles.listStack}>
                {assigned.map((entry) => {
                  const activeCount = entry.activeInstances.length;
                  const firstActive = entry.activeInstances[0];
                  const isPending = actions.pendingSlug === entry.worker.slug;

                  return (
                    <WorkerRow
                      key={entry.worker.slug}
                      theme={theme}
                      name={entry.worker.name}
                      subtitle={`@${entry.worker.slug} · ${
                        activeCount > 0
                          ? t("headerPopover.activeWithStatus", {
                              count: activeCount,
                              status: formatActiveInstanceStatus(firstActive.status, false, t),
                            })
                          : t("headerPopover.notRunning")
                      }`}
                      activeCount={activeCount}
                      statusTone={getWorkerStatusTone(entry.activeInstances)}
                      trailing={
                        activeCount > 0 ? (
                          <>
                            <FactoryButton
                              theme={theme}
                              variant="primary"
                              size="sm"
                              label={t("headerPopover.focusTab")}
                              disabled={isPending}
                              onPress={() => actions.focusAgentTab(firstActive.agentId)}
                            />
                            <FactoryButton
                              theme={theme}
                              variant="secondary"
                              size="sm"
                              icon="Plus"
                              accessibilityLabel={t("headerPopover.startAnotherWorker", {
                                name: entry.worker.name,
                              })}
                              loading={isPending}
                              onPress={() =>
                                void actions.handleStartWorker(entry.worker.slug, true)
                              }
                            />
                          </>
                        ) : (
                          <FactoryButton
                            theme={theme}
                            variant="secondary"
                            size="sm"
                            icon="UserCheck"
                            label={t("common.start")}
                            loading={isPending}
                            onPress={() =>
                              void actions.handleStartWorker(entry.worker.slug, false)
                            }
                          />
                        )
                      }
                    />
                  );
                })}
              </View>

              {teams.length > 0 ? (
                <View style={styles.listStack}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("common.teams")}
                  </Text>
                  <View style={styles.teamsWrap}>
                    {teams.map((team) => {
                      const selected = activeTeamSlug === team.slug;
                      return (
                        <TeamChip
                          key={team.slug}
                          theme={theme}
                          name={team.name}
                          countLabel={t("common.activeCount", { count: team.activeCount })}
                          selected={selected}
                          onSelect={() => setActiveTeamSlug(selected ? null : team.slug)}
                        />
                      );
                    })}
                  </View>

                  {activeTeam ? (
                    <QuickMessageBar
                      theme={theme}
                      placeholder={t("headerPopover.messageTeamPlaceholder", {
                        slug: activeTeam.slug,
                      })}
                      submitLabel={t("workspacePanel.notifyTarget", { slug: activeTeam.slug })}
                      requireMessage
                      busy={actions.isMessagingTeam}
                      compact={layout.compact}
                      minHeight={54}
                      numberOfLines={2}
                      inputSurface="surface1"
                      resetKey={`${workspaceId}:${activeTeam.slug}`}
                      onSubmit={async (text) => {
                        const sent = await actions.handleSendTeamMessage(activeTeam.slug, text, {
                          teamLabel: activeTeam.name,
                        });
                        if (sent) setActiveTeamSlug(null);
                        return sent;
                      }}
                    />
                  ) : null}
                </View>
              ) : null}
            </>
          )}

          <FactoryButton
            theme={theme}
            variant="surface"
            fullWidth
            icon="Settings"
            label={t("common.manageProjectWorkforce")}
            onPress={() => {
              close();
              client.openScreen({
                screenId: "factory",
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

  const WorkspaceFactoryHeaderPopover = withFactorySyncHub(syncHub, WorkspaceFactoryHeaderPopoverBase);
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
        id: "factory",
        workspaceId,
        button: {
          title: HEADER_BUTTON_TITLE,
          icon: "Factory",
          label: HEADER_BUTTON_LABEL,
          behavior: { kind: "popover", Content: WorkspaceFactoryHeaderPopover },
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
  teamsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});
