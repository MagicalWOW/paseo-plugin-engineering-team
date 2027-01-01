import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { type ComponentType, type ReactNode, type RefAttributes, useEffect, useRef } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type ViewProps } from "react-native";
import { useFactoryTranslation } from "./i18n";

type HostPlatform = PluginHostProps["layout"]["platform"];

interface WebKeyDownEvent {
  key?: string;
  defaultPrevented?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
  nativeEvent?: { key?: string; defaultPrevented?: boolean };
}

type FocusableViewHandle = View & { focus?: () => void };

const KeyAwareView = View as unknown as ComponentType<
  ViewProps & { onKeyDown?: (event: WebKeyDownEvent) => void } & RefAttributes<FocusableViewHandle>
>;

/** Returns true when FactoryDialog renders its wide pane-scoped web/Electron overlay. */
export function shouldUseWideFactoryDialog(compact: boolean, platform: HostPlatform): boolean {
  return !compact && platform === "web";
}

export interface FactoryDialogProps {
  title: string;
  subtitle?: string;
  icon?: ReactNode;
  open: boolean;
  /** Hide the dialog without unmounting caller state (e.g. while a nested editor is open). */
  suspended?: boolean;
  onRequestClose(): void;
  theme: PluginTheme;
  compact: boolean;
  platform: HostPlatform;
  children: ReactNode;
  footer?: ReactNode;
  /** When provided, replaces the dialog body and footer with an in-place confirmation view. */
  confirmation?: ReactNode;
  maxWidth?: number;
  /** Stretch dialog height near full viewport on wide screens (e.g. for file editors). */
  fullHeight?: boolean;
}

export function FactoryDialog({
  title,
  subtitle,
  icon,
  open,
  suspended = false,
  onRequestClose,
  theme,
  compact,
  platform,
  children,
  footer,
  confirmation,
  maxWidth = 1040,
  fullHeight = false,
}: FactoryDialogProps) {
  const { t } = useFactoryTranslation();
  const visible = open && !suspended;
  const useWideOverlay = shouldUseWideFactoryDialog(compact, platform);
  const isConfirming = Boolean(confirmation);
  const dialogRef = useRef<FocusableViewHandle | null>(null);

  useEffect(() => {
    if (!visible || !useWideOverlay) return;
    const timer = setTimeout(() => dialogRef.current?.focus?.(), 0);
    return () => clearTimeout(timer);
  }, [visible, useWideOverlay, isConfirming]);

  const subtitleNode = subtitle ? (
    <Text
      numberOfLines={1}
      ellipsizeMode="middle"
      style={[styles.subtitleText, { color: theme.colors.foregroundMuted }]}
    >
      {subtitle}
    </Text>
  ) : null;

  if (!useWideOverlay) {
    return (
      <Modal
        title={title}
        icon={icon}
        open={visible}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && visible) onRequestClose();
        }}
      >
        <Modal.Content
          key={isConfirming ? "confirm" : "content"}
          contentContainerStyle={[styles.nativeContent, compact ? styles.pad16 : styles.pad24]}
        >
          {isConfirming ? (
            confirmation
          ) : (
            <>
              {subtitleNode}
              {children}
              {footer ? (
                <View style={[styles.nativeFooter, { borderTopColor: theme.colors.border }]}>
                  {footer}
                </View>
              ) : null}
            </>
          )}
        </Modal.Content>
      </Modal>
    );
  }

  if (!visible) return null;

  function handleKeyDown(event: WebKeyDownEvent) {
    const key = event.key ?? event.nativeEvent?.key;
    if (key !== "Escape" || event.defaultPrevented || event.nativeEvent?.defaultPrevented) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    onRequestClose();
  }

  const surfaceChrome = {
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
  };

  return (
    <KeyAwareView
      style={[styles.overlayRoot, fullHeight ? styles.pad16 : null]}
      pointerEvents="box-none"
      onKeyDown={handleKeyDown}
    >
      <Pressable
        accessible={false}
        aria-hidden
        tabIndex={-1}
        onPress={onRequestClose}
        style={styles.backdrop}
      />

      <KeyAwareView
        ref={dialogRef}
        role="dialog"
        aria-modal
        aria-label={title}
        tabIndex={-1}
        style={[
          styles.dialogCard,
          fullHeight ? styles.dialogCardFullHeight : null,
          { maxWidth },
          surfaceChrome,
        ]}
      >
        <View style={[styles.row, styles.header, surfaceChrome]}>
          <View style={[styles.row, styles.flexMin0, styles.gap10]}>
            {icon ? <View style={styles.centered}>{icon}</View> : null}
            <View style={[styles.flexMin0, styles.titleCol]}>
              <Text numberOfLines={1} style={[styles.titleText, { color: theme.colors.foreground }]}>
                {title}
              </Text>
              {subtitleNode}
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            hitSlop={6}
            onPress={onRequestClose}
            style={({ pressed }) => [
              styles.closeButton,
              styles.centered,
              {
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                borderColor: pressed ? theme.colors.border : "transparent",
              },
            ]}
          >
            <Icon name="X" size={16} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        {isConfirming ? (
          <ScrollView
            key="confirm"
            style={styles.bodyScroll}
            contentContainerStyle={[styles.pad24, styles.alignCenter]}
            keyboardShouldPersistTaps="handled"
          >
            {confirmation}
          </ScrollView>
        ) : (
          <>
            <ScrollView
              key="content"
              style={[styles.bodyScroll, fullHeight ? styles.flexOne : null]}
              contentContainerStyle={[
                styles.nativeContent,
                styles.pad24,
                fullHeight ? styles.flexGrowOne : null,
              ]}
              keyboardShouldPersistTaps="handled"
            >
              {children}
            </ScrollView>

            {footer ? <View style={[styles.stickyFooter, surfaceChrome]}>{footer}</View> : null}
          </>
        )}
      </KeyAwareView>
    </KeyAwareView>
  );
}

export interface DiscardConfirmationProps {
  title?: string;
  message: string;
  theme: PluginTheme;
  compact: boolean;
  busy?: boolean;
  keepLabel?: string;
  discardLabel?: string;
  saveLabel?: string;
  saveDisabled?: boolean;
  onKeepEditing(): void;
  onDiscard(): void;
  onSave?: () => void | Promise<void>;
}

interface ConfirmActionItem {
  key: string;
  label: string;
  fg: string;
  bg: string;
  border?: string;
  disabled?: boolean;
  isSave?: boolean;
  onPress(): void;
}

export function DiscardConfirmation({
  title,
  message,
  theme,
  compact,
  busy = false,
  keepLabel,
  discardLabel,
  saveLabel,
  saveDisabled = false,
  onKeepEditing,
  onDiscard,
  onSave,
}: DiscardConfirmationProps) {
  const { t } = useFactoryTranslation();
  const isSaveDisabled = busy || saveDisabled;

  const actions: ConfirmActionItem[] = [
    {
      key: "keep",
      label: keepLabel ?? t("dialog.keepEditing"),
      fg: theme.colors.foreground,
      bg: theme.colors.surface2,
      border: theme.colors.border,
      onPress: onKeepEditing,
    },
    {
      key: "discard",
      label: discardLabel ?? t("dialog.discard"),
      fg: theme.colors.statusDanger,
      bg: theme.colors.surface2,
      border: theme.colors.statusDanger,
      onPress: onDiscard,
    },
    ...(onSave
      ? [
          {
            key: "save",
            label: saveLabel ?? t("dialog.saveAndClose"),
            fg: theme.colors.accentForeground,
            bg: theme.colors.accent,
            disabled: isSaveDisabled,
            isSave: true,
            onPress: () => {
              if (!isSaveDisabled) void onSave();
            },
          },
        ]
      : []),
  ];

  return (
    <View
      style={[
        styles.confirmCard,
        compact ? styles.confirmCardCompact : styles.confirmCardWide,
        { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
      ]}
    >
      <View style={styles.confirmHeader}>
        <View
          style={[
            styles.confirmIconBadge,
            styles.centered,
            { backgroundColor: theme.colors.surface2, borderColor: theme.colors.statusWarning },
          ]}
        >
          <Icon name="AlertTriangle" size={18} color={theme.colors.statusWarning} />
        </View>
        <View style={[styles.flexMin0, styles.confirmTextCol]}>
          <Text accessibilityRole="header" style={[styles.titleText, { color: theme.colors.foreground }]}>
            {title ?? t("dialog.discardTitle")}
          </Text>
          <Text style={[styles.confirmMessage, { color: theme.colors.foregroundMuted }]}>
            {message}
          </Text>
        </View>
      </View>

      <View
        style={[
          styles.gap10,
          compact ? styles.confirmActionsCompact : styles.confirmActionsWide,
        ]}
      >
        {actions.map((action) => {
          const disabled = action.disabled ?? busy;
          const a11yState = action.isSave ? { disabled, busy } : { disabled };
          return (
            <Pressable
              key={action.key}
              accessibilityRole="button"
              accessibilityState={a11yState}
              disabled={disabled}
              onPress={action.onPress}
              style={({ pressed }) => [
                styles.row,
                styles.confirmButton,
                compact ? styles.confirmButtonCompact : null,
                action.border ? styles.bordered : null,
                {
                  backgroundColor: action.bg,
                  borderColor: action.border,
                  opacity: disabled ? 0.6 : pressed ? (action.isSave ? 0.88 : 0.85) : 1,
                },
              ]}
            >
              {action.isSave ? (
                busy ? (
                  <ActivityIndicator size="small" color={action.fg} />
                ) : (
                  <Icon name="Check" size={15} color={action.fg} />
                )
              ) : null}
              <Text style={[styles.confirmButtonText, { color: action.fg }]}>{action.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center" },
  flexOne: { flex: 1 },
  flexGrowOne: { flexGrow: 1 },
  flexMin0: { flex: 1, minWidth: 0 },
  alignCenter: { alignItems: "center" },
  bordered: { borderWidth: 1 },
  gap10: { gap: 10 },
  pad16: { padding: 16 },
  pad24: { padding: 24 },
  centered: { flexShrink: 0, alignItems: "center", justifyContent: "center" },
  titleText: { fontSize: 16, fontWeight: "600" },
  subtitleText: { fontSize: 12 },
  nativeContent: { gap: 18 },
  nativeFooter: { borderTopWidth: 1, paddingTop: 14 },
  overlayRoot: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  backdrop: { ...StyleSheet.absoluteFillObject, backgroundColor: "rgba(0, 0, 0, 0.55)" },
  dialogCard: {
    width: "100%",
    maxHeight: "90%",
    borderWidth: 1,
    borderRadius: 14,
    overflow: "hidden",
    shadowColor: "#000000",
    shadowOpacity: 0.28,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
  },
  dialogCardFullHeight: { height: "92%", maxHeight: "94%" },
  header: {
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 24,
    paddingVertical: 16,
    borderBottomWidth: 1,
  },
  titleCol: { gap: 2 },
  closeButton: { width: 34, height: 34, borderRadius: 8, borderWidth: 1 },
  bodyScroll: { flexShrink: 1, minHeight: 0 },
  stickyFooter: { paddingHorizontal: 24, paddingVertical: 14, borderTopWidth: 1 },
  confirmCard: { width: "100%", borderWidth: 1, borderRadius: 12 },
  confirmCardCompact: { padding: 16, gap: 16 },
  confirmCardWide: { maxWidth: 560, alignSelf: "center", padding: 20, gap: 20 },
  confirmHeader: { flexDirection: "row", alignItems: "flex-start", gap: 12 },
  confirmIconBadge: { width: 36, height: 36, borderRadius: 10, borderWidth: 1 },
  confirmTextCol: { gap: 6 },
  confirmMessage: { fontSize: 14, lineHeight: 20 },
  confirmActionsCompact: { flexDirection: "column", alignItems: "stretch" },
  confirmActionsWide: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end" },
  confirmButton: {
    minHeight: 40,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    justifyContent: "center",
    gap: 6,
  },
  confirmButtonCompact: { minHeight: 44, paddingVertical: 11 },
  confirmButtonText: { fontSize: 13, fontWeight: "600" },
});
