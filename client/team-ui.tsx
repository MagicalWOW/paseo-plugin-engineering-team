import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { type ReactNode, useEffect, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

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
  slug: string;
  activeCount: number;
  selected: boolean;
  onSelect(): void;
  onInsertMention?: () => void;
  countLabel?: string;
  accessibilityLabel?: string;
}

export function GuildChip({
  theme,
  name,
  slug,
  activeCount,
  selected,
  onSelect,
  onInsertMention,
  countLabel,
  accessibilityLabel,
}: GuildChipProps) {
  const displayCount = countLabel ?? `${activeCount} active`;
  const containerStyle = [
    styles.guildChip,
    onInsertMention ? styles.guildChipWithMention : styles.guildChipSimple,
    {
      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
      borderColor: selected ? theme.colors.accent : theme.colors.border,
    },
  ];

  if (!onInsertMention) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected }}
        onPress={onSelect}
        style={containerStyle}
      >
        <Icon name="Tag" size={11} color={theme.colors.accent} />
        <Text style={[styles.guildChipName, { color: theme.colors.foreground }]}>
          {name}
        </Text>
        <Text style={[styles.guildChipCount, { color: theme.colors.foregroundMuted }]}>
          {displayCount}
        </Text>
      </Pressable>
    );
  }

  return (
    <View style={containerStyle}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={{ selected }}
        onPress={onSelect}
        style={styles.guildChipMainPress}
      >
        <Icon name="Tag" size={11} color={theme.colors.accent} />
        <Text style={[styles.guildChipName, { color: theme.colors.foreground }]}>
          {name}
        </Text>
        <Text style={[styles.guildChipCount, { color: theme.colors.foregroundMuted }]}>
          {displayCount}
        </Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Insert @${slug}`}
        onPress={onInsertMention}
        style={[
          styles.guildMentionButton,
          { backgroundColor: theme.colors.surface0 },
        ]}
      >
        <Text style={[styles.guildMentionText, { color: theme.colors.foregroundMuted }]}>
          @
        </Text>
      </Pressable>
    </View>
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

  const mainContent = (
    <>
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
    </>
  );

  const topContent = (
    <>
      <View style={styles.engineerRowMain}>{mainContent}</View>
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
  expanded: boolean;
  accessibilityLabel: string;
  onToggle(): void;
}

export function CollapsibleSectionHeader({
  theme,
  title,
  summaryLabel,
  summaryTone,
  expanded,
  accessibilityLabel,
  onToggle,
}: CollapsibleSectionHeaderProps) {
  const isQuietActive =
    summaryTone === "active" && summaryLabel === "All active";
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
            isQuietActive ? styles.disclosureSummaryQuiet : null,
            {
              backgroundColor:
                isQuietActive || summaryTone === "off"
                  ? "transparent"
                  : theme.colors.surface2,
              borderColor: isQuietActive
                ? "transparent"
                : theme.colors.border,
            },
          ]}
        >
          <View
            style={[
              styles.disclosureSummaryDot,
              {
                backgroundColor: dotColor,
                opacity: isQuietActive ? 0.65 : 1,
              },
            ]}
          />
          <Text
            style={[
              styles.disclosureSummaryText,
              isQuietActive ? styles.disclosureSummaryTextQuiet : null,
              {
                color:
                  isQuietActive || summaryTone === "off"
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
  },
  guildChipSimple: {
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  guildChipWithMention: {
    gap: 6,
    paddingLeft: 9,
    paddingRight: 5,
    paddingVertical: 4,
  },
  guildChipMainPress: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  guildChipName: {
    fontSize: 12,
    fontWeight: "500",
  },
  guildChipCount: {
    fontSize: 11,
  },
  guildMentionButton: {
    paddingHorizontal: 5,
    paddingVertical: 2,
    borderRadius: 999,
  },
  guildMentionText: {
    fontSize: 10,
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
