import type {
  PluginClientContext,
  PluginComposerPillItemProps,
  PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import {
  type TeamSummary,
  type WorkspaceWorkerEntry,
  workerTeamSlugs,
} from "../shared/types";
import {
  ActiveInstancesList,
  countActiveInstances,
  FactoryEmptyCard,
  FactoryErrorBanner,
  FactoryLoadingBox,
  focusAgentTabInWorkspace,
  formatActiveInstanceStatus,
  getWorkerStatusTone,
  PillBadge,
  TeamChip,
  WorkerRow,
} from "./factory-ui";
import {
  type FactorySyncHub,
  getErrorMessage,
  useStartOrMessageWorker,
  useWorkspaceWorkforceQuery,
  withFactorySyncHub,
} from "./host-data";
import { type FactoryTranslator, useFactoryTranslation } from "./i18n";

export { formatActiveInstanceStatus };

const EMPTY_ASSIGNED: readonly WorkspaceWorkerEntry[] = [];
const EMPTY_TEAMS: readonly TeamSummary[] = [];

export function filterWorkersByTeam(
  assigned: readonly WorkspaceWorkerEntry[],
  selectedTeamSlug: string | null,
): WorkspaceWorkerEntry[] {
  if (!selectedTeamSlug) return [...assigned];
  return assigned.filter((entry) =>
    workerTeamSlugs(entry.worker).includes(selectedTeamSlug),
  );
}

export function reconcileSelectedTeam(
  teams: readonly TeamSummary[],
  selectedTeamSlug: string | null,
): string | null {
  return selectedTeamSlug && teams.some((team) => team.slug === selectedTeamSlug)
    ? selectedTeamSlug
    : null;
}

function formatRowSubtitle(
  entry: WorkspaceWorkerEntry,
  isStarting: boolean,
  hasCurrentTab: boolean,
  t: FactoryTranslator,
): string {
  const activeCount = entry.activeInstances.length;
  const status = isStarting
    ? t("composerPill.statusStarting")
    : activeCount > 1
      ? t("composerPill.statusOpenCount", { count: activeCount })
      : activeCount === 1
        ? hasCurrentTab
          ? t("composerPill.statusCurrentTab")
          : formatActiveInstanceStatus(entry.activeInstances[0].status, false, t)
        : t("composerPill.statusNotStarted");
  return `@${entry.worker.slug} · ${status}`;
}

export function createWorkforceComposerPill(
  _client: PluginClientContext,
  syncHub: FactorySyncHub,
) {
  function WorkforceSwitcherPopoverBase({
    theme,
    layout,
    workspaceId,
    agentId,
    close,
    openScreen,
  }: PluginComposerPillPopoverProps) {
    const { t } = useFactoryTranslation();
    const toast = useToast();
    const workspaceLayout = useWorkspaceLayout(workspaceId);
    const workforceQuery = useWorkspaceWorkforceQuery(workspaceId);
    const startOrMessage = useStartOrMessageWorker();

    const assigned = workforceQuery.data?.assigned ?? EMPTY_ASSIGNED;
    const teams = workforceQuery.data?.teams ?? EMPTY_TEAMS;
    const projectPath = workforceQuery.data?.projectPath ?? null;
    const parseError = workforceQuery.data?.parseError ?? null;

    const [selectedTeamSlug, setSelectedTeamSlug] = useState<string | null>(null);
    const [startingSlugs, setStartingSlugs] = useState<ReadonlySet<string>>(() => new Set());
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

    useEffect(() => {
      setSelectedTeamSlug(null);
      setActionError(null);
      if (startingSlugsRef.current.size > 0) {
        startingSlugsRef.current.clear();
        setStartingSlugs(new Set());
      }
    }, [workspaceId]);

    const effectiveTeamSlug = reconcileSelectedTeam(teams, selectedTeamSlug);
    const filteredWorkers = useMemo(
      () => filterWorkersByTeam(assigned, effectiveTeamSlug),
      [assigned, effectiveTeamSlug],
    );
    const selectedTeam = effectiveTeamSlug
      ? (teams.find((team) => team.slug === effectiveTeamSlug) ?? null)
      : null;

    function openProjectSettings() {
      close();
      openScreen({
        screenId: "factory",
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

    async function handleStartIdleWorker(slug: string) {
      if (startingSlugsRef.current.has(slug)) return;
      const targetWs = workspaceId;
      startingSlugsRef.current.add(slug);
      setStartingSlugs(new Set(startingSlugsRef.current));
      setActionError(null);

      try {
        const result = await startOrMessage.mutateAsync({
          workspaceId: targetWs,
          workerSlug: slug,
          startOnly: true,
          source: "ui",
        });
        if (mountedRef.current && workspaceIdRef.current === targetWs) {
          switchToAgentTab(result.agentId);
        }
      } catch (error) {
        if (mountedRef.current && workspaceIdRef.current === targetWs) {
          const message = getErrorMessage(error);
          setActionError(message);
          toast.error(message);
        }
      } finally {
        if (workspaceIdRef.current === targetWs) {
          startingSlugsRef.current.delete(slug);
          if (mountedRef.current) setStartingSlugs(new Set(startingSlugsRef.current));
        }
      }
    }

    const workersHeading = selectedTeam
      ? t("composerPill.workersInTeam", {
          name: selectedTeam.name,
          count: filteredWorkers.length,
        })
      : t("common.workersCount", { count: assigned.length });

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
              <Icon name="Factory" size={16} color={theme.colors.accent} />
              <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                {t("nav.factory")}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("common.manageProjectWorkforce")}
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
            <FactoryErrorBanner
              theme={theme}
              title={t("common.malformedConfig")}
              message={parseError}
              icon="AlertTriangle"
            />
          ) : null}

          {workforceQuery.error && workforceQuery.data ? (
            <FactoryErrorBanner
              theme={theme}
              message={t("composerPill.refreshError", { error: getErrorMessage(workforceQuery.error) })}
              icon="AlertTriangle"
              actionLabel={t("common.retry")}
              onAction={() => void workforceQuery.refetch()}
            />
          ) : null}

          {actionError ? (
            <FactoryErrorBanner theme={theme} message={actionError} icon="AlertTriangle" />
          ) : null}

          {workforceQuery.isLoading && !workforceQuery.data ? (
            <FactoryLoadingBox theme={theme} label={t("common.loadingWorkspaceWorkforce")} />
          ) : workforceQuery.error && !workforceQuery.data ? (
            <FactoryErrorBanner
              theme={theme}
              title={t("composerPill.loadError")}
              message={getErrorMessage(workforceQuery.error)}
              actionLabel={t("common.retry")}
              onAction={() => void workforceQuery.refetch()}
            />
          ) : assigned.length === 0 ? (
            <FactoryEmptyCard
              theme={theme}
              compact
              icon="Factory"
              title={t("common.noWorkersAssignedToProject")}
              actionLabel={t("common.manageProjectWorkforce")}
              actionIcon="Settings"
              onAction={openProjectSettings}
            />
          ) : (
            <>
              {teams.length > 0 ? (
                <View style={styles.sectionBlock}>
                  <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                    {t("common.teams")}
                  </Text>
                  <View style={styles.teamsWrap}>
                    <TeamChip
                      theme={theme}
                      name={t("common.all")}
                      countLabel={String(assigned.length)}
                      selected={effectiveTeamSlug === null}
                      showIcon={false}
                      accessibilityLabel={t("composerPill.showAllWorkers")}
                      onSelect={() => setSelectedTeamSlug(null)}
                    />
                    {teams.map((team) => {
                      const isSelected = effectiveTeamSlug === team.slug;
                      return (
                        <TeamChip
                          key={team.slug}
                          theme={theme}
                          name={team.name}
                          countLabel={String(team.workerSlugs.length)}
                          selected={isSelected}
                          accessibilityLabel={t("composerPill.filterByTeam", { name: team.name })}
                          onSelect={() => setSelectedTeamSlug(isSelected ? null : team.slug)}
                        />
                      );
                    })}
                  </View>
                </View>
              ) : null}

              <View style={styles.sectionBlock}>
                <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                  {workersHeading}
                </Text>

                {filteredWorkers.length === 0 ? (
                  <FactoryEmptyCard
                    theme={theme}
                    compact
                    title={t("composerPill.noWorkersInTeam")}
                    actionLabel={t("composerPill.showAllWorkers")}
                    onAction={() => setSelectedTeamSlug(null)}
                  />
                ) : (
                  filteredWorkers.map((entry) => {
                    const activeCount = entry.activeInstances.length;
                    const isStarting = startingSlugs.has(entry.worker.slug);
                    const hasCurrentTab = entry.activeInstances.some((i) => i.agentId === agentId);

                    return (
                      <WorkerRow
                        key={entry.worker.slug}
                        theme={theme}
                        name={entry.worker.name}
                        subtitle={formatRowSubtitle(entry, isStarting, hasCurrentTab, t)}
                        activeCount={activeCount}
                        statusTone={getWorkerStatusTone(entry.activeInstances)}
                        selected={hasCurrentTab}
                        disabled={isStarting}
                        accessibilityLabel={
                          activeCount > 0
                            ? t("composerPill.switchTo", { name: entry.worker.name })
                            : t("composerPill.startWorker", { name: entry.worker.name })
                        }
                        onPress={() =>
                          activeCount > 0
                            ? switchToAgentTab(entry.activeInstances[0].agentId)
                            : void handleStartIdleWorker(entry.worker.slug)
                        }
                        trailing={
                          isStarting ? (
                            <ActivityIndicator size="small" color={theme.colors.accent} />
                          ) : activeCount > 0 ? (
                            <Icon
                              name="ChevronRight"
                              size={14}
                              color={theme.colors.foregroundMuted}
                            />
                          ) : (
                            <PillBadge
                              theme={theme}
                              label={t("common.start")}
                              icon="Play"
                              iconColor={theme.colors.foreground}
                              textColor={theme.colors.foreground}
                              backgroundColor={theme.colors.surface0}
                              borderColor={theme.colors.border}
                            />
                          )
                        }
                      >
                        {activeCount > 1 ? (
                          <ActiveInstancesList
                            instances={entry.activeInstances}
                            theme={theme}
                            t={t}
                            workerName={entry.worker.name}
                            currentAgentId={agentId}
                            layout="list"
                            onFocus={switchToAgentTab}
                          />
                        ) : null}
                      </WorkerRow>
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

  const WorkforceSwitcherPopover = withFactorySyncHub(syncHub, WorkforceSwitcherPopoverBase);

  function WorkforceComposerPillBase({ workspaceId, openPopover }: PluginComposerPillItemProps) {
    const { t } = useFactoryTranslation();
    const workforceQuery = useWorkspaceWorkforceQuery(workspaceId);
    const assigned = workforceQuery.data?.assigned ?? EMPTY_ASSIGNED;

    if (assigned.length === 0 && !workforceQuery.data?.parseError) return null;

    const activeCount = countActiveInstances(assigned);
    return (
      <ComposerPill
        icon="Factory"
        label={
          activeCount > 0
            ? t("composerPill.labelWithCount", { count: activeCount })
            : t("nav.workers")
        }
        title={t("nav.factory")}
        onPress={() => openPopover(WorkforceSwitcherPopover)}
      />
    );
  }

  return withFactorySyncHub(syncHub, WorkforceComposerPillBase);
}

const styles = StyleSheet.create({
  popoverCompact: { width: "100%", maxHeight: 520 },
  popoverWide: { width: 360, maxHeight: 480 },
  scrollContent: { gap: 14 },
  scrollContentCompact: { padding: 14 },
  scrollContentWide: { padding: 16 },
  headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  headerTitleRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  headerTitle: { fontSize: 15, fontWeight: "600" },
  manageButton: { flexDirection: "row", alignItems: "center", gap: 4 },
  manageText: { fontSize: 12 },
  sectionBlock: { gap: 6 },
  sectionLabel: { fontSize: 11, fontWeight: "600" },
  teamsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});
