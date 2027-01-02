import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  ActiveInstancesList,
  countActiveInstances,
  FactoryButton,
  FactoryEmptyCard,
  FactoryErrorBanner,
  FactoryIconButton,
  FactoryLoadingBox,
  getWorkerStatusTone,
  PillBadge,
  QuickMessageBar,
  StatusDot,
  TeamTagBadge,
} from "./factory-ui";
import {
  resolveWorkerModelSummary,
  useAgentProfiles,
  useWorkspaceWorkerActions,
  useWorkspaceWorkforceQuery,
} from "./host-data";
import { useFactoryTranslation } from "./i18n";

type FactoryPanelTarget = { kind: "worker" | "team"; slug: string };

const EMPTY_ASSIGNED: readonly never[] = [];
const EMPTY_TEAMS: readonly never[] = [];

export function FactoryWorkspacePanel({
  host,
  theme,
  layout,
  workspaceId,
  openScreen,
}: PluginWorkspacePanelProps) {
  const { t } = useFactoryTranslation();
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const workforceQuery = useWorkspaceWorkforceQuery(workspaceId);
  const assigned = workforceQuery.data?.assigned ?? EMPTY_ASSIGNED;
  const teams = workforceQuery.data?.teams ?? EMPTY_TEAMS;
  const hasProfileWorker = assigned.some((e) => e.worker.modelConfigMode === "profile");
  const profilesQuery = useAgentProfiles(hasProfileWorker, host.id);
  const actions = useWorkspaceWorkerActions(workspaceId, workspaceLayout, { toast, t });

  const [selectedTarget, setSelectedTarget] = useState<FactoryPanelTarget | null>(null);
  const projectPath = workforceQuery.data?.projectPath ?? null;
  const projectName = workforceQuery.data?.projectName ?? null;
  const parseError = workforceQuery.data?.parseError ?? null;

  useEffect(() => {
    setSelectedTarget(null);
  }, [workspaceId]);

  const effectiveTarget: FactoryPanelTarget | null =
    selectedTarget &&
    (selectedTarget.kind === "worker"
      ? assigned.some((e) => e.worker.slug === selectedTarget.slug)
      : teams.some((team) => team.slug === selectedTarget.slug))
      ? selectedTarget
      : assigned.length > 0
        ? { kind: "worker", slug: assigned[0].worker.slug }
        : null;

  function openProjectSettings() {
    openScreen({
      screenId: "factory",
      params: projectPath
        ? { tab: "projects", projectPath, requestId: String(Date.now()) }
        : { tab: "projects" },
    });
  }

  function handleDispatchMessage(cleanMessage: string): Promise<boolean> {
    if (!effectiveTarget) return Promise.resolve(false);
    return effectiveTarget.kind === "team"
      ? actions.handleSendTeamMessage(effectiveTarget.slug, cleanMessage, {
          warnOnEmpty: true,
          showWarningsWithDeliveries: true,
        })
      : actions.handleMessageWorker(effectiveTarget.slug, cleanMessage);
  }

  const isSelectedTeam = effectiveTarget?.kind === "team";
  const targets = [
    ...assigned.map((e) => ({
      target: { kind: "worker" as const, slug: e.worker.slug },
      label: `@${e.worker.slug}`,
    })),
    ...teams.map((team) => ({
      target: { kind: "team" as const, slug: team.slug },
      label: `@${team.slug} (${team.activeCount})`,
    })),
  ];

  return (
    <View style={[styles.flexOne, { backgroundColor: theme.colors.surface0 }]}>
      <ScrollView
        style={styles.flexOne}
        contentContainerStyle={[
          styles.scrollContent,
          layout.compact ? styles.scrollContentCompact : styles.scrollContentWide,
        ]}
      >
        <View style={[styles.headerRow, layout.compact ? styles.columnStretch : styles.rowCenter]}>
          <View style={styles.headerTitleCol}>
            <View style={styles.inlineRow}>
              <Icon name="Factory" size={18} color={theme.colors.accent} />
              <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                {t("nav.factory")}
              </Text>
            </View>
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              {projectName ? `${projectName} · ` : ""}
              {t("common.workerCount", { count: assigned.length })} ·{" "}
              {t("common.activeCount", { count: countActiveInstances(assigned) })}
            </Text>
          </View>

          <View style={styles.inlineRow}>
            <FactoryIconButton
              icon="RefreshCw"
              theme={theme}
              accessibilityLabel={t("workspacePanel.refreshWorkforce")}
              onPress={() => void workforceQuery.refetch()}
            />
            <FactoryButton
              theme={theme}
              variant="surface"
              size="sm"
              icon="Settings"
              label={t("workspacePanel.configureProjectWorkforce")}
              onPress={openProjectSettings}
              style={layout.compact ? styles.flexOne : undefined}
            />
          </View>
        </View>

        {parseError ? (
          <FactoryErrorBanner
            theme={theme}
            title={t("common.malformedConfig")}
            message={parseError}
            icon="AlertTriangle"
          />
        ) : null}

        {workforceQuery.isLoading ? (
          <FactoryLoadingBox theme={theme} label={t("common.loadingWorkspaceWorkforce")} />
        ) : assigned.length === 0 ? (
          <FactoryEmptyCard
            theme={theme}
            icon="Factory"
            title={t("workspacePanel.emptyTitle")}
            hint={t("workspacePanel.emptyHint")}
            actionLabel={t("workspacePanel.configureProjectWorkforce")}
            actionIcon="Settings"
            actionVariant="primary"
            onAction={openProjectSettings}
          />
        ) : (
          <>
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.compactRow}>
                <Icon name="MessageSquare" size={14} color={theme.colors.accent} />
                <Text style={[styles.cardTitle, { color: theme.colors.foreground }]}>
                  {t("workspacePanel.quickMessage")}
                </Text>
              </View>

              <View style={styles.wrapRow}>
                {targets.map(({ target, label }) => {
                  const selected =
                    effectiveTarget?.kind === target.kind && effectiveTarget.slug === target.slug;
                  return (
                    <Pressable
                      key={`target-${target.kind}-${target.slug}`}
                      accessibilityRole="button"
                      onPress={() => setSelectedTarget(target)}
                    >
                      <PillBadge
                        theme={theme}
                        label={label}
                        icon={target.kind === "team" ? "Tag" : undefined}
                        iconColor={
                          selected ? theme.colors.accentForeground : theme.colors.foregroundMuted
                        }
                        textColor={
                          selected ? theme.colors.accentForeground : theme.colors.foreground
                        }
                        backgroundColor={selected ? theme.colors.accent : theme.colors.surface0}
                        borderColor={selected ? theme.colors.accent : theme.colors.border}
                      />
                    </Pressable>
                  );
                })}
              </View>

              <QuickMessageBar
                theme={theme}
                placeholder={
                  effectiveTarget
                    ? t("workspacePanel.messagePlaceholder", { slug: effectiveTarget.slug })
                    : t("workspacePanel.selectTargetPlaceholder")
                }
                submitLabel={
                  effectiveTarget
                    ? t("workspacePanel.sendTo", { slug: effectiveTarget.slug })
                    : t("workspacePanel.send")
                }
                emptySubmitLabel={
                  effectiveTarget
                    ? t(
                        isSelectedTeam
                          ? "workspacePanel.notifyTarget"
                          : "workspacePanel.startTarget",
                        { slug: effectiveTarget.slug },
                      )
                    : t("workspacePanel.selectTarget")
                }
                requireMessage={isSelectedTeam}
                disabled={!effectiveTarget}
                busy={actions.isBusy}
                compact={layout.compact}
                alignEndOnWide
                inputSurface="surface0"
                resetKey={workspaceId}
                onSubmit={handleDispatchMessage}
              />
            </View>

            <View style={styles.rosterSection}>
              <Text style={[styles.sectionTitle, { color: theme.colors.foregroundMuted }]}>
                {t("workspacePanel.assignedWorkers")}
              </Text>

              {assigned.map((entry) => {
                const activeCount = entry.activeInstances.length;
                const isPending = actions.pendingSlug === entry.worker.slug;
                const modelSummary = resolveWorkerModelSummary(
                  entry.worker,
                  profilesQuery.data,
                  t,
                );

                return (
                  <View
                    key={entry.worker.slug}
                    style={[
                      styles.card,
                      { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
                    ]}
                  >
                    <View
                      style={[
                        styles.headerRow,
                        layout.compact ? styles.columnStretch : styles.rowCenter,
                      ]}
                    >
                      <View style={styles.identityCol}>
                        <View style={styles.inlineRow}>
                          <StatusDot
                            theme={theme}
                            tone={getWorkerStatusTone(entry.activeInstances)}
                          />
                          <Text style={[styles.workerName, { color: theme.colors.foreground }]}>
                            {entry.worker.name}
                          </Text>
                          <Text style={[styles.workerSlug, { color: theme.colors.accent }]}>
                            @{entry.worker.slug}
                          </Text>
                        </View>

                        <View style={styles.compactRow}>
                          {modelSummary.provider ? (
                            <ProviderIcon
                              provider={modelSummary.provider}
                              size={13}
                              color={theme.colors.foreground}
                            />
                          ) : null}
                          <Text
                            numberOfLines={1}
                            style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}
                          >
                            {modelSummary.label}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.compactRow}>
                        {activeCount > 0 ? (
                          <>
                            <FactoryButton
                              theme={theme}
                              variant="primary"
                              size="sm"
                              label={t("workspacePanel.focus")}
                              trailingIcon="ChevronRight"
                              onPress={() =>
                                actions.focusAgentTab(entry.activeInstances[0].agentId)
                              }
                            />
                            <FactoryButton
                              theme={theme}
                              variant="secondary"
                              size="sm"
                              icon="Plus"
                              label={t("workspacePanel.startAnother")}
                              loading={isPending}
                              onPress={() =>
                                void actions.handleStartWorker(entry.worker.slug, true)
                              }
                            />
                          </>
                        ) : (
                          <FactoryButton
                            theme={theme}
                            variant="primary"
                            size="sm"
                            icon="UserCheck"
                            label={t("common.start")}
                            loading={isPending}
                            onPress={() =>
                              void actions.handleStartWorker(entry.worker.slug, false)
                            }
                          />
                        )}
                      </View>
                    </View>

                    {entry.worker.teams.length > 0 ? (
                      <View style={styles.wrapRow}>
                        {entry.worker.teams.map((team) => (
                          <TeamTagBadge key={team} theme={theme} label={team} />
                        ))}
                      </View>
                    ) : null}

                    {entry.worker.goal ? (
                      <Text
                        numberOfLines={2}
                        style={[styles.goalText, { color: theme.colors.foregroundMuted }]}
                      >
                        {entry.worker.goal}
                      </Text>
                    ) : null}

                    {activeCount > 1 ? (
                      <ActiveInstancesList
                        instances={entry.activeInstances}
                        theme={theme}
                        t={t}
                        workerName={entry.worker.name}
                        layout="pills"
                        showHeader
                        onFocus={actions.focusAgentTab}
                      />
                    ) : null}
                  </View>
                );
              })}
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flexOne: { flex: 1 },
  scrollContent: { gap: 16 },
  scrollContentCompact: { padding: 14 },
  scrollContentWide: { padding: 20 },
  headerRow: { justifyContent: "space-between", gap: 10 },
  columnStretch: { flexDirection: "column", alignItems: "stretch" },
  rowCenter: { flexDirection: "row", alignItems: "center" },
  inlineRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  compactRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  wrapRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  headerTitleCol: { gap: 2 },
  headerTitle: { fontSize: 16, fontWeight: "600" },
  mutedText: { fontSize: 12 },
  card: { borderWidth: 1, borderRadius: 12, padding: 14, gap: 10 },
  cardTitle: { fontSize: 13, fontWeight: "600" },
  sectionTitle: { fontSize: 12, fontWeight: "600" },
  rosterSection: { gap: 10 },
  identityCol: { flex: 1, gap: 3 },
  workerName: { fontSize: 14, fontWeight: "600" },
  workerSlug: { fontSize: 12, fontWeight: "500" },
  goalText: { fontSize: 12, lineHeight: 17 },
});
