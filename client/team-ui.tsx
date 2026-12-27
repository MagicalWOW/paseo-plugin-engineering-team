import type { PluginTheme } from "@getpaseo/plugin";
import type {
  PluginTabLocation,
  PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type {
  ActiveEngineerInstance,
  WorkspaceEngineerEntry,
} from "../shared/types";
import { defaultEnglishT, type TeamTranslator } from "./i18n";

export const MONOSPACE_FONT = Platform.select({
  ios: "Menlo",
  android: "monospace",
  default: "monospace",
});

export function getEngineerStatusTone(
  activeInstances: readonly ActiveEngineerInstance[],
): "running" | "active" | "idle" {
  if (activeInstances.some((inst) => inst.status === "running")) {
    return "running";
  }
  return activeInstances.length > 0 ? "active" : "idle";
}

export function countActiveInstances(
  assigned: readonly WorkspaceEngineerEntry[],
): number {
  let total = 0;
  for (const entry of assigned) {
    total += entry.activeInstances.length;
  }
  return total;
}

export function formatActiveInstanceStatus(
  status: string,
  isCurrentTab: boolean,
  t: TeamTranslator = defaultEnglishT,
): string {
  if (isCurrentTab) return t("composerPill.instanceCurrent");
  if (status === "running") return t("composerPill.instanceRunning");
  if (status === "idle") return t("composerPill.instanceOpen");
  return status;
}

export function formatInstanceLabel(
  engineerName: string,
  instance: ActiveEngineerInstance,
  index: number,
  allInstances: readonly ActiveEngineerInstance[],
): string {
  const title = instance.title?.trim();
  if (!title) return `${engineerName} #${index + 1}`;
  const duplicateCount = allInstances.filter(
    (item) => item.title?.trim() === title,
  ).length;
  return duplicateCount > 1 ? `${title} #${index + 1}` : title;
}

/**
 * Focuses an agent tab in the workspace, ensuring hidden panes are revealed
 * rather than leaving focus stuck in a collapsed pane.
 */
export function focusAgentTabInWorkspace(
  workspaceLayout: PluginWorkspaceLayout,
  targetAgentId: string,
): PluginTabLocation {
  const layoutState = workspaceLayout.get();
  const existingTab = layoutState.tabs.find(
    (tab) =>
      tab.panelId === "paseo/agent" && tab.params.agentId === targetAgentId,
  );
  if (
    existingTab &&
    (existingTab.paneId === null ||
      layoutState.panes.some((pane) => pane.id === existingTab.paneId))
  ) {
    workspaceLayout.focus(existingTab.id);
    return { tabId: existingTab.id, paneId: existingTab.paneId };
  }
  const location = workspaceLayout.open(
    {
      panelId: "paseo/agent",
      params: { agentId: targetAgentId },
    },
    { intent: "reveal" },
  );
  if (location?.tabId) {
    workspaceLayout.focus(location.tabId);
  }
  return location;
}

export interface StatusDotProps {
  theme: PluginTheme;
  tone: "active" | "running" | "idle";
  size?: number;
}

export function StatusDot({ theme, tone, size = 8 }: StatusDotProps) {
  const backgroundColor =
    tone === "running"
      ? theme.colors.statusWarning
      : tone === "active"
        ? theme.colors.statusSuccess
        : theme.colors.border;

  return (
    <View
      style={[
        styles.statusDot,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor,
        },
      ]}
    />
  );
}

export interface TeamLoadingBoxProps {
  theme: PluginTheme;
  label: string;
  inline?: boolean;
}

export function TeamLoadingBox({
  theme,
  label,
  inline = false,
}: TeamLoadingBoxProps) {
  return (
    <View style={inline ? styles.loadingInline : styles.loadingCentered}>
      <ActivityIndicator size="small" color={theme.colors.accent} />
      <Text style={[styles.loadingText, { color: theme.colors.foregroundMuted }]}>
        {label}
      </Text>
    </View>
  );
}

export interface TeamErrorBannerProps {
  theme: PluginTheme;
  message: string;
  title?: string;
  tone?: "danger" | "warning" | "muted";
  icon?: "AlertCircle" | "AlertTriangle" | "Info";
  actionLabel?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
  actionIcon?: "RefreshCw";
}

export function TeamErrorBanner({
  theme,
  message,
  title,
  tone = "danger",
  icon,
  actionLabel,
  onAction,
  actionDisabled = false,
  actionIcon,
}: TeamErrorBannerProps) {
  const accentColor =
    tone === "warning"
      ? theme.colors.statusWarning
      : tone === "muted"
        ? theme.colors.foregroundMuted
        : theme.colors.statusDanger;
  const borderColor =
    tone === "muted" ? theme.colors.border : accentColor;
  const iconName =
    icon ?? (tone === "warning" ? "AlertTriangle" : tone === "muted" ? "Info" : "AlertCircle");

  return (
    <View
      style={[
        styles.bannerCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor,
        },
      ]}
    >
      <View style={styles.bannerHeaderRow}>
        <Icon name={iconName} size={14} color={accentColor} />
        <Text
          style={[
            title ? styles.bannerTitle : styles.bannerBody,
            { color: title ? theme.colors.foreground : tone === "danger" ? accentColor : theme.colors.foreground },
          ]}
        >
          {title ?? message}
        </Text>
        {actionLabel && onAction && !title ? (
          <Pressable
            accessibilityRole="button"
            disabled={actionDisabled}
            onPress={onAction}
            style={[
              styles.bannerActionButton,
              {
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
                opacity: actionDisabled ? 0.5 : 1,
              },
            ]}
          >
            {actionIcon ? (
              <Icon name={actionIcon} size={12} color={theme.colors.foreground} />
            ) : null}
            <Text style={[styles.bannerActionText, { color: theme.colors.foreground }]}>
              {actionLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {title ? (
        <Text style={[styles.bannerBody, { color: theme.colors.foregroundMuted }]}>
          {message}
        </Text>
      ) : null}
      {actionLabel && onAction && title ? (
        <Pressable
          accessibilityRole="button"
          disabled={actionDisabled}
          onPress={onAction}
          style={[
            styles.bannerActionButton,
            styles.bannerActionSelfStart,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
              opacity: actionDisabled ? 0.5 : 1,
            },
          ]}
        >
          {actionIcon ? (
            <Icon name={actionIcon} size={12} color={theme.colors.foreground} />
          ) : null}
          <Text style={[styles.bannerActionText, { color: theme.colors.foreground }]}>
            {actionLabel}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export interface GuildTagBadgeProps {
  theme: PluginTheme;
  label: string;
  mutedText?: boolean;
}

export function GuildTagBadge({
  theme,
  label,
  mutedText = false,
}: GuildTagBadgeProps) {
  return (
    <View style={[styles.guildTagBadge, { backgroundColor: theme.colors.surface2 }]}>
      <Icon name="Tag" size={10} color={theme.colors.foregroundMuted} />
      <Text
        style={[
          styles.guildTagText,
          { color: mutedText ? theme.colors.foregroundMuted : theme.colors.foreground },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

export interface GuildChipProps {
  theme: PluginTheme;
  name: string;
  selected: boolean;
  onSelect(): void;
  countLabel: string;
  showIcon?: boolean;
  accessibilityLabel?: string;
}

export function GuildChip({
  theme,
  name,
  selected,
  onSelect,
  countLabel,
  showIcon = true,
  accessibilityLabel,
}: GuildChipProps) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ selected }}
      onPress={onSelect}
      style={[
        styles.guildChip,
        {
          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
        },
      ]}
    >
      {showIcon ? <Icon name="Tag" size={11} color={theme.colors.accent} /> : null}
      <Text style={[styles.guildChipName, { color: theme.colors.foreground }]}>
        {name}
      </Text>
      <Text style={[styles.guildChipCount, { color: theme.colors.foregroundMuted }]}>
        {countLabel}
      </Text>
    </Pressable>
  );
}

export interface EngineerTeamRowProps {
  theme: PluginTheme;
  name: string;
  subtitle: string;
  activeCount: number;
  statusTone?: "active" | "running" | "idle";
  selected?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  onPress?: () => void;
  trailing?: ReactNode;
  children?: ReactNode;
}

export function EngineerTeamRow({
  theme,
  name,
  subtitle,
  activeCount,
  statusTone,
  selected = false,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  onPress,
  trailing,
  children,
}: EngineerTeamRowProps) {
  const resolvedTone = statusTone ?? (activeCount > 0 ? "active" : "idle");
  const containerStyle = [
    styles.engineerRowCard,
    {
      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
      borderColor: selected ? theme.colors.accent : theme.colors.border,
      opacity: disabled ? 0.65 : 1,
    },
  ];

  const topContent = (
    <>
      <View style={styles.engineerRowMain}>
        <StatusDot theme={theme} tone={resolvedTone} />
        <View style={styles.engineerRowText}>
          <Text
            numberOfLines={1}
            style={[styles.engineerRowName, { color: theme.colors.foreground }]}
          >
            {name}
          </Text>
          <Text
            numberOfLines={1}
            style={[styles.engineerRowSubtitle, { color: theme.colors.foregroundMuted }]}
          >
            {subtitle}
          </Text>
        </View>
      </View>
      {trailing ? <View style={styles.engineerRowTrailing}>{trailing}</View> : null}
    </>
  );

  return (
    <View style={containerStyle}>
      {onPress ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={accessibilityLabel}
          accessibilityHint={accessibilityHint}
          accessibilityState={{ disabled, selected }}
          disabled={disabled}
          onPress={onPress}
          style={styles.engineerRowTop}
        >
          {topContent}
        </Pressable>
      ) : (
        <View style={styles.engineerRowTop}>{topContent}</View>
      )}
      {children ? <View style={styles.engineerRowBody}>{children}</View> : null}
    </View>
  );
}

export interface QuickMessageBarProps {
  theme: PluginTheme;
  placeholder: string;
  submitLabel: string;
  emptySubmitLabel?: string;
  requireMessage?: boolean;
  disabled?: boolean;
  busy?: boolean;
  compact?: boolean;
  alignEndOnWide?: boolean;
  minHeight?: number;
  numberOfLines?: number;
  inputSurface?: "surface0" | "surface1";
  resetKey?: string;
  onSubmit(message: string): Promise<boolean>;
}

/**
 * Self-contained message input + submit button so keystrokes do not re-render
 * heavy parent panels or popovers.
 */
export function QuickMessageBar({
  theme,
  placeholder,
  submitLabel,
  emptySubmitLabel,
  requireMessage = false,
  disabled = false,
  busy = false,
  compact = false,
  alignEndOnWide = false,
  minHeight = 68,
  numberOfLines = 3,
  inputSurface = "surface1",
  resetKey,
  onSubmit,
}: QuickMessageBarProps) {
  const [message, setMessage] = useState("");

  useEffect(() => {
    setMessage("");
  }, [resetKey]);

  const trimmed = message.trim();
  const isDisabled = disabled || busy || (requireMessage && trimmed.length === 0);
  const buttonLabel =
    trimmed.length > 0 || !emptySubmitLabel ? submitLabel : emptySubmitLabel;

  async function handlePress() {
    if (isDisabled) return;
    const cleared = await onSubmit(trimmed);
    if (cleared) {
      setMessage("");
    }
  }

  return (
    <View style={styles.quickMessageRoot}>
      <TextInput
        value={message}
        onChangeText={setMessage}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        multiline
        numberOfLines={numberOfLines}
        editable={!busy && !disabled}
        style={[
          styles.quickMessageInput,
          {
            minHeight,
            backgroundColor:
              inputSurface === "surface0"
                ? theme.colors.surface0
                : theme.colors.surface1,
            borderColor: theme.colors.border,
            color: theme.colors.foreground,
          },
        ]}
      />
      <Pressable
        accessibilityRole="button"
        disabled={isDisabled}
        onPress={() => void handlePress()}
        style={[
          styles.quickMessageButton,
          alignEndOnWide && !compact ? styles.alignEnd : styles.alignStretch,
          {
            backgroundColor: theme.colors.accent,
            opacity: isDisabled ? 0.6 : 1,
          },
        ]}
      >
        {busy ? (
          <ActivityIndicator size="small" color={theme.colors.accentForeground} />
        ) : (
          <Icon name="Send" size={14} color={theme.colors.accentForeground} />
        )}
        <Text
          style={[
            styles.quickMessageButtonText,
            { color: theme.colors.accentForeground },
          ]}
        >
          {buttonLabel}
        </Text>
      </Pressable>
    </View>
  );
}

export interface CollapsibleSectionHeaderProps {
  theme: PluginTheme;
  title: string;
  summaryLabel: string;
  summaryTone: "active" | "partial" | "off";
  quiet?: boolean;
  expanded: boolean;
  accessibilityLabel: string;
  onToggle(): void;
}

export function CollapsibleSectionHeader({
  theme,
  title,
  summaryLabel,
  summaryTone,
  quiet = false,
  expanded,
  accessibilityLabel,
  onToggle,
}: CollapsibleSectionHeaderProps) {
  const dotColor =
    summaryTone === "active"
      ? theme.colors.statusSuccess
      : summaryTone === "partial"
        ? theme.colors.statusWarning
        : theme.colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={accessibilityLabel}
      onPress={onToggle}
      style={({ pressed }) => [
        styles.disclosureHeader,
        {
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[styles.disclosureTitle, { color: theme.colors.foreground }]}
      >
        {title}
      </Text>
      <View style={styles.disclosureTrailing}>
        <View
          style={[
            styles.disclosureSummaryBadge,
            quiet ? styles.disclosureSummaryQuiet : null,
            {
              backgroundColor:
                quiet || summaryTone === "off"
                  ? "transparent"
                  : theme.colors.surface2,
              borderColor: quiet ? "transparent" : theme.colors.border,
            },
          ]}
        >
          <View
            style={[
              styles.disclosureSummaryDot,
              {
                backgroundColor: dotColor,
                opacity: quiet ? 0.65 : 1,
              },
            ]}
          />
          <Text
            style={[
              styles.disclosureSummaryText,
              quiet ? styles.disclosureSummaryTextQuiet : null,
              {
                color:
                  quiet || summaryTone === "off"
                    ? theme.colors.foregroundMuted
                    : theme.colors.foreground,
              },
            ]}
          >
            {summaryLabel}
          </Text>
        </View>
        <Icon
          name={expanded ? "ChevronDown" : "ChevronRight"}
          size={14}
          color={theme.colors.foregroundMuted}
        />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  statusDot: {
    flexShrink: 0,
  },
  loadingCentered: {
    paddingVertical: 20,
    alignItems: "center",
    gap: 8,
  },
  loadingInline: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 14,
  },
  loadingText: {
    fontSize: 12,
  },
  bannerCard: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 6,
  },
  bannerHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  bannerTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  bannerBody: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  bannerActionButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  bannerActionSelfStart: {
    alignSelf: "flex-start",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  bannerActionText: {
    fontSize: 12,
    fontWeight: "500",
  },
  guildTagBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  guildTagText: {
    fontSize: 11,
  },
  guildChip: {
    flexDirection: "row",
    alignItems: "center",
    borderWidth: 1,
    borderRadius: 999,
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  guildChipName: {
    fontSize: 12,
    fontWeight: "500",
  },
  guildChipCount: {
    fontSize: 11,
  },
  engineerRowCard: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
  },
  engineerRowTop: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  engineerRowBody: {
    gap: 6,
  },
  engineerRowMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  engineerRowText: {
    flex: 1,
  },
  engineerRowName: {
    fontSize: 13,
    fontWeight: "600",
  },
  engineerRowSubtitle: {
    fontSize: 11,
  },
  engineerRowTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  quickMessageRoot: {
    gap: 8,
  },
  quickMessageInput: {
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
    textAlignVertical: "top",
  },
  quickMessageButton: {
    borderRadius: 8,
    paddingVertical: 9,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  quickMessageButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
  alignEnd: {
    alignSelf: "flex-end",
  },
  alignStretch: {
    alignSelf: "stretch",
  },
  disclosureHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  disclosureTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    fontWeight: "500",
  },
  disclosureTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  disclosureSummaryBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  disclosureSummaryQuiet: {
    borderWidth: 0,
    paddingHorizontal: 4,
    paddingVertical: 1,
  },
  disclosureSummaryDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  disclosureSummaryText: {
    fontSize: 11,
    fontWeight: "500",
  },
  disclosureSummaryTextQuiet: {
    fontWeight: "400",
  },
});
