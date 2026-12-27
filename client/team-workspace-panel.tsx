import type { PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useWorkspaceLayout } from "@getpaseo/plugin/client";
import {
  Icon,
  ProviderIcon,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import {
  getErrorMessage,
  resolveEngineerModelSummary,
  useAgentProfiles,
  useMessageGuild,
  useStartOrMessageEngineer,
  useWorkspaceTeam,
} from "./host-data";
import { useTeamTranslation } from "./i18n";
import {
  countActiveInstances,
  focusAgentTabInWorkspace,
  formatInstanceLabel,
  getEngineerStatusTone,
  GuildTagBadge,
  QuickMessageBar,
  StatusDot,
  TeamErrorBanner,
  TeamLoadingBox,
} from "./team-ui";

type TeamPanelTarget =
  | { kind: "engineer"; slug: string }
  | { kind: "guild"; slug: string };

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
  const hasProfileEngineer = assigned.some(
    (entry) => entry.engineer.modelConfigMode === "profile",
  );
  const profilesQuery = useAgentProfiles(hasProfileEngineer, host.id);
  const startOrMessage = useStartOrMessageEngineer();
  const messageGuild = useMessageGuild();

  const [selectedTarget, setSelectedTarget] = useState<TeamPanelTarget | null>(null);
  const [pendingSlug, setPendingSlug] = useState<string | null>(null);

  const projectPath = teamQuery.data?.projectPath ?? null;
  const projectName = teamQuery.data?.projectName ?? null;
  const parseError = teamQuery.data?.parseError ?? null;

  // Reset target selection when the active workspace changes.
  useEffect(() => {
    setSelectedTarget(null);
    setPendingSlug(null);
  }, [workspaceId]);

  const effectiveTarget: TeamPanelTarget | null =
    selectedTarget !== null &&
    (selectedTarget.kind === "engineer"
      ? assigned.some((entry) => entry.engineer.slug === selectedTarget.slug)
      : guilds.some((guild) => guild.slug === selectedTarget.slug))
      ? selectedTarget
      : assigned.length > 0
        ? { kind: "engineer", slug: assigned[0].engineer.slug }
        : null;

  const totalActive = countActiveInstances(assigned);

  function openProjectSettings() {
    openScreen({
      screenId: "engineering-team",
      params: projectPath
        ? { tab: "projects", projectPath, requestId: String(Date.now()) }
        : { tab: "projects" },
    });
  }

  function openAgentTab(agentId: string) {
    try {
      focusAgentTabInWorkspace(workspaceLayout, agentId);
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
      openAgentTab(result.agentId);
    } catch (error) {
      toast.error(getErrorMessage(error));
    } finally {
      setPendingSlug(null);
    }
  }

  async function handleDispatchMessage(cleanMessage: string): Promise<boolean> {
    if (!effectiveTarget) return false;

    if (effectiveTarget.kind === "guild") {
      if (!cleanMessage) {
        toast.show(t("workspacePanel.enterGuildMessageWarning"), {
          variant: "warning",
        });
        return false;
      }
      try {
        const result = await messageGuild.mutateAsync({
          workspaceId,
          guild: effectiveTarget.slug,
          message: cleanMessage,
          source: "ui",
        });
        if (result.deliveries.length > 0) {
          toast.show(
            t("workspacePanel.notifiedGuildToast", {
              count: result.deliveries.length,
              guild: result.guild,
            }),
            { variant: "success" },
          );
        }
        if (result.warnings.length > 0) {
          toast.show(result.warnings[0], { variant: "warning" });
        }
        return true;
      } catch (error) {
        toast.error(getErrorMessage(error));
        return false;
      }
    }

    try {
      const result = await startOrMessage.mutateAsync({
        workspaceId,
        engineerSlug: effectiveTarget.slug,
        ...(cleanMessage ? { message: cleanMessage } : {}),
        source: "ui",
      });
      toast.show(
        result.action === "started"
          ? t("workspacePanel.startedToast", { name: result.engineerName })
          : t("workspacePanel.messagedToast", { name: result.engineerName }),
        { variant: "success" },
      );
      if (result.action === "started") {
        openAgentTab(result.agentId);
      }
      return true;
    } catch (error) {
      toast.error(getErrorMessage(error));
      return false;
    }
  }

  const isSelectedGuild = effectiveTarget?.kind === "guild";
  const quickMessageBusy = startOrMessage.isPending || messageGuild.isPending;

  return (
    <View style={[styles.screen, { backgroundColor: theme.colors.surface0 }]}>
      <ScrollView
        style={styles.scrollView}
        contentContainerStyle={[
          styles.scrollContent,
          layout.compact ? styles.scrollContentCompact : styles.scrollContentWide,
        ]}
      >
        <View
          style={[
            styles.headerRow,
            layout.compact ? styles.headerRowCompact : styles.headerRowWide,
          ]}
        >
          <View style={styles.headerTitleCol}>
            <View style={styles.headerTitleLine}>
              <Icon name="Users" size={18} color={theme.colors.accent} />
              <Text style={[styles.headerTitle, { color: theme.colors.foreground }]}>
                {t("nav.engineeringTeam")}
              </Text>
            </View>
            <Text style={[styles.headerSubtitle, { color: theme.colors.foregroundMuted }]}>
              {projectName ? `${projectName} · ` : ""}
              {t("common.engineerCount", { count: assigned.length })} ·{" "}
              {t("common.activeCount", { count: totalActive })}
            </Text>
          </View>

          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("workspacePanel.refreshTeam")}
              onPress={() => void teamQuery.refetch()}
              style={[
                styles.iconActionButton,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={openProjectSettings}
              style={[
                styles.configureButton,
                layout.compact ? styles.flexOne : null,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Icon name="Settings" size={14} color={theme.colors.foreground} />
              <Text style={[styles.configureText, { color: theme.colors.foreground }]}>
                {t("workspacePanel.configureProjectTeam")}
              </Text>
            </Pressable>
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
          <View
            style={[
              styles.emptyCard,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="Users" size={26} color={theme.colors.foregroundMuted} />
            <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
              {t("workspacePanel.emptyTitle")}
            </Text>
            <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
              {t("workspacePanel.emptyHint")}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={openProjectSettings}
              style={[
                styles.emptyCtaButton,
                { backgroundColor: theme.colors.accent },
              ]}
            >
              <Icon name="Settings" size={14} color={theme.colors.accentForeground} />
              <Text
                style={[styles.emptyCtaText, { color: theme.colors.accentForeground }]}
              >
                {t("workspacePanel.configureProjectTeam")}
              </Text>
            </Pressable>
          </View>
        ) : (
          <>
            <View
              style={[
                styles.quickBox,
                {
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.quickBoxHeader}>
                <Icon name="MessageSquare" size={14} color={theme.colors.accent} />
                <Text style={[styles.quickBoxTitle, { color: theme.colors.foreground }]}>
                  {t("workspacePanel.quickMessage")}
                </Text>
              </View>

              <View style={styles.targetsWrap}>
                {[
                  ...assigned.map((entry) => ({
                    target: { kind: "engineer" as const, slug: entry.engineer.slug },
                    label: `@${entry.engineer.slug}`,
                  })),
                  ...guilds.map((guild) => ({
                    target: { kind: "guild" as const, slug: guild.slug },
                    label: `@${guild.slug} (${guild.activeCount})`,
                  })),
                ].map(({ target, label }) => {
                  const selected =
                    effectiveTarget?.kind === target.kind &&
                    effectiveTarget.slug === target.slug;
                  return (
                    <Pressable
                      key={`target-${target.kind}-${target.slug}`}
                      accessibilityRole="button"
                      onPress={() => setSelectedTarget(target)}
                      style={[
                        styles.targetPill,
                        {
                          backgroundColor: selected
                            ? theme.colors.accent
                            : theme.colors.surface0,
                          borderColor: selected
                            ? theme.colors.accent
                            : theme.colors.border,
                        },
                      ]}
                    >
                      {target.kind === "guild" ? (
                        <Icon
                          name="Tag"
                          size={10}
                          color={
                            selected
                              ? theme.colors.accentForeground
                              : theme.colors.foregroundMuted
                          }
                        />
                      ) : null}
                      <Text
                        style={[
                          styles.targetPillText,
                          {
                            color: selected
                              ? theme.colors.accentForeground
                              : theme.colors.foreground,
                          },
                        ]}
                      >
                        {label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <QuickMessageBar
                theme={theme}
                placeholder={
                  effectiveTarget
                    ? t("workspacePanel.messagePlaceholder", {
                        slug: effectiveTarget.slug,
                      })
                    : t("workspacePanel.selectTargetPlaceholder")
                }
                submitLabel={
                  effectiveTarget
                    ? t("workspacePanel.sendTo", { slug: effectiveTarget.slug })
                    : t("workspacePanel.send")
                }
                emptySubmitLabel={
                  effectiveTarget
                    ? isSelectedGuild
                      ? t("workspacePanel.notifyTarget", {
                          slug: effectiveTarget.slug,
                        })
                      : t("workspacePanel.startTarget", {
                          slug: effectiveTarget.slug,
                        })
                    : t("workspacePanel.selectTarget")
                }
                requireMessage={isSelectedGuild}
                disabled={!effectiveTarget}
                busy={quickMessageBusy}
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
                const isPending = pendingSlug === entry.engineer.slug;
                const modelSummary = resolveEngineerModelSummary(
                  entry.engineer,
                  profilesQuery.data,
                  t,
                );

                return (
                  <View
                    key={entry.engineer.slug}
                    style={[
                      styles.engineerCard,
                      {
                        backgroundColor: theme.colors.surface1,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View
                      style={[
                        styles.engineerCardTop,
                        layout.compact ? styles.columnStretch : styles.rowCenterBetween,
                      ]}
                    >
                      <View style={styles.engineerIdentityCol}>
                        <View style={styles.engineerNameLine}>
                          <StatusDot
                            theme={theme}
                            tone={getEngineerStatusTone(entry.activeInstances)}
                          />
                          <Text
                            style={[
                              styles.engineerName,
                              { color: theme.colors.foreground },
                            ]}
                          >
                            {entry.engineer.name}
                          </Text>
                          <Text
                            style={[styles.engineerSlug, { color: theme.colors.accent }]}
                          >
                            @{entry.engineer.slug}
                          </Text>
                        </View>

                        <View style={styles.modelLine}>
                          {modelSummary.provider ? (
                            <ProviderIcon
                              provider={modelSummary.provider}
                              size={13}
                              color={theme.colors.foreground}
                            />
                          ) : null}
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.modelLabel,
                              { color: theme.colors.foregroundMuted },
                            ]}
                          >
                            {modelSummary.label}
                          </Text>
                        </View>
                      </View>

                      <View style={styles.cardActionsRow}>
                        {activeCount > 0 ? (
                          <>
                            <Pressable
                              accessibilityRole="button"
                              onPress={() =>
                                openAgentTab(entry.activeInstances[0].agentId)
                              }
                              style={[
                                styles.focusPrimaryButton,
                                { backgroundColor: theme.colors.accent },
                              ]}
                            >
                              <Text
                                style={[
                                  styles.primaryButtonText,
                                  { color: theme.colors.accentForeground },
                                ]}
                              >
                                {t("workspacePanel.focus")}
                              </Text>
                              <Icon
                                name="ChevronRight"
                                size={12}
                                color={theme.colors.accentForeground}
                              />
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={isPending}
                              onPress={() =>
                                void handleStartEngineer(entry.engineer.slug, true)
                              }
                              style={[
                                styles.startAnotherButton,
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
                                  size={12}
                                  color={theme.colors.foreground}
                                />
                              )}
                              <Text
                                style={[
                                  styles.secondaryButtonText,
                                  { color: theme.colors.foreground },
                                ]}
                              >
                                {t("workspacePanel.startAnother")}
                              </Text>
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
                              styles.startPrimaryButton,
                              { backgroundColor: theme.colors.accent },
                            ]}
                          >
                            {isPending ? (
                              <ActivityIndicator
                                size="small"
                                color={theme.colors.accentForeground}
                              />
                            ) : (
                              <Icon
                                name="UserCheck"
                                size={13}
                                color={theme.colors.accentForeground}
                              />
                            )}
                            <Text
                              style={[
                                styles.primaryButtonText,
                                { color: theme.colors.accentForeground },
                              ]}
                            >
                              {t("common.start")}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    </View>

                    {entry.engineer.guilds.length > 0 ? (
                      <View style={styles.badgesWrap}>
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

                    {entry.projectInstructions ? (
                      <View
                        style={[
                          styles.instructionsBox,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.instructionsLabel,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("project.projectInstructions")}
                        </Text>
                        <Text
                          numberOfLines={3}
                          style={[
                            styles.instructionsBody,
                            { color: theme.colors.foreground },
                          ]}
                        >
                          {entry.projectInstructions}
                        </Text>
                      </View>
                    ) : null}

                    {entry.activeInstances.length > 1 ? (
                      <View style={styles.activeTabsSection}>
                        <Text
                          style={[
                            styles.activeTabsLabel,
                            { color: theme.colors.foregroundMuted },
                          ]}
                        >
                          {t("workspacePanel.activeTabsCount", {
                            count: entry.activeInstances.length,
                          })}
                        </Text>
                        <View style={styles.badgesWrap}>
                          {entry.activeInstances.map((inst, idx) => (
                            <Pressable
                              key={inst.agentId}
                              accessibilityRole="button"
                              onPress={() => openAgentTab(inst.agentId)}
                              style={[
                                styles.activeTabPill,
                                {
                                  backgroundColor: theme.colors.surface0,
                                  borderColor: theme.colors.border,
                                },
                              ]}
                            >
                              <StatusDot
                                theme={theme}
                                size={6}
                                tone={inst.status === "running" ? "running" : "active"}
                              />
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.activeTabTitle,
                                  { color: theme.colors.foreground },
                                ]}
                              >
                                {formatInstanceLabel(
                                  entry.engineer.name,
                                  inst,
                                  idx,
                                  entry.activeInstances,
                                )}
                              </Text>
                              <Icon
                                name="ChevronRight"
                                size={11}
                                color={theme.colors.foregroundMuted}
                              />
                            </Pressable>
                          ))}
                        </View>
                      </View>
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
  screen: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    gap: 16,
  },
  scrollContentCompact: {
    padding: 14,
  },
  scrollContentWide: {
    padding: 20,
  },
  flexOne: {
    flex: 1,
  },
  headerRow: {
    justifyContent: "space-between",
    gap: 10,
  },
  headerRowCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  headerRowWide: {
    flexDirection: "row",
    alignItems: "center",
  },
  headerTitleCol: {
    gap: 2,
  },
  headerTitleLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  headerSubtitle: {
    fontSize: 12,
  },
  headerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  iconActionButton: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
  },
  configureButton: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  configureText: {
    fontSize: 12,
    fontWeight: "600",
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 24,
    alignItems: "center",
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 13,
    textAlign: "center",
    maxWidth: 360,
  },
  emptyCtaButton: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  emptyCtaText: {
    fontSize: 13,
    fontWeight: "600",
  },
  quickBox: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 10,
  },
  quickBoxHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  quickBoxTitle: {
    fontSize: 13,
    fontWeight: "600",
  },
  targetsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  targetPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  targetPillText: {
    fontSize: 12,
    fontWeight: "500",
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  rosterSection: {
    gap: 10,
  },
  engineerCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    gap: 10,
  },
  engineerCardTop: {
    justifyContent: "space-between",
    gap: 10,
  },
  columnStretch: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  rowCenterBetween: {
    flexDirection: "row",
    alignItems: "center",
  },
  engineerIdentityCol: {
    flex: 1,
    gap: 3,
  },
  engineerNameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  engineerName: {
    fontSize: 14,
    fontWeight: "600",
  },
  engineerSlug: {
    fontSize: 12,
    fontWeight: "500",
  },
  modelLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  modelLabel: {
    fontSize: 12,
  },
  cardActionsRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  focusPrimaryButton: {
    borderRadius: 7,
    paddingHorizontal: 11,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  startPrimaryButton: {
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  startAnotherButton: {
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 10,
    paddingVertical: 7,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  primaryButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  secondaryButtonText: {
    fontSize: 12,
    fontWeight: "500",
  },
  badgesWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  goalText: {
    fontSize: 12,
    lineHeight: 17,
  },
  instructionsBox: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    gap: 2,
  },
  instructionsLabel: {
    fontSize: 10,
    fontWeight: "600",
  },
  instructionsBody: {
    fontSize: 12,
  },
  activeTabsSection: {
    gap: 6,
  },
  activeTabsLabel: {
    fontSize: 11,
    fontWeight: "600",
  },
  activeTabPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 7,
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  activeTabTitle: {
    fontSize: 12,
  },
});
