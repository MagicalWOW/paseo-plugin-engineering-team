import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import {
  type ComponentType,
  type ReactNode,
  type RefAttributes,
  useEffect,
  useRef,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ViewProps,
} from "react-native";
import { useTeamTranslation } from "./i18n";

type HostPlatform = PluginHostProps["layout"]["platform"];

interface WebKeyDownEvent {
  key?: string;
  defaultPrevented?: boolean;
  preventDefault?: () => void;
  stopPropagation?: () => void;
  nativeEvent?: {
    key?: string;
    defaultPrevented?: boolean;
  };
}

type FocusableViewHandle = View & {
  focus?: () => void;
};

type KeyAwareViewProps = ViewProps & {
  onKeyDown?: (event: WebKeyDownEvent) => void;
};

const KeyAwareView = View as unknown as ComponentType<
  KeyAwareViewProps & RefAttributes<FocusableViewHandle>
>;

/** Returns true when TeamDialog renders its wide pane-scoped web/Electron overlay. */
export function shouldUseWideTeamDialog(
  compact: boolean,
  platform: HostPlatform,
): boolean {
  return !compact && platform === "web";
}

export interface TeamDialogProps {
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
}

export function TeamDialog({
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
}: TeamDialogProps) {
  const { t } = useTeamTranslation();
  const visible = open && !suspended;
  const useWideOverlay = shouldUseWideTeamDialog(compact, platform);
  const isConfirming = Boolean(confirmation);
  const dialogRef = useRef<FocusableViewHandle | null>(null);

  useEffect(() => {
    if (!visible || !useWideOverlay) return;
    const timer = setTimeout(() => {
      dialogRef.current?.focus?.();
    }, 0);
    return () => clearTimeout(timer);
  }, [visible, useWideOverlay, isConfirming]);

  if (!useWideOverlay) {
    return (
      <Modal
        title={title}
        icon={icon}
        open={visible}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && visible) {
            onRequestClose();
          }
        }}
      >
        <Modal.Content
          key={isConfirming ? "confirm" : "content"}
          contentContainerStyle={[
            styles.nativeContent,
            compact ? styles.nativeContentCompact : styles.nativeContentWide,
          ]}
        >
          {isConfirming ? (
            confirmation
          ) : (
            <>
              {subtitle ? (
                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={[
                    styles.nativeSubtitle,
                    { color: theme.colors.foregroundMuted },
                  ]}
                >
                  {subtitle}
                </Text>
              ) : null}
              {children}
              {footer ? (
                <View
                  style={[
                    styles.nativeFooter,
                    { borderTopColor: theme.colors.border },
                  ]}
                >
                  {footer}
                </View>
              ) : null}
            </>
          )}
        </Modal.Content>
      </Modal>
    );
  }

  if (!visible) {
    return null;
  }

  function handleKeyDown(event: WebKeyDownEvent) {
    const key = event.key ?? event.nativeEvent?.key;
    if (key !== "Escape") return;
    const alreadyHandled =
      Boolean(event.defaultPrevented) ||
      Boolean(event.nativeEvent?.defaultPrevented);
    if (alreadyHandled) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    onRequestClose();
  }

  return (
    <KeyAwareView
      style={styles.overlayRoot}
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
          {
            maxWidth,
            backgroundColor: theme.colors.surface0,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View
          style={[
            styles.header,
            {
              backgroundColor: theme.colors.surface0,
              borderBottomColor: theme.colors.border,
            },
          ]}
        >
          <View style={styles.headerTitleRow}>
            {icon ? <View style={styles.headerIcon}>{icon}</View> : null}
            <View style={styles.headerTitleCol}>
              <Text
                numberOfLines={1}
                style={[styles.headerTitle, { color: theme.colors.foreground }]}
              >
                {title}
              </Text>
              {subtitle ? (
                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={[
                    styles.headerSubtitle,
                    { color: theme.colors.foregroundMuted },
                  ]}
                >
                  {subtitle}
                </Text>
              ) : null}
            </View>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("common.close")}
            hitSlop={6}
            onPress={onRequestClose}
            style={({ pressed }) => [
              styles.closeButton,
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
            contentContainerStyle={styles.confirmationContent}
            keyboardShouldPersistTaps="handled"
          >
            {confirmation}
          </ScrollView>
        ) : (
          <>
            <ScrollView
              key="content"
              style={styles.bodyScroll}
              contentContainerStyle={styles.bodyContent}
              keyboardShouldPersistTaps="handled"
            >
              {children}
            </ScrollView>

            {footer ? (
              <View
                style={[
                  styles.stickyFooter,
                  {
                    backgroundColor: theme.colors.surface0,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                {footer}
              </View>
            ) : null}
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
  const { t } = useTeamTranslation();
  const resolvedTitle = title ?? t("dialog.discardTitle");
  const resolvedKeepLabel = keepLabel ?? t("dialog.keepEditing");
  const resolvedDiscardLabel = discardLabel ?? t("dialog.discard");
  const resolvedSaveLabel = saveLabel ?? t("dialog.saveAndClose");
  const isSaveDisabled = busy || saveDisabled;

  return (
    <View
      style={[
        styles.confirmCard,
        compact ? styles.confirmCardCompact : styles.confirmCardWide,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View style={styles.confirmHeader}>
        <View
          style={[
            styles.confirmIconBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusWarning,
            },
          ]}
        >
          <Icon
            name="AlertTriangle"
            size={18}
            color={theme.colors.statusWarning}
          />
        </View>
        <View style={styles.confirmTextCol}>
          <Text
            accessibilityRole="header"
            style={[styles.confirmTitle, { color: theme.colors.foreground }]}
          >
            {resolvedTitle}
          </Text>
          <Text
            style={[
              styles.confirmMessage,
              { color: theme.colors.foregroundMuted },
            ]}
          >
            {message}
          </Text>
        </View>
      </View>

      <View
        style={[
          styles.confirmActions,
          compact ? styles.confirmActionsCompact : styles.confirmActionsWide,
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={onKeepEditing}
          style={({ pressed }) => [
            styles.confirmButton,
            compact ? styles.confirmButtonCompact : null,
            styles.confirmBorderedButton,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
              opacity: busy ? 0.6 : pressed ? 0.85 : 1,
            },
          ]}
        >
          <Text
            style={[styles.confirmButtonText, { color: theme.colors.foreground }]}
          >
            {resolvedKeepLabel}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={onDiscard}
          style={({ pressed }) => [
            styles.confirmButton,
            compact ? styles.confirmButtonCompact : null,
            styles.confirmBorderedButton,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.statusDanger,
              opacity: busy ? 0.6 : pressed ? 0.85 : 1,
            },
          ]}
        >
          <Text
            style={[
              styles.confirmButtonText,
              { color: theme.colors.statusDanger },
            ]}
          >
            {resolvedDiscardLabel}
          </Text>
        </Pressable>

        {onSave ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: isSaveDisabled, busy }}
            disabled={isSaveDisabled}
            onPress={() => {
              if (!isSaveDisabled) {
                void onSave();
              }
            }}
            style={({ pressed }) => [
              styles.confirmButton,
              compact ? styles.confirmButtonCompact : null,
              {
                backgroundColor: theme.colors.accent,
                opacity: isSaveDisabled ? 0.6 : pressed ? 0.88 : 1,
              },
            ]}
          >
            {busy ? (
              <ActivityIndicator
                size="small"
                color={theme.colors.accentForeground}
              />
            ) : (
              <Icon
                name="Check"
                size={15}
                color={theme.colors.accentForeground}
              />
            )}
            <Text
              style={[
                styles.confirmButtonText,
                { color: theme.colors.accentForeground },
              ]}
            >
              {resolvedSaveLabel}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  nativeContent: {
    gap: 18,
  },
  nativeContentCompact: {
    padding: 16,
  },
  nativeContentWide: {
    padding: 24,
  },
  nativeSubtitle: {
    fontSize: 12,
  },
  nativeFooter: {
    borderTopWidth: 1,
    paddingTop: 14,
  },
  overlayRoot: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: "center",
    alignItems: "center",
    padding: 24,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0, 0, 0, 0.55)",
  },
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
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
    paddingHorizontal: 24,
    paddingVertical: 16,
    borderBottomWidth: 1,
  },
  headerTitleRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  headerIcon: {
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  headerTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  headerTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  headerSubtitle: {
    fontSize: 12,
  },
  closeButton: {
    width: 34,
    height: 34,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  bodyScroll: {
    flexShrink: 1,
    minHeight: 0,
  },
  bodyContent: {
    padding: 24,
    gap: 18,
  },
  confirmationContent: {
    padding: 24,
    alignItems: "center",
  },
  stickyFooter: {
    paddingHorizontal: 24,
    paddingVertical: 14,
    borderTopWidth: 1,
  },
  confirmCard: {
    width: "100%",
    borderWidth: 1,
    borderRadius: 12,
  },
  confirmCardCompact: {
    padding: 16,
    gap: 16,
  },
  confirmCardWide: {
    maxWidth: 560,
    alignSelf: "center",
    padding: 20,
    gap: 20,
  },
  confirmHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
  },
  confirmIconBadge: {
    width: 36,
    height: 36,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  confirmTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 6,
  },
  confirmTitle: {
    fontSize: 16,
    fontWeight: "600",
  },
  confirmMessage: {
    fontSize: 14,
    lineHeight: 20,
  },
  confirmActions: {
    gap: 10,
  },
  confirmActionsCompact: {
    flexDirection: "column",
    alignItems: "stretch",
  },
  confirmActionsWide: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
  },
  confirmButton: {
    minHeight: 40,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  confirmButtonCompact: {
    minHeight: 44,
    paddingVertical: 11,
  },
  confirmBorderedButton: {
    borderWidth: 1,
  },
  confirmButtonText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
