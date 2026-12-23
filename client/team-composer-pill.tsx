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
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  type TeamSyncHub,
  useMessageGuild,
  useStartOrMessageEngineer,
  useWorkspaceTeam,
  withTeamSyncHub,
} from "./host-data";
import { EngineerTeamRow, GuildChip, QuickMessageBar } from "./team-ui";

type TargetSelection =
  | { kind: "engineer"; slug: string; label: string }
  | { kind: "guild"; slug: string; label: string };

interface LastDeliveredTab {
  agentId: string;
  label: string;
}

export function createTeamComposerPill(
  client: PluginClientContext,
  syncHub: TeamSyncHub,
) {
  function TeamQuickMessagePopoverBase({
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
    const messageGuild = useMessageGuild();

    const assigned = teamQuery.data?.assigned ?? [];
    const guilds = teamQuery.data?.guilds ?? [];
    const projectPath = teamQuery.data?.projectPath ?? null;

    const [selected, setSelected] = useState<TargetSelection | null>(null);
    const [lastDelivered, setLastDelivered] = useState<LastDeliveredTab | null>(null);

    // Reset transient selection state when switching workspaces.
    useEffect(() => {
      setSelected(null);
      setLastDelivered(null);
    }, [workspaceId]);

    // Reconcile selection when engineers or guilds are added, renamed, unassigned, or deleted.
    useEffect(() => {
      if (selected) {
        if (selected.kind === "engineer") {
          const matched = assigned.find(
            (entry) => entry.engineer.slug === selected.slug,
          );
          if (matched) {
            if (matched.engineer.name !== selected.label) {
              setSelected({
                kind: "engineer",
                slug: matched.engineer.slug,
                label: matched.engineer.name,
              });
            }
            return;
          }
        } else {
          const matchedGuild = guilds.find((guild) => guild.slug === selected.slug);
          if (matchedGuild) {
            if (matchedGuild.name !== selected.label) {
              setSelected({
                kind: "guild",
                slug: matchedGuild.slug,
                label: matchedGuild.name,
              });
            }
            return;
          }
        }
      }

      if (assigned.length > 0) {
        const first = assigned[0];
        setSelected({
          kind: "engineer",
          slug: first.engineer.slug,
          label: first.engineer.name,
        });
      } else if (selected !== null) {
        setSelected(null);
      }
    }, [assigned, guilds, selected]);

    function insertMentionIntoComposer(handle: string) {
      const targetComposer = client.composers({ agentId })[0];
      if (targetComposer) {
        targetComposer.insertText(`@${handle} `);
        close();
        void targetComposer.focus().catch(() => {});
      } else {
        toast.show(`Could not access composer for @${handle}`, { variant: "warning" });
      }
    }

    function openEngineerTab(targetAgentId: string) {
      try {
        workspaceLayout.open({
          panelId: "paseo/agent",
          params: { agentId: targetAgentId },
        });
        close();
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(msg);
      }
    }

    async function handleSend(cleanMessage: string): Promise<boolean> {
      if (!selected) return false;

      if (selected.kind === "guild") {
        if (!cleanMessage) {
          toast.show("Enter a message to notify active Engineers in this guild.", {
            variant: "warning",
          });
          return false;
        }
        try {
          const result = await messageGuild.mutateAsync({
            workspaceId,
            guild: selected.slug,
            message: cleanMessage,
            fromAgentId: agentId,
            source: "ui",
          });
          if (result.deliveries.length > 0) {
            toast.show(
              `Notified ${result.deliveries.length} Engineer${result.deliveries.length === 1 ? "" : "s"} in ${selected.label}`,
              { variant: "success" },
            );
            setLastDelivered({
              agentId: result.deliveries[0].agentId,
              label: result.deliveries[0].engineerName,
            });
          } else if (result.warnings.length > 0) {
            toast.show(result.warnings[0], { variant: "warning" });
          }
          return true;
        } catch (error) {
          toast.error(error instanceof Error ? error.message : String(error));
          return false;
        }
      }

      try {
        const result = await startOrMessage.mutateAsync({
          workspaceId,
          engineerSlug: selected.slug,
          ...(cleanMessage ? { message: cleanMessage } : {}),
          fromAgentId: agentId,
          source: "ui",
        });
        setLastDelivered({
          agentId: result.agentId,
          label: result.engineerName,
        });
        toast.show(
          result.action === "started"
            ? `Started ${result.engineerName}`
            : `Messaged ${result.engineerName}`,
          { variant: "success" },
        );
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return false;
      }
    }

    const busy = startOrMessage.isPending || messageGuild.isPending;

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
              onPress={() => {
                close();
                openScreen({
                  screenId: "engineering-team",
                  params: projectPath
                    ? { tab: "projects", projectPath, requestId: String(Date.now()) }
                    : { tab: "projects" },
                });
              }}
              style={styles.manageButton}
            >
              <Icon name="Settings" size={13} color={theme.colors.foregroundMuted} />
              <Text style={[styles.manageText, { color: theme.colors.foregroundMuted }]}>
                Manage
              </Text>
            </Pressable>
          </View>

          {lastDelivered ? (
            <View
              style={[
                styles.deliveredBanner,
                {
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.statusSuccess,
                },
              ]}
            >
              <Text
                numberOfLines={1}
                style={[styles.deliveredText, { color: theme.colors.foreground }]}
              >
                Delivered to {lastDelivered.label}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => openEngineerTab(lastDelivered.agentId)}
                style={[
                  styles.openTabButton,
                  { backgroundColor: theme.colors.accent },
                ]}
              >
                <Text
                  style={[
                    styles.openTabText,
                    { color: theme.colors.accentForeground },
                  ]}
                >
                  Open tab
                </Text>
                <Icon
                  name="ChevronRight"
                  size={12}
                  color={theme.colors.accentForeground}
                />
              </Pressable>
            </View>
          ) : null}

          <View style={styles.sectionBlock}>
            <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
              Engineers ({assigned.length})
            </Text>

            {assigned.map((entry) => {
              const isSelected =
                selected?.kind === "engineer" && selected.slug === entry.engineer.slug;
              const activeCount = entry.activeInstances.length;
              const firstActive = entry.activeInstances[0];

              return (
                <EngineerTeamRow
                  key={entry.engineer.slug}
                  theme={theme}
                  name={entry.engineer.name}
                  subtitle={`@${entry.engineer.slug}${activeCount > 0 ? ` · ${activeCount} active` : " · idle"}`}
                  activeCount={activeCount}
                  selected={isSelected}
                  onPress={() =>
                    setSelected({
                      kind: "engineer",
                      slug: entry.engineer.slug,
                      label: entry.engineer.name,
                    })
                  }
                  trailing={
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Insert @${entry.engineer.slug}`}
                        onPress={() => insertMentionIntoComposer(entry.engineer.slug)}
                        style={[
                          styles.insertMentionButton,
                          {
                            backgroundColor: theme.colors.surface0,
                            borderColor: theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.insertMentionText,
                            { color: theme.colors.foreground },
                          ]}
                        >
                          Insert @
                        </Text>
                      </Pressable>
                      {firstActive ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Focus ${entry.engineer.name} tab`}
                          onPress={() => openEngineerTab(firstActive.agentId)}
                          style={[
                            styles.focusIconButton,
                            {
                              backgroundColor: theme.colors.surface0,
                              borderColor: theme.colors.border,
                            },
                          ]}
                        >
                          <Icon
                            name="ChevronRight"
                            size={12}
                            color={theme.colors.foreground}
                          />
                        </Pressable>
                      ) : null}
                    </>
                  }
                />
              );
            })}
          </View>

          {guilds.length > 0 ? (
            <View style={styles.sectionBlock}>
              <Text style={[styles.sectionLabel, { color: theme.colors.foregroundMuted }]}>
                Guilds
              </Text>
              <View style={styles.guildsWrap}>
                {guilds.map((guild) => {
                  const isSelected =
                    selected?.kind === "guild" && selected.slug === guild.slug;
                  return (
                    <GuildChip
                      key={guild.slug}
                      theme={theme}
                      name={guild.name}
                      slug={guild.slug}
                      activeCount={guild.activeCount}
                      selected={isSelected}
                      onSelect={() =>
                        setSelected({
                          kind: "guild",
                          slug: guild.slug,
                          label: guild.name,
                        })
                      }
                      onInsertMention={() => insertMentionIntoComposer(guild.slug)}
                    />
                  );
                })}
              </View>
            </View>
          ) : null}

          {selected ? (
            <View
              style={[
                styles.quickFormContainer,
                { borderTopColor: theme.colors.border },
              ]}
            >
              <Text style={[styles.quickFormLabel, { color: theme.colors.foreground }]}>
                {selected.kind === "guild"
                  ? `Message active Engineers in @${selected.slug}`
                  : `Send to ${selected.label} (@${selected.slug})`}
              </Text>

              <QuickMessageBar
                theme={theme}
                placeholder={
                  selected.kind === "guild"
                    ? `Write a message for @${selected.slug}...`
                    : `Write a message (or leave blank to just start ${selected.label})...`
                }
                submitLabel={
                  selected.kind === "guild"
                    ? `Notify @${selected.slug}`
                    : `Send to ${selected.label}`
                }
                emptySubmitLabel={
                  selected.kind === "guild"
                    ? `Notify @${selected.slug}`
                    : `Start ${selected.label}`
                }
                requireMessage={selected.kind === "guild"}
                busy={busy}
                compact={layout.compact}
                inputSurface="surface1"
                resetKey={workspaceId}
                onSubmit={handleSend}
              />
            </View>
          ) : null}
        </ScrollView>
      </View>
    );
  }

  const TeamQuickMessagePopover = withTeamSyncHub(
    syncHub,
    TeamQuickMessagePopoverBase,
  );

  function TeamComposerPillBase({
    workspaceId,
    openPopover,
  }: PluginComposerPillItemProps) {
    const teamQuery = useWorkspaceTeam(workspaceId);
    const assigned = teamQuery.data?.assigned ?? [];

    if (assigned.length === 0) {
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
        onPress={() => openPopover(TeamQuickMessagePopover)}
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
    width: 380,
    maxHeight: 500,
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
  deliveredBanner: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  deliveredText: {
    flex: 1,
    fontSize: 12,
  },
  openTabButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 6,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  openTabText: {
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
  insertMentionButton: {
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 4,
  },
  insertMentionText: {
    fontSize: 11,
  },
  focusIconButton: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 5,
  },
  guildsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  quickFormContainer: {
    gap: 8,
    paddingTop: 10,
    borderTopWidth: 1,
  },
  quickFormLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
});
