import type {
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { RoutingTimelineData } from "../shared/types";
import { type TeamTranslator, useTeamTranslation } from "./i18n";

const SOURCE_LABEL_KEYS = {
  mention: "routing.source.mention",
  slash: "routing.source.slash",
  tool: "routing.source.tool",
  ui: "routing.source.ui",
} as const;

function formatLocalizedSummary(
  data: RoutingTimelineData,
  t: TeamTranslator,
): string {
  if (data.deliveries.length === 0) {
    if (data.warnings.length > 0) {
      return data.warnings[0];
    }
    return data.summary && data.summary !== "No Engineers notified."
      ? data.summary
      : t("routing.noEngineersNotified");
  }

  const started: string[] = [];
  const messaged: string[] = [];
  for (const d of data.deliveries) {
    const label = `${d.engineerName} (@${d.engineerSlug})`;
    if (d.action === "started") started.push(label);
    else if (d.action === "messaged") messaged.push(label);
  }
  const parts: string[] = [];
  if (started.length > 0) {
    parts.push(t("routing.startedSummary", { list: started.join(", ") }));
  }
  if (messaged.length > 0) {
    parts.push(t("routing.notifiedSummary", { list: messaged.join(", ") }));
  }
  return parts.join(" · ");
}

export function createRoutingTimelineItem(client: PluginClientContext) {
  return function RoutingTimelineItem({
    agentId,
    item,
    theme,
    layout,
  }: PluginTimelineItemProps<RoutingTimelineData>) {
    const { t } = useTeamTranslation();
    const toast = useToast();
    const workspaceId =
      useAgent(agentId, (agent) => agent?.workspaceId ?? null) ?? null;
    const { data } = item;

    function focusEngineerTab(targetAgentId: string) {
      if (!workspaceId) return;
      try {
        client.workspaceLayout(workspaceId).open({
          panelId: "paseo/agent",
          params: { agentId: targetAgentId },
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    }

    return (
      <View
        style={[
          styles.card,
          layout.compact ? styles.cardCompact : styles.cardRegular,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.summaryRow}>
            <Icon name="Sparkles" size={14} color={theme.colors.accent} />
            <Text style={[styles.summaryText, { color: theme.colors.foreground }]}>
              {formatLocalizedSummary(data, t)}
            </Text>
          </View>
          <View style={[styles.sourceBadge, { backgroundColor: theme.colors.surface2 }]}>
            <Text style={[styles.sourceText, { color: theme.colors.foregroundMuted }]}>
              {t(SOURCE_LABEL_KEYS[data.source])}
            </Text>
          </View>
        </View>

        {data.deliveries.length > 0 ? (
          <View style={styles.deliveriesWrap}>
            {data.deliveries.map((delivery) => {
              const isStarted = delivery.action === "started";
              return (
                <Pressable
                  key={`${delivery.agentId}-${delivery.targetHandle}`}
                  accessibilityRole="button"
                  disabled={!workspaceId}
                  onPress={() => focusEngineerTab(delivery.agentId)}
                  style={[
                    styles.deliveryPill,
                    {
                      backgroundColor: theme.colors.surface0,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.deliveryDot,
                      {
                        backgroundColor: isStarted
                          ? theme.colors.statusSuccess
                          : theme.colors.accent,
                      },
                    ]}
                  />
                  <Text style={[styles.deliveryName, { color: theme.colors.foreground }]}>
                    {delivery.engineerName}
                  </Text>
                  <Text
                    style={[styles.deliveryAction, { color: theme.colors.foregroundMuted }]}
                  >
                    {isStarted
                      ? t("routing.action.started")
                      : t("routing.action.messaged")}
                  </Text>
                  {workspaceId ? (
                    <Icon
                      name="ChevronRight"
                      size={12}
                      color={theme.colors.foregroundMuted}
                    />
                  ) : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {data.warnings.length > 0 ? (
          <View style={styles.warningsList}>
            {data.warnings.map((warning, index) => (
              <Text
                key={`${index}-${warning}`}
                style={[styles.warningText, { color: theme.colors.statusWarning }]}
              >
                {warning}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    );
  };
}

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderRadius: 10,
    gap: 8,
  },
  cardCompact: {
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  cardRegular: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  summaryRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  summaryText: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  sourceBadge: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  sourceText: {
    fontSize: 10,
    fontWeight: "500",
  },
  deliveriesWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  deliveryPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  deliveryDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  deliveryName: {
    fontSize: 12,
    fontWeight: "600",
  },
  deliveryAction: {
    fontSize: 11,
  },
  warningsList: {
    gap: 3,
  },
  warningText: {
    fontSize: 12,
  },
});
