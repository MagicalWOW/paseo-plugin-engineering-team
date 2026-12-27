import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { journalListRpc } from "../shared/rpc";
import type {
  JournalChange,
  JournalEntry,
  KnowledgeTarget,
} from "../shared/types";
import {
  defaultEnglishT,
  type TeamTranslator,
  useTeamTranslation,
} from "./i18n";
import {
  formatKnowledgeFileLabel,
  getErrorMessage,
  isConflictError,
  knowledgeTargetSignature,
  normalizeKnowledgeTarget,
  useJournalEntry,
  useJournalList,
  useJournalUndo,
} from "./knowledge-data";
import { MONOSPACE_FONT } from "./team-ui";

export interface JournalViewProps {
  hostId: string;
  target: KnowledgeTarget;
  theme: PluginTheme;
  compact: boolean;
  active?: boolean;
}

type DiffLine =
  | { kind: "context"; text: string }
  | { kind: "add"; text: string }
  | { kind: "remove"; text: string }
  | { kind: "ellipsis"; omitted: number };

const MAX_LCS_LINES = 400;
const MAX_LCS_CELLS = 80_000;
const MAX_FALLBACK_PREVIEW_LINES = 120;
const CONTEXT_RADIUS = 3;
const EMPTY_ENTRIES: JournalEntry[] = [];
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function splitLines(text: string | null): string[] {
  if (text === null || text.length === 0) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

function computeBoundedLineDiff(
  before: string | null,
  after: string | null,
):
  | { mode: "diff"; lines: DiffLine[] }
  | {
      mode: "stacked";
      beforeLines: string[];
      afterLines: string[];
      beforeMissing: boolean;
      afterMissing: boolean;
    } {
  const a = splitLines(before);
  const b = splitLines(after);

  // Trim identical prefix and suffix before applying the LCS budget so small
  // edits to large files still produce a real unified diff.
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);

  if (midA.length === 0 && midB.length === 0) {
    return { mode: "diff", lines: [] };
  }

  if (
    midA.length + midB.length > MAX_LCS_LINES ||
    midA.length * midB.length > MAX_LCS_CELLS
  ) {
    return {
      mode: "stacked",
      beforeLines: a,
      afterLines: b,
      beforeMissing: before === null,
      afterMissing: after === null,
    };
  }

  const m = midA.length;
  const n = midB.length;
  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride;
    const nextOff = rowOff + stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (midA[i] === midB[j]) {
        dp[rowOff + j] = dp[nextOff + j + 1] + 1;
      } else {
        const down = dp[nextOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const midRaw: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      midRaw.push({ kind: "context", text: midA[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      midRaw.push({ kind: "remove", text: midA[i] });
      i += 1;
    } else {
      midRaw.push({ kind: "add", text: midB[j] });
      j += 1;
    }
  }
  while (i < m) {
    midRaw.push({ kind: "remove", text: midA[i] });
    i += 1;
  }
  while (j < n) {
    midRaw.push({ kind: "add", text: midB[j] });
    j += 1;
  }

  const collapsed: DiffLine[] = [];

  if (prefixLen > CONTEXT_RADIUS) {
    collapsed.push({ kind: "ellipsis", omitted: prefixLen - CONTEXT_RADIUS });
  }
  const prefixContextStart = Math.max(0, prefixLen - CONTEXT_RADIUS);
  for (let p = prefixContextStart; p < prefixLen; p += 1) {
    collapsed.push({ kind: "context", text: a[p] });
  }

  // Collapse long unchanged context spans inside the middle region.
  const keep = new Uint8Array(midRaw.length);
  for (let idx = 0; idx < midRaw.length; idx += 1) {
    if (midRaw[idx].kind !== "context") {
      const start = Math.max(0, idx - CONTEXT_RADIUS);
      const end = Math.min(midRaw.length - 1, idx + CONTEXT_RADIUS);
      for (let k = start; k <= end; k += 1) {
        keep[k] = 1;
      }
    }
  }

  let omitted = 0;
  for (let idx = 0; idx < midRaw.length; idx += 1) {
    if (keep[idx] === 1) {
      if (omitted > 0) {
        collapsed.push({ kind: "ellipsis", omitted });
        omitted = 0;
      }
      collapsed.push(midRaw[idx]);
    } else {
      omitted += 1;
    }
  }
  if (omitted > 0) {
    collapsed.push({ kind: "ellipsis", omitted });
  }

  const suffixContextCount = Math.min(suffixLen, CONTEXT_RADIUS);
  const suffixStart = a.length - suffixLen;
  for (let s = 0; s < suffixContextCount; s += 1) {
    collapsed.push({ kind: "context", text: a[suffixStart + s] });
  }
  if (suffixLen > CONTEXT_RADIUS) {
    collapsed.push({ kind: "ellipsis", omitted: suffixLen - CONTEXT_RADIUS });
  }

  return { mode: "diff", lines: collapsed };
}

const SOURCE_META_SPECS = {
  ui: { key: "journal.sourceUi", icon: "Pencil" },
  agent: { key: "journal.sourceAgent", icon: "Bot" },
  disk: { key: "journal.sourceDisk", icon: "HardDrive" },
  dream: { key: "journal.sourceDream", icon: "Sparkles" },
  undo: { key: "common.undo", icon: "RotateCcw" },
} as const;

function formatSourceMeta(
  source: JournalEntry["source"],
  t: TeamTranslator = defaultEnglishT,
): {
  label: string;
  icon: string;
} {
  const spec = SOURCE_META_SPECS[source];
  return { label: t(spec.key), icon: spec.icon };
}

function formatTimestamp(ms: number, locale?: string): string {
  try {
    const cacheKey = locale ?? "";
    let formatter = dateFormatterCache.get(cacheKey);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(locale || undefined, {
        dateStyle: "short",
        timeStyle: "medium",
      });
      if (dateFormatterCache.size >= 8) dateFormatterCache.clear();
      dateFormatterCache.set(cacheKey, formatter);
    }
    return formatter.format(ms);
  } catch {
    return String(ms);
  }
}

function formatEnabledLabel(
  value: boolean | undefined,
  t: TeamTranslator = defaultEnglishT,
): string {
  if (value === true) return t("common.active");
  if (value === false) return t("common.pending");
  return t("journal.enabledUnset");
}

function describeChangeKind(
  change: JournalChange,
  t: TeamTranslator = defaultEnglishT,
): string {
  if (change.before === null && change.after !== null) return t("journal.kindCreated");
  if (change.before !== null && change.after === null) return t("journal.kindDeleted");
  if (change.before !== change.after) return t("journal.kindModified");
  if (change.beforeEnabled !== change.afterEnabled) return t("journal.kindActivation");
  return t("journal.kindUpdated");
}

function StackedPreviewSection({
  heading,
  headingColor,
  text,
  textColor,
  remainingLines,
  theme,
  t,
}: {
  heading: string;
  headingColor: string;
  text: string;
  textColor: string;
  remainingLines: number;
  theme: PluginTheme;
  t: TeamTranslator;
}) {
  return (
    <View style={styles.stackedSection}>
      <Text style={[styles.stackedHeading, { color: headingColor }]}>{heading}</Text>
      <View
        style={[
          styles.stackedCodeBox,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Text style={[styles.diffLine, { color: textColor }]}>{text}</Text>
        {remainingLines > 0 ? (
          <Text
            style={[styles.diffEllipsis, { color: theme.colors.foregroundMuted }]}
          >
            {t("journal.moreLines", { count: remainingLines })}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const ChangeDiffCard = memo(function ChangeDiffCard({
  change,
  theme,
  t,
}: {
  change: JournalChange;
  theme: PluginTheme;
  t: TeamTranslator;
}) {
  const fileLabel = formatKnowledgeFileLabel(change.file);
  const changeKind = describeChangeKind(change, t);
  const hasActivationChange =
    change.beforeEnabled !== undefined || change.afterEnabled !== undefined;
  const hasTextDiff = change.before !== change.after;
  const diff = useMemo(() => {
    if (!hasTextDiff) return null;
    const raw = computeBoundedLineDiff(change.before, change.after);
    if (raw.mode === "diff") return raw;
    return {
      ...raw,
      beforePreview: raw.beforeLines.slice(0, MAX_FALLBACK_PREVIEW_LINES).join("\n"),
      afterPreview: raw.afterLines.slice(0, MAX_FALLBACK_PREVIEW_LINES).join("\n"),
    };
  }, [change.after, change.before, hasTextDiff]);

  return (
    <View
      style={[
        styles.changeCard,
        {
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <View
        style={[
          styles.changeHeader,
          {
            backgroundColor: theme.colors.surface1,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={[styles.changeFileName, { color: theme.colors.foreground }]}
        >
          {fileLabel}
        </Text>
        <View
          style={[
            styles.changeBadge,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text
            style={[styles.changeBadgeText, { color: theme.colors.foregroundMuted }]}
          >
            {changeKind}
          </Text>
        </View>
      </View>

      {hasActivationChange ? (
        <View
          style={[
            styles.activationRow,
            { borderBottomColor: hasTextDiff ? theme.colors.border : "transparent" },
          ]}
        >
          <Icon name="ShieldCheck" size={13} color={theme.colors.accent} />
          <Text style={[styles.activationText, { color: theme.colors.foreground }]}>
            {t("journal.activationTransition", {
              before: formatEnabledLabel(change.beforeEnabled, t),
              after: formatEnabledLabel(change.afterEnabled, t),
            })}
          </Text>
        </View>
      ) : null}

      {diff ? (
        diff.mode === "diff" ? (
          <View style={styles.diffBody}>
            {diff.lines.length === 0 ? (
              <Text
                style={[styles.diffEmptyText, { color: theme.colors.foregroundMuted }]}
              >
                {t("journal.noLineChanges")}
              </Text>
            ) : (
              diff.lines.map((line, index) => {
                if (line.kind === "ellipsis") {
                  return (
                    <Text
                      key={`e-${index}`}
                      style={[
                        styles.diffEllipsis,
                        {
                          color: theme.colors.foregroundMuted,
                          backgroundColor: theme.colors.surface1,
                        },
                      ]}
                    >
                      {t("journal.unchangedLines", { count: line.omitted })}
                    </Text>
                  );
                }

                const prefix =
                  line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  ";
                const textColor =
                  line.kind === "add"
                    ? theme.colors.statusSuccess
                    : line.kind === "remove"
                      ? theme.colors.statusDanger
                      : theme.colors.foregroundMuted;

                return (
                  <Text
                    key={`l-${index}`}
                    style={[
                      styles.diffLine,
                      {
                        color: textColor,
                        backgroundColor:
                          line.kind === "context"
                            ? "transparent"
                            : theme.colors.surface1,
                      },
                    ]}
                  >
                    {prefix}
                    {line.text}
                  </Text>
                );
              })
            )}
          </View>
        ) : (
          <View style={styles.stackedDiffBody}>
            <Text
              style={[styles.stackedHint, { color: theme.colors.foregroundMuted }]}
            >
              {t("journal.largeFileDiffHint", { max: MAX_FALLBACK_PREVIEW_LINES })}
            </Text>

            <StackedPreviewSection
              heading={t("journal.beforeLines", { count: diff.beforeLines.length })}
              headingColor={theme.colors.statusDanger}
              text={
                diff.beforeMissing
                  ? t("journal.fileDidNotExist")
                  : diff.beforeLines.length === 0
                    ? t("journal.emptyFile")
                    : diff.beforePreview
              }
              textColor={theme.colors.foregroundMuted}
              remainingLines={diff.beforeLines.length - MAX_FALLBACK_PREVIEW_LINES}
              theme={theme}
              t={t}
            />

            <StackedPreviewSection
              heading={t("journal.afterLines", { count: diff.afterLines.length })}
              headingColor={theme.colors.statusSuccess}
              text={
                diff.afterMissing
                  ? t("journal.fileDeleted")
                  : diff.afterLines.length === 0
                    ? t("journal.emptyFile")
                    : diff.afterPreview
              }
              textColor={theme.colors.foreground}
              remainingLines={diff.afterLines.length - MAX_FALLBACK_PREVIEW_LINES}
              theme={theme}
              t={t}
            />
          </View>
        )
      ) : null}
    </View>
  );
});

export function JournalView({
  hostId,
  target,
  theme,
  compact,
  active = true,
}: JournalViewProps) {
  const { t, locale } = useTeamTranslation();
  const toast = useToast();
  const targetSig = knowledgeTargetSignature(hostId, target);
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetSig captures all normalized target fields
  const normalizedTarget = useMemo(() => normalizeKnowledgeTarget(target), [targetSig]);

  const listJournalRpc = useRpc(journalListRpc);
  const firstPageQuery = useJournalList(hostId, normalizedTarget, undefined, active);
  const undoMutation = useJournalUndo();

  const [extraEntries, setExtraEntries] = useState<JournalEntry[]>(EMPTY_ENTRIES);
  const [nextCursorOverride, setNextCursorOverride] = useState<string | null | undefined>(
    undefined,
  );
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);

  const targetSigRef = useRef(targetSig);
  targetSigRef.current = targetSig;
  const firstPageUpdatedAtRef = useRef(firstPageQuery.dataUpdatedAt);
  firstPageUpdatedAtRef.current = firstPageQuery.dataUpdatedAt;

  // Reset pagination and selection when switching target or host.
  useEffect(() => {
    setExtraEntries(EMPTY_ENTRIES);
    setNextCursorOverride(undefined);
    setLoadingMore(false);
    setLoadMoreError(null);
    setSelectedId(null);
    setUndoError(null);
  }, [targetSig]);

  // Reset extra pages when page 1 refreshes so newly recorded entries stay consistent.
  useEffect(() => {
    setExtraEntries(EMPTY_ENTRIES);
    setNextCursorOverride(undefined);
    setLoadMoreError(null);
  }, [firstPageQuery.dataUpdatedAt]);

  const entries = useMemo(() => {
    const first = firstPageQuery.data?.entries ?? EMPTY_ENTRIES;
    if (extraEntries.length === 0) return first;
    const seen = new Set(first.map((entry) => entry.id));
    const merged = [...first];
    for (const entry of extraEntries) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        merged.push(entry);
      }
    }
    return merged;
  }, [extraEntries, firstPageQuery.data?.entries]);

  const nextCursor =
    nextCursorOverride !== undefined
      ? nextCursorOverride
      : (firstPageQuery.data?.nextCursor ?? null);

  // Auto-select the newest entry if current selection is absent.
  useEffect(() => {
    if (entries.length === 0) {
      if (selectedId !== null) setSelectedId(null);
      return;
    }
    if (!selectedId || !entries.some((entry) => entry.id === selectedId)) {
      setSelectedId(entries[0].id);
      setUndoError(null);
    }
  }, [entries, selectedId]);

  const detailQuery = useJournalEntry(
    hostId,
    normalizedTarget,
    selectedId,
    active && Boolean(selectedId),
  );

  async function handleLoadMore() {
    if (!nextCursor || loadingMore) return;
    const capturedSig = targetSig;
    const capturedUpdatedAt = firstPageQuery.dataUpdatedAt;
    setLoadingMore(true);
    setLoadMoreError(null);
    try {
      const page = await listJournalRpc({
        target: normalizedTarget,
        cursor: nextCursor,
      });
      if (
        targetSigRef.current !== capturedSig ||
        firstPageUpdatedAtRef.current !== capturedUpdatedAt
      ) {
        return;
      }
      setExtraEntries((prev) => [...prev, ...page.entries]);
      setNextCursorOverride(page.nextCursor);
    } catch (error) {
      if (
        targetSigRef.current !== capturedSig ||
        firstPageUpdatedAtRef.current !== capturedUpdatedAt
      ) {
        return;
      }
      setLoadMoreError(getErrorMessage(error));
    } finally {
      if (targetSigRef.current === capturedSig) {
        setLoadingMore(false);
      }
    }
  }

  async function handleUndo(entry: JournalEntry) {
    if (!entry.canUndo || undoMutation.isPending) return;
    const capturedSig = targetSig;
    setUndoError(null);
    try {
      await undoMutation.mutateAsync({
        hostId,
        target: normalizedTarget,
        id: entry.id,
      });
      if (targetSigRef.current !== capturedSig) return;
      toast.show(t("journal.revertedToast"), { variant: "success" });
    } catch (error) {
      if (targetSigRef.current !== capturedSig) return;
      const rawMsg = getErrorMessage(error);
      const displayMsg = isConflictError(error)
        ? t("journal.cannotUndoConflict", { error: rawMsg })
        : rawMsg;
      setUndoError(displayMsg);
      toast.error(displayMsg);
    }
  }

  if (firstPageQuery.isLoading) {
    return (
      <View style={styles.centerBox}>
        <ActivityIndicator size="small" color={theme.colors.accent} />
        <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
          {t("journal.loadingHistory")}
        </Text>
      </View>
    );
  }

  if (firstPageQuery.error) {
    return (
      <View
        style={[
          styles.errorBanner,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.statusDanger,
          },
        ]}
      >
        <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
          {t("journal.loadHistoryError", {
            error: getErrorMessage(firstPageQuery.error),
          })}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void firstPageQuery.refetch()}
          style={[
            styles.smallButton,
            {
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Text style={[styles.smallButtonText, { color: theme.colors.foreground }]}>
            {t("common.retry")}
          </Text>
        </Pressable>
      </View>
    );
  }

  if (entries.length === 0) {
    return (
      <View
        style={[
          styles.emptyCard,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <Icon name="History" size={22} color={theme.colors.foregroundMuted} />
        <Text style={[styles.emptyTitle, { color: theme.colors.foreground }]}>
          {t("journal.emptyTitle")}
        </Text>
        <Text style={[styles.emptyHint, { color: theme.colors.foregroundMuted }]}>
          {t("journal.emptyHint")}
        </Text>
      </View>
    );
  }

  const activeEntry =
    detailQuery.data?.entry ??
    entries.find((entry) => entry.id === selectedId) ??
    null;

  return (
    <View style={[styles.root, compact ? styles.rootCompact : styles.rootWide]}>
      <View style={compact ? styles.listPaneCompact : styles.listPaneWide}>
        <View style={styles.paneHeader}>
          <Text style={[styles.paneTitle, { color: theme.colors.foregroundMuted }]}>
            {t("journal.changesCount", { count: entries.length })}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("journal.refreshHistory")}
            onPress={() => {
              void firstPageQuery.refetch();
              if (selectedId) {
                void detailQuery.refetch();
              }
            }}
            style={[
              styles.iconButton,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>

        <View style={styles.entriesList}>
          {entries.map((entry) => {
            const selected = entry.id === selectedId;
            const sourceMeta = formatSourceMeta(entry.source, t);
            const shownLabels = entry.files.slice(0, 2).map(formatKnowledgeFileLabel);
            const summaryFiles =
              entry.files.length <= 2
                ? shownLabels.join(", ")
                : `${shownLabels.join(", ")} +${entry.files.length - 2}`;

            return (
              <Pressable
                key={entry.id}
                accessibilityRole="button"
                onPress={() => {
                  setSelectedId(entry.id);
                  setUndoError(null);
                }}
                style={[
                  styles.entryRow,
                  {
                    backgroundColor: selected
                      ? theme.colors.surface2
                      : theme.colors.surface1,
                    borderColor: selected
                      ? theme.colors.accent
                      : theme.colors.border,
                  },
                ]}
              >
                <View style={styles.entryTopRow}>
                  <View
                    style={[
                      styles.sourceBadge,
                      {
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Icon
                      name={sourceMeta.icon}
                      size={11}
                      color={theme.colors.accent}
                    />
                    <Text
                      style={[
                        styles.sourceBadgeText,
                        { color: theme.colors.foreground },
                      ]}
                    >
                      {sourceMeta.label}
                    </Text>
                  </View>

                  <Text
                    numberOfLines={1}
                    style={[
                      styles.entryTimestamp,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {formatTimestamp(entry.at, locale)}
                  </Text>
                </View>

                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={[styles.entryFiles, { color: theme.colors.foreground }]}
                >
                  {summaryFiles || t("journal.noFilesListed")}
                </Text>

                {entry.agentId ? (
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.entryAgentId,
                      { color: theme.colors.foregroundMuted },
                    ]}
                  >
                    {t("journal.agentShort", { id: entry.agentId.slice(0, 8) })}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        {loadMoreError ? (
          <Text style={[styles.inlineError, { color: theme.colors.statusDanger }]}>
            {loadMoreError}
          </Text>
        ) : null}

        {nextCursor ? (
          <Pressable
            accessibilityRole="button"
            disabled={loadingMore}
            onPress={() => void handleLoadMore()}
            style={[
              styles.loadMoreButton,
              {
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                opacity: loadingMore ? 0.6 : 1,
              },
            ]}
          >
            {loadingMore ? (
              <ActivityIndicator size="small" color={theme.colors.accent} />
            ) : null}
            <Text style={[styles.smallButtonText, { color: theme.colors.foreground }]}>
              {loadingMore ? t("journal.loading") : t("journal.loadMore")}
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View
        style={[
          styles.detailPane,
          {
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
          },
        ]}
      >
        {!activeEntry ? (
          <Text style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}>
            {t("journal.selectEntryHint")}
          </Text>
        ) : (
          <>
            <View style={styles.detailHeader}>
              <View style={styles.detailTitleCol}>
                <Text
                  style={[styles.detailTitle, { color: theme.colors.foreground }]}
                >
                  {t("journal.sourceChangeTitle", {
                    source: formatSourceMeta(activeEntry.source, t).label,
                  })}
                </Text>
                <Text
                  style={[styles.detailSub, { color: theme.colors.foregroundMuted }]}
                >
                  {formatTimestamp(activeEntry.at, locale)}
                  {activeEntry.agentId
                    ? ` · ${t("journal.agentShort", { id: activeEntry.agentId.slice(0, 8) })}`
                    : ""}
                </Text>
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("journal.undoThisChangeA11y")}
                disabled={!activeEntry.canUndo || undoMutation.isPending}
                onPress={() => void handleUndo(activeEntry)}
                style={[
                  styles.undoButton,
                  {
                    backgroundColor: activeEntry.canUndo
                      ? theme.colors.accent
                      : theme.colors.surface2,
                    opacity: !activeEntry.canUndo || undoMutation.isPending ? 0.55 : 1,
                  },
                ]}
              >
                {undoMutation.isPending ? (
                  <ActivityIndicator
                    size="small"
                    color={theme.colors.accentForeground}
                  />
                ) : (
                  <Icon
                    name="RotateCcw"
                    size={13}
                    color={
                      activeEntry.canUndo
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted
                    }
                  />
                )}
                <Text
                  style={[
                    styles.undoButtonText,
                    {
                      color: activeEntry.canUndo
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  {t("common.undo")}
                </Text>
              </Pressable>
            </View>

            {!activeEntry.canUndo ? (
              <Text
                style={[styles.cannotUndoHint, { color: theme.colors.foregroundMuted }]}
              >
                {t("journal.cannotUndoHint")}
              </Text>
            ) : null}

            {undoError ? (
              <View
                style={[
                  styles.errorBanner,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  {undoError}
                </Text>
              </View>
            ) : null}

            {detailQuery.isLoading ? (
              <View style={styles.centerBox}>
                <ActivityIndicator size="small" color={theme.colors.accent} />
                <Text
                  style={[styles.mutedText, { color: theme.colors.foregroundMuted }]}
                >
                  {t("journal.loadingDiff")}
                </Text>
              </View>
            ) : detailQuery.error ? (
              <View
                style={[
                  styles.errorBanner,
                  {
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.statusDanger,
                  },
                ]}
              >
                <Text style={[styles.errorText, { color: theme.colors.statusDanger }]}>
                  {t("journal.loadDiffError", {
                    error: getErrorMessage(detailQuery.error),
                  })}
                </Text>
              </View>
            ) : (
              <View style={styles.changesList}>
                {(detailQuery.data?.changes ?? []).map((change, idx) => (
                  <ChangeDiffCard
                    key={`${formatKnowledgeFileLabel(change.file)}-${idx}`}
                    change={change}
                    theme={theme}
                    t={t}
                  />
                ))}
              </View>
            )}
          </>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    gap: 14,
  },
  rootCompact: {
    flexDirection: "column",
  },
  rootWide: {
    flexDirection: "row",
    alignItems: "flex-start",
  },
  listPaneCompact: {
    gap: 8,
  },
  listPaneWide: {
    width: 280,
    flexShrink: 0,
    gap: 8,
  },
  paneHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  paneTitle: {
    fontSize: 12,
    fontWeight: "600",
  },
  iconButton: {
    borderWidth: 1,
    borderRadius: 6,
    padding: 6,
  },
  entriesList: {
    gap: 6,
  },
  entryRow: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 5,
  },
  entryTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sourceBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  sourceBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  entryTimestamp: {
    fontSize: 11,
    flex: 1,
    textAlign: "right",
  },
  entryFiles: {
    fontSize: 12,
    fontWeight: "500",
  },
  entryAgentId: {
    fontSize: 11,
  },
  loadMoreButton: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderWidth: 1,
    borderRadius: 8,
    paddingVertical: 8,
  },
  detailPane: {
    flex: 1,
    minWidth: 0,
    borderWidth: 1,
    borderRadius: 10,
    padding: 14,
    gap: 12,
  },
  detailHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  detailTitleCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  detailTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  detailSub: {
    fontSize: 12,
  },
  undoButton: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  undoButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  cannotUndoHint: {
    fontSize: 12,
  },
  changesList: {
    gap: 10,
  },
  changeCard: {
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  changeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  changeFileName: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  changeBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  changeBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  activationRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  activationText: {
    fontSize: 12,
    fontWeight: "500",
  },
  diffBody: {
    paddingVertical: 6,
  },
  diffLine: {
    fontFamily: MONOSPACE_FONT,
    fontSize: 12,
    lineHeight: 17,
    paddingHorizontal: 10,
    paddingVertical: 1,
  },
  diffEllipsis: {
    fontFamily: MONOSPACE_FONT,
    fontSize: 11,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  diffEmptyText: {
    fontSize: 12,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  stackedDiffBody: {
    padding: 10,
    gap: 10,
  },
  stackedHint: {
    fontSize: 12,
  },
  stackedSection: {
    gap: 4,
  },
  stackedHeading: {
    fontSize: 12,
    fontWeight: "600",
  },
  stackedCodeBox: {
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: 6,
  },
  centerBox: {
    padding: 20,
    alignItems: "center",
    gap: 8,
  },
  mutedText: {
    fontSize: 13,
  },
  emptyCard: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 24,
    alignItems: "center",
    gap: 8,
  },
  emptyTitle: {
    fontSize: 14,
    fontWeight: "600",
  },
  emptyHint: {
    fontSize: 12,
    textAlign: "center",
    maxWidth: 420,
  },
  errorBanner: {
    borderWidth: 1,
    borderRadius: 8,
    padding: 10,
    gap: 8,
  },
  errorText: {
    fontSize: 12,
  },
  inlineError: {
    fontSize: 12,
  },
  smallButton: {
    alignSelf: "flex-start",
    borderWidth: 1,
    borderRadius: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  smallButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
