import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  resolveEngineerModelSummary,
  useAgentProfiles,
  useWorkspaceEngineerActions,
  useWorkspaceTeam,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import {
  ActiveInstancesList,
  countActiveInstances,
  getEngineerStatusTone,
  GuildTagBadge,
  PillBadge,
  QuickMessageBar,
  StatusDot,
  TeamButton,
  TeamEmptyCard,
  TeamErrorBanner,
  TeamIconButton,
  TeamLoadingBox,
} from "./team-ui";

type TeamPanelTarget = { kind: "engineer" | "guild"; slug: string };

const EMPTY_ASSIGNED: readonly never[] = [];
const EMPTY_GUILDS: readonly never[] = [];

export function TeamWorkspacePanel({
  host,
  theme,
  layout,
  workspaceId,
  openScreen,
}: PluginWorkspacePanelProps) {
  const { t } = useTeamTranslation();
  const toast = useToast();
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const teamQuery = useWorkspaceTeam(workspaceId);
  const assigned = teamQuery.data?.assigned ?? EMPTY_ASSIGNED;
  const guilds = teamQuery.data?.guilds ?? EMPTY_GUILDS;
  const hasProfileEngineer = assigned.some((e) => e.engineer.modelConfigMode === "profile");
  const profilesQuery = useAgentProfiles(hasProfileEngineer, host.id);
  const actions = useWorkspaceEngineerActions(workspaceId, workspaceLayout, { toast, t });

  const [selectedTarget, setSelectedTarget] = useState<TeamPanelTarget | null>(null);
  const projectPath = teamQuery.data?.projectPath ?? null;
  const projectName = teamQuery.data?.projectName ?? null;
  const parseError = teamQuery.data?.parseError ?? null;

  useEffect(() => {
    setSelectedTarget(null);
  }, [workspaceId]);

  const effectiveTarget: TeamPanelTarget | null =
    selectedTarget &&
    (selectedTarget.kind === "engineer"
      ? assigned.some((e) => e.engineer.slug === selectedTarget.slug)
      : guilds.some((g) => g.slug === selectedTarget.slug))
      ? selectedTarget
      : assigned.length > 0
        ? { kind: "engineer", slug: assigned[0].engineer.slug }
        : null;

  function openProjectSettings() {
    openScreen({
      screenId: "engineering-team",
      params: projectPath
        ? { tab: "projects", projectPath, requestId: String(Date.now()) }
        : { tab: "projects" },
    });
  }

  function handleDispatchMessage(cleanMessage: string): Promise<boolean> {
    if (!effectiveTarget) return Promise.resolve(false);
    return effectiveTarget.kind === "guild"
      ? actions.handleSendGuildMessage(effectiveTarget.slug, cleanMessage, {
          warnOnEmpty: true,
          showWarningsWithDeliveries: true,
        })
      : actions.handleMessageEngineer(effectiveTarget.slug, cleanMessage);
  }

  const isSelectedGuild = effectiveTarget?.kind === "guild";
  const targets = [
    ...assigned.map((e) => ({
      target: { kind: "engineer" as const, slug: e.engineer.slug },
      label: `@${e.engineer.slug}`,
    })),
    ...guilds.map((g) => ({
      target: { kind: "guild" as const, slug: g.slug },
      label: `@${g.slug} (${g.activeCount})`,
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
              <Icon name="Users" size={18} color={theme.colors.accent} />
              <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                {t("nav.engineeringTeam")}
              </Text>
            </View>
            <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
              {projectName ? `${projectName} · ` : ""}
              {t("common.engineerCount", { count: assigned.length })} ·{" "}
              {t("common.activeCount", { count: countActiveInstances(assigned) })}
            </Text>
          </View>

          <View style={styles.inlineRow}>
            <TeamIconButton
              icon="RefreshCw"
              theme={theme}
              accessibilityLabel={t("workspacePanel.refreshTeam")}
              onPress={() => void teamQuery.refetch()}
            />
            <TeamButton
              theme={theme}
              variant="surface"
              size="sm"
              icon="Settings"
              label={t("workspacePanel.configureProjectTeam")}
              onPress={openProjectSettings}
              style={layout.compact ? styles.flexOne : undefined}
            />
          </View>
        </View>

        {parseError ? (
          <TeamErrorBanner
            theme={theme}
            title={t("common.malformedConfig")}
            message={parseError}
            icon="AlertTriangle"
          />
        ) : null}

        {teamQuery.isLoading ? (
          <TeamLoadingBox theme={theme} label={t("common.loadingWorkspaceTeam")} />
        ) : assigned.length === 0 ? (
          <TeamEmptyCard
            theme={theme}
            icon="Users"
            title={t("workspacePanel.emptyTitle")}
            hint={t("workspacePanel.emptyHint")}
            actionLabel={t("workspacePanel.configureProjectTeam")}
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
                        icon={target.kind === "guild" ? "Tag" : undefined}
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
                        isSelectedGuild
                          ? "workspacePanel.notifyTarget"
                          : "workspacePanel.startTarget",
                        { slug: effectiveTarget.slug },
                      )
                    : t("workspacePanel.selectTarget")
                }
                requireMessage={isSelectedGuild}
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
                {t("workspacePanel.assignedEngineers")}
              </Text>

              {assigned.map((entry) => {
                const activeCount = entry.activeInstances.length;
                const isPending = actions.pendingSlug === entry.engineer.slug;
                const modelSummary = resolveEngineerModelSummary(
                  entry.engineer,
                  profilesQuery.data,
                  t,
                );

                return (
                  <View
                    key={entry.engineer.slug}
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
                            tone={getEngineerStatusTone(entry.activeInstances)}
                          />
                          <Text style={[styles.engineerName, { color: theme.colors.foreground }]}>
                            {entry.engineer.name}
                          </Text>
                          <Text style={[styles.engineerSlug, { color: theme.colors.accent }]}>
                            @{entry.engineer.slug}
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
                            <TeamButton
                              theme={theme}
                              variant="primary"
                              size="sm"
                              label={t("workspacePanel.focus")}
                              trailingIcon="ChevronRight"
                              onPress={() =>
                                actions.focusAgentTab(entry.activeInstances[0].agentId)
                              }
                            />
                            <TeamButton
                              theme={theme}
                              variant="secondary"
                              size="sm"
                              icon="Plus"
                              label={t("workspacePanel.startAnother")}
                              loading={isPending}
                              onPress={() =>
                                void actions.handleStartEngineer(entry.engineer.slug, true)
                              }
                            />
                          </>
                        ) : (
                          <TeamButton
                            theme={theme}
                            variant="primary"
                            size="sm"
                            icon="UserCheck"
                            label={t("common.start")}
                            loading={isPending}
                            onPress={() =>
                              void actions.handleStartEngineer(entry.engineer.slug, false)
                            }
                          />
                        )}
                      </View>
                    </View>

                    {entry.engineer.guilds.length > 0 ? (
                      <View style={styles.wrapRow}>
                        {entry.engineer.guilds.map((guild) => (
                          <GuildTagBadge key={guild} theme={theme} label={guild} />
                        ))}
                      </View>
                    ) : null}

                    {entry.engineer.goal ? (
                      <Text
                        numberOfLines={2}
                        style={[styles.goalText, { color: theme.colors.foregroundMuted }]}
                      >
                        {entry.engineer.goal}
                      </Text>
                    ) : null}

                    {activeCount > 1 ? (
                      <ActiveInstancesList
                        instances={entry.activeInstances}
                        theme={theme}
                        t={t}
                        engineerName={entry.engineer.name}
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
  engineerName: { fontSize: 14, fontWeight: "600" },
  engineerSlug: { fontSize: 12, fontWeight: "500" },
  goalText: { fontSize: 12, lineHeight: 17 },
});
