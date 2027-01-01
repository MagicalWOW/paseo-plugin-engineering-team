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
  type StyleProp,
  StyleSheet,
  Text,
  View,
  type ViewStyle,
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
  let matches = 0;
  for (const item of allInstances) {
    if (item.title?.trim() === title && ++matches > 1) {
      return `${title} #${index + 1}`;
    }
  }
  return title;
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

export interface TeamButtonProps {
  label?: string;
  icon?: string;
  trailingIcon?: string;
  onPress(): void;
  theme: PluginTheme;
  variant?: "primary" | "secondary" | "danger" | "surface";
  size?: "sm" | "md";
  disabled?: boolean;
  loading?: boolean;
  fullWidth?: boolean;
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

export function TeamButton({
  label,
  icon,
  trailingIcon,
  onPress,
  theme,
  variant = "secondary",
  size = "md",
  disabled = false,
  loading = false,
  fullWidth = false,
  accessibilityLabel,
  style,
}: TeamButtonProps) {
  const isDisabled = disabled || loading;
  const isFilled = variant === "primary" || variant === "danger";
  const backgroundColor =
    variant === "primary"
      ? theme.colors.accent
      : variant === "danger"
        ? theme.colors.statusDanger
        : variant === "surface"
          ? theme.colors.surface1
          : theme.colors.surface2;
  const fg = isFilled ? theme.colors.accentForeground : theme.colors.foreground;
  const iconSize = size === "sm" ? 12 : 14;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={isDisabled}
      onPress={onPress}
      style={[
        styles.buttonBase,
        size === "sm" ? styles.buttonSm : styles.buttonMd,
        fullWidth ? styles.alignStretch : null,
        {
          backgroundColor,
          borderWidth: isFilled ? 0 : 1,
          borderColor: isFilled ? "transparent" : theme.colors.border,
          opacity: isDisabled ? 0.55 : 1,
        },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={fg} />
      ) : icon ? (
        <Icon name={icon} size={iconSize} color={fg} />
      ) : null}
      {label ? (
        <Text
          style={[
            size === "sm" ? styles.buttonTextSm : styles.buttonTextMd,
            { color: fg },
          ]}
        >
          {label}
        </Text>
      ) : null}
      {trailingIcon && !loading ? (
        <Icon name={trailingIcon} size={iconSize} color={fg} />
      ) : null}
    </Pressable>
  );
}

export interface TeamIconButtonProps {
  icon: string;
  onPress(): void;
  theme: PluginTheme;
  accessibilityLabel: string;
  disabled?: boolean;
  loading?: boolean;
  color?: string;
  size?: number;
  surface?: "surface0" | "surface1" | "surface2";
  style?: StyleProp<ViewStyle>;
}

export function TeamIconButton({
  icon,
  onPress,
  theme,
  accessibilityLabel,
  disabled = false,
  loading = false,
  color,
  size = 14,
  surface = "surface1",
  style,
}: TeamIconButtonProps) {
  const isDisabled = disabled || loading;
  const iconColor = color ?? theme.colors.foregroundMuted;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      disabled={isDisabled}
      onPress={onPress}
      style={[
        styles.iconButton,
        {
          backgroundColor: theme.colors[surface],
          borderColor: theme.colors.border,
          opacity: isDisabled ? 0.55 : 1,
        },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={iconColor} />
      ) : (
        <Icon name={icon} size={size} color={iconColor} />
      )}
    </Pressable>
  );
}

export interface TeamEmptyCardProps {
  theme: PluginTheme;
  title: string;
  hint?: string;
  icon?: string;
  iconCircle?: boolean;
  actionLabel?: string;
  actionIcon?: string;
  actionVariant?: "primary" | "secondary";
  onAction?(): void;
  compact?: boolean;
}

export function TeamEmptyCard({
  theme,
  title,
  hint,
  icon,
  iconCircle = false,
  actionLabel,
  actionIcon,
  actionVariant = "secondary",
  onAction,
  compact = false,
}: TeamEmptyCardProps) {
  return (
    <View
      style={[
        compact ? styles.emptyCardCompact : styles.emptyCard,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {icon ? (
        iconCircle ? (
          <View
            style={[
              styles.emptyIconCircle,
              { backgroundColor: theme.colors.surface2 },
            ]}
          >
            <Icon name={icon} size={22} color={theme.colors.accent} />
          </View>
        ) : (
          <Icon
            name={icon}
            size={compact ? 20 : 24}
            color={theme.colors.foregroundMuted}
          />
        )
      ) : null}
      <Text
        style={[
          compact ? styles.emptyTitleCompact : styles.emptyTitle,
          { color: theme.colors.foreground },
        ]}
      >
        {title}
      </Text>
      {hint ? (
        <Text
          style={[
            compact ? styles.emptyHintCompact : styles.emptyHint,
            { color: theme.colors.foregroundMuted },
          ]}
        >
          {hint}
        </Text>
      ) : null}
      {actionLabel && onAction ? (
        <TeamButton
          theme={theme}
          label={actionLabel}
          icon={actionIcon}
          variant={actionVariant}
          size={compact ? "sm" : "md"}
          onPress={onAction}
        />
      ) : null}
    </View>
  );
}

export interface SegmentedTabItem<T extends string> {
  id: T;
  label: string;
  icon?: string;
}

export interface SegmentedTabsProps<T extends string> {
  tabs: readonly SegmentedTabItem<T>[];
  activeId: T;
  onSelect(id: T): void;
  theme: PluginTheme;
  compact: boolean;
}

export function SegmentedTabs<T extends string>({
  tabs,
  activeId,
  onSelect,
  theme,
  compact,
}: SegmentedTabsProps<T>) {
  return (
    <View
      style={[
        styles.segmentedControl,
        compact ? styles.alignStretch : styles.alignStart,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {tabs.map((tab) => {
        const selected = activeId === tab.id;
        const color = selected
          ? theme.colors.foreground
          : theme.colors.foregroundMuted;
        return (
          <Pressable
            key={tab.id}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onSelect(tab.id)}
            style={[
              styles.segmentTab,
              compact ? styles.flexOne : null,
              {
                backgroundColor: selected
                  ? theme.colors.surface2
                  : "transparent",
              },
            ]}
          >
            {tab.icon ? <Icon name={tab.icon} size={14} color={color} /> : null}
            <Text
              numberOfLines={1}
              style={[
                styles.segmentTabLabel,
                selected ? styles.fontSemiBold : styles.fontMedium,
                { color },
              ]}
            >
              {tab.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export interface SearchToolbarProps {
  value: string;
  onChangeText(text: string): void;
  placeholder: string;
  theme: PluginTheme;
  onRefresh?(): void;
  refreshing?: boolean;
  refreshLabel?: string;
}

export function SearchToolbar({
  value,
  onChangeText,
  placeholder,
  theme,
  onRefresh,
  refreshing = false,
  refreshLabel = "Refresh",
}: SearchToolbarProps) {
  return (
    <View style={styles.searchToolbar}>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={[
          styles.searchInput,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
            color: theme.colors.foreground,
          },
        ]}
      />
      {onRefresh ? (
        <TeamIconButton
          icon="RefreshCw"
          onPress={onRefresh}
          theme={theme}
          loading={refreshing}
          disabled={refreshing}
          accessibilityLabel={refreshLabel}
          size={15}
        />
      ) : null}
    </View>
  );
}

export interface SplitPaneLayoutProps {
  compact: boolean;
  sidebar: ReactNode;
  detail: ReactNode;
  sidebarWidth?: number;
}

export function SplitPaneLayout({
  compact,
  sidebar,
  detail,
  sidebarWidth = 260,
}: SplitPaneLayoutProps) {
  return (
    <View
      style={[
        styles.splitRoot,
        compact ? styles.splitCompact : styles.splitWide,
      ]}
    >
      <View
        style={
          compact
            ? styles.splitSidebarCompact
            : [styles.splitSidebarWide, { width: sidebarWidth }]
        }
      >
        {sidebar}
      </View>
      <View style={styles.splitDetail}>{detail}</View>
    </View>
  );
}

export interface PillBadgeProps {
  theme: PluginTheme;
  label: string;
  icon?: string;
  iconColor?: string;
  textColor?: string;
  backgroundColor?: string;
  borderColor?: string;
  truncate?: boolean;
}

export function PillBadge({
  theme,
  label,
  icon,
  iconColor,
  textColor,
  backgroundColor,
  borderColor,
  truncate = false,
}: PillBadgeProps) {
  const fg = textColor ?? theme.colors.foregroundMuted;
  return (
    <View
      style={[
        styles.pillBadge,
        {
          backgroundColor: backgroundColor ?? theme.colors.surface2,
          borderColor: borderColor ?? "transparent",
          borderWidth: borderColor ? 1 : 0,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={11} color={iconColor ?? fg} /> : null}
      <Text
        numberOfLines={truncate ? 1 : undefined}
        style={[
          styles.pillBadgeText,
          truncate ? styles.pillBadgeTruncate : null,
          { color: fg },
        ]}
      >
        {label}
      </Text>
    </View>
  );
}

export interface ActiveInstancesListProps {
  instances: readonly ActiveEngineerInstance[];
  theme: PluginTheme;
  t: TeamTranslator;
  onFocus(agentId: string): void;
  engineerName?: string;
  currentAgentId?: string | null;
  layout?: "list" | "pills";
  showStatus?: boolean;
  showHeader?: boolean;
}

export function ActiveInstancesList({
  instances,
  theme,
  t,
  onFocus,
  engineerName = "",
  currentAgentId = null,
  layout = "list",
  showStatus = true,
  showHeader = false,
}: ActiveInstancesListProps) {
  const titleCounts = new Map<string, number>();
  for (const inst of instances) {
    const title = inst.title?.trim();
    if (title) {
      titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
    }
  }

  function resolveLabel(inst: ActiveEngineerInstance, idx: number): string {
    const title = inst.title?.trim();
    if (!title) {
      return engineerName ? `${engineerName} #${idx + 1}` : `#${idx + 1}`;
    }
    return (titleCounts.get(title) ?? 0) > 1 ? `${title} #${idx + 1}` : title;
  }

  if (layout === "pills") {
    return (
      <View style={styles.activeTabsSection}>
        {showHeader ? (
          <Text
            style={[
              styles.activeTabsLabel,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {t("workspacePanel.activeTabsCount", { count: instances.length })}
          </Text>
        ) : null}
        <View style={styles.activePillsWrap}>
          {instances.map((inst, idx) => {
            const label = resolveLabel(inst, idx);
            return (
              <Pressable
                key={inst.agentId}
                accessibilityRole="button"
                accessibilityLabel={t("composerPill.switchTo", { name: label })}
                onPress={() => onFocus(inst.agentId)}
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
                  {label}
                </Text>
                <Icon
                  name="ChevronRight"
                  size={11}
                  color={theme.colors.foregroundMuted}
                />
              </Pressable>
            );
          })}
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.instancesList, { borderTopColor: theme.colors.border }]}>
      {instances.map((inst, idx) => {
        const isCurrent =
          currentAgentId !== null && inst.agentId === currentAgentId;
        const label = resolveLabel(inst, idx);
        return (
          <Pressable
            key={inst.agentId}
            accessibilityRole="button"
            accessibilityLabel={t("composerPill.switchTo", { name: label })}
            accessibilityState={{ selected: isCurrent }}
            onPress={() => onFocus(inst.agentId)}
            style={[
              styles.instanceRow,
              {
                backgroundColor: isCurrent
                  ? theme.colors.surface0
                  : "transparent",
                borderColor: isCurrent
                  ? theme.colors.accent
                  : theme.colors.border,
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
              style={[styles.instanceLabel, { color: theme.colors.foreground }]}
            >
              {label}
            </Text>
            {showStatus ? (
              <Text
                style={[
                  styles.instanceStatus,
                  { color: theme.colors.foregroundMuted },
                ]}
              >
                {formatActiveInstanceStatus(inst.status, isCurrent, t)}
              </Text>
            ) : null}
            <Icon
              name="ChevronRight"
              size={11}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
        );
      })}
    </View>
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
  const borderColor = tone === "muted" ? theme.colors.border : accentColor;
  const iconName =
    icon ??
    (tone === "warning"
      ? "AlertTriangle"
      : tone === "muted"
        ? "Info"
        : "AlertCircle");

  const actionButton =
    actionLabel && onAction ? (
      <TeamButton
        theme={theme}
        label={actionLabel}
        icon={actionIcon}
        variant="secondary"
        size="sm"
        disabled={actionDisabled}
        onPress={onAction}
        style={title ? styles.alignStart : styles.bannerActionCompact}
      />
    ) : null;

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
            {
              color: title
                ? theme.colors.foreground
                : tone === "danger"
                  ? accentColor
                  : theme.colors.foreground,
            },
          ]}
        >
          {title ?? message}
        </Text>
        {!title ? actionButton : null}
      </View>
      {title ? (
        <Text style={[styles.bannerBody, { color: theme.colors.foregroundMuted }]}>
          {message}
        </Text>
      ) : null}
      {title ? actionButton : null}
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
    <PillBadge
      theme={theme}
      label={label}
      icon="Tag"
      iconColor={theme.colors.foregroundMuted}
      textColor={mutedText ? theme.colors.foregroundMuted : theme.colors.foreground}
    />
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
      <TeamButton
        theme={theme}
        label={buttonLabel}
        icon="Send"
        variant="primary"
        loading={busy}
        disabled={isDisabled}
        onPress={() => void handlePress()}
        style={alignEndOnWide && !compact ? styles.alignEnd : styles.alignStretch}
      />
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
  flexOne: {
    flex: 1,
  },
  alignStart: {
    alignSelf: "flex-start",
  },
  alignEnd: {
    alignSelf: "flex-end",
  },
  alignStretch: {
    alignSelf: "stretch",
  },
  fontMedium: {
    fontWeight: "500",
  },
  fontSemiBold: {
    fontWeight: "600",
  },
  buttonBase: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  buttonSm: {
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  buttonMd: {
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  buttonTextSm: {
    fontSize: 12,
    fontWeight: "600",
  },
  buttonTextMd: {
    fontSize: 13,
    fontWeight: "600",
  },
  iconButton: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 8,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 24,
    alignItems: "center",
    gap: 10,
  },
  emptyCardCompact: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 14,
    alignItems: "center",
    gap: 8,
  },
  emptyIconCircle: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyTitleCompact: {
    fontSize: 13,
    fontWeight: "600",
    textAlign: "center",
  },
  emptyHint: {
    fontSize: 13,
    textAlign: "center",
    maxWidth: 360,
  },
  emptyHintCompact: {
    fontSize: 12,
    textAlign: "center",
  },
  segmentedControl: {
    flexDirection: "row",
    borderWidth: 1,
    borderRadius: 10,
    padding: 3,
    gap: 4,
  },
  segmentTab: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 7,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  segmentTabLabel: {
    fontSize: 13,
  },
  searchToolbar: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 13,
  },
  splitRoot: {
    gap: 14,
  },
  splitCompact: {
    flexDirection: "column",
  },
  splitWide: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  splitSidebarCompact: {
    gap: 8,
  },
  splitSidebarWide: {
    flexShrink: 0,
    gap: 8,
  },
  splitDetail: {
    flex: 1,
    minWidth: 0,
    gap: 10,
  },
  pillBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  pillBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  pillBadgeTruncate: {
    maxWidth: 160,
  },
  activeTabsSection: {
    gap: 6,
  },
  activeTabsLabel: {
    fontSize: 11,
    fontWeight: "500",
  },
  activePillsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  activeTabPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 4,
    maxWidth: 220,
  },
  activeTabTitle: {
    fontSize: 12,
    flexShrink: 1,
  },
  instancesList: {
    borderTopWidth: 1,
    paddingTop: 6,
    gap: 4,
  },
  instanceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  instanceLabel: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  instanceStatus: {
    fontSize: 11,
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
  bannerActionCompact: {
    paddingHorizontal: 8,
    paddingVertical: 4,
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
