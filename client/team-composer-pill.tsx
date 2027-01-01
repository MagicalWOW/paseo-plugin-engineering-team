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
import { type TeamTranslator, useTeamTranslation } from "./i18n";
import {
  ActiveInstancesList,
  countActiveInstances,
  EngineerTeamRow,
  focusAgentTabInWorkspace,
  formatActiveInstanceStatus,
  getEngineerStatusTone,
  GuildChip,
  PillBadge,
  TeamEmptyCard,
  TeamErrorBanner,
  TeamLoadingBox,
} from "./team-ui";

export { formatActiveInstanceStatus };

const EMPTY_ASSIGNED: readonly WorkspaceEngineerEntry[] = [];
const EMPTY_GUILDS: readonly GuildSummary[] = [];

export function filterEngineersByGuild(
  assigned: readonly WorkspaceEngineerEntry[],
  selectedGuildSlug: string | null,
): WorkspaceEngineerEntry[] {
  if (!selectedGuildSlug) return [...assigned];
  return assigned.filter((entry) =>
    engineerGuildSlugs(entry.engineer).includes(selectedGuildSlug),
  );
}

export function reconcileSelectedGuild(
  guilds: readonly GuildSummary[],
  selectedGuildSlug: string | null,
): string | null {
  return selectedGuildSlug && guilds.some((g) => g.slug === selectedGuildSlug)
    ? selectedGuildSlug
    : null;
}

function formatRowSubtitle(
  entry: WorkspaceEngineerEntry,
  isStarting: boolean,
  hasCurrentTab: boolean,
  t: TeamTranslator,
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
  return `@${entry.engineer.slug} · ${status}`;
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
    const selectedGuild = effectiveGuildSlug
      ? (guilds.find((g) => g.slug === effectiveGuildSlug) ?? null)
      : null;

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

    async function handleStartIdleEngineer(slug: string) {
      if (startingSlugsRef.current.has(slug)) return;
      const targetWs = workspaceId;
      startingSlugsRef.current.add(slug);
      setStartingSlugs(new Set(startingSlugsRef.current));
      setActionError(null);

      try {
        const result = await startOrMessage.mutateAsync({
          workspaceId: targetWs,
          engineerSlug: slug,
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
              message={t("composerPill.refreshError", { error: getErrorMessage(teamQuery.error) })}
              icon="AlertTriangle"
              actionLabel={t("common.retry")}
              onAction={() => void teamQuery.refetch()}
            />
          ) : null}

          {actionError ? (
            <TeamErrorBanner theme={theme} message={actionError} icon="AlertTriangle" />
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
            <TeamEmptyCard
              theme={theme}
              compact
              icon="Users"
              title={t("common.noEngineersAssignedToProject")}
              actionLabel={t("common.manageProjectTeam")}
              actionIcon="Settings"
              onAction={openProjectSettings}
            />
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
                          accessibilityLabel={t("composerPill.filterByGuild", { name: guild.name })}
                          onSelect={() => setSelectedGuildSlug(isSelected ? null : guild.slug)}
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
                  <TeamEmptyCard
                    theme={theme}
                    compact
                    title={t("composerPill.noEngineersInGuild")}
                    actionLabel={t("composerPill.showAllEngineers")}
                    onAction={() => setSelectedGuildSlug(null)}
                  />
                ) : (
                  filteredEngineers.map((entry) => {
                    const activeCount = entry.activeInstances.length;
                    const isStarting = startingSlugs.has(entry.engineer.slug);
                    const hasCurrentTab = entry.activeInstances.some((i) => i.agentId === agentId);

                    return (
                      <EngineerTeamRow
                        key={entry.engineer.slug}
                        theme={theme}
                        name={entry.engineer.name}
                        subtitle={formatRowSubtitle(entry, isStarting, hasCurrentTab, t)}
                        activeCount={activeCount}
                        statusTone={getEngineerStatusTone(entry.activeInstances)}
                        selected={hasCurrentTab}
                        disabled={isStarting}
                        accessibilityLabel={
                          activeCount > 0
                            ? t("composerPill.switchTo", { name: entry.engineer.name })
                            : t("composerPill.startEngineer", { name: entry.engineer.name })
                        }
                        onPress={() =>
                          activeCount > 0
                            ? switchToAgentTab(entry.activeInstances[0].agentId)
                            : void handleStartIdleEngineer(entry.engineer.slug)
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
                            engineerName={entry.engineer.name}
                            currentAgentId={agentId}
                            layout="list"
                            onFocus={switchToAgentTab}
                          />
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

  const TeamSwitcherPopover = withTeamSyncHub(syncHub, TeamSwitcherPopoverBase);

  function TeamComposerPillBase({ workspaceId, openPopover }: PluginComposerPillItemProps) {
    const { t } = useTeamTranslation();
    const teamQuery = useWorkspaceTeam(workspaceId);
    const assigned = teamQuery.data?.assigned ?? EMPTY_ASSIGNED;

    if (assigned.length === 0 && !teamQuery.data?.parseError) return null;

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
  guildsWrap: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
});
