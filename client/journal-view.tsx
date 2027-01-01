import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { journalListRpc } from "../shared/rpc";
import type { JournalChange, JournalEntry, KnowledgeTarget } from "../shared/types";
import { defaultEnglishT, type FactoryTranslator, useFactoryTranslation } from "./i18n";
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
import {
  MONOSPACE_FONT,
  PillBadge,
  SplitPaneLayout,
  FactoryButton,
  FactoryEmptyCard,
  FactoryErrorBanner,
  FactoryIconButton,
  FactoryLoadingBox,
} from "./factory-ui";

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
const INITIAL_PAGINATION = {
  extra: EMPTY_ENTRIES,
  nextCursor: undefined as string | null | undefined,
  loading: false,
  error: null as string | null,
};
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function splitLines(text: string | null): string[] {
  return text ? text.replace(/\r\n/g, "\n").split("\n") : [];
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

  // Trim identical prefix/suffix before applying the LCS budget so small edits
  // to large files still produce a unified diff.
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) prefixLen += 1;

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);
  if (midA.length === 0 && midB.length === 0) return { mode: "diff", lines: [] };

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
      dp[rowOff + j] =
        midA[i] === midB[j]
          ? dp[nextOff + j + 1] + 1
          : Math.max(dp[nextOff + j], dp[rowOff + j + 1]);
    }
  }

  const midRaw: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      midRaw.push({ kind: "context", text: midA[i++] });
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      midRaw.push({ kind: "remove", text: midA[i++] });
    } else {
      midRaw.push({ kind: "add", text: midB[j++] });
    }
  }
  while (i < m) midRaw.push({ kind: "remove", text: midA[i++] });
  while (j < n) midRaw.push({ kind: "add", text: midB[j++] });

  const collapsed: DiffLine[] = [];
  if (prefixLen > CONTEXT_RADIUS) {
    collapsed.push({ kind: "ellipsis", omitted: prefixLen - CONTEXT_RADIUS });
  }
  for (let p = Math.max(0, prefixLen - CONTEXT_RADIUS); p < prefixLen; p += 1) {
    collapsed.push({ kind: "context", text: a[p] });
  }

  const keep = new Uint8Array(midRaw.length);
  for (let idx = 0; idx < midRaw.length; idx += 1) {
    if (midRaw[idx].kind !== "context") {
      keep.fill(1, Math.max(0, idx - CONTEXT_RADIUS), Math.min(midRaw.length, idx + CONTEXT_RADIUS + 1));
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
  if (omitted > 0) collapsed.push({ kind: "ellipsis", omitted });

  const suffixStart = a.length - suffixLen;
  for (let s = 0; s < Math.min(suffixLen, CONTEXT_RADIUS); s += 1) {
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
  t: FactoryTranslator = defaultEnglishT,
): { label: string; icon: string } {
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

function describeChangeKind(
  change: JournalChange,
  t: FactoryTranslator = defaultEnglishT,
): string {
  if (change.before === null && change.after !== null) return t("journal.kindCreated");
  if (change.before !== null && change.after === null) return t("journal.kindDeleted");
  return change.before !== change.after ? t("journal.kindModified") : t("journal.kindUpdated");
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
  t: FactoryTranslator;
}) {
  return (
    <View style={styles.stackedSection}>
      <Text style={[styles.stackedHeading, { color: headingColor }]}>{heading}</Text>
      <View
        style={[
          styles.stackedCodeBox,
          { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
        ]}
      >
        <Text style={[styles.diffLine, { color: textColor }]}>{text}</Text>
        {remainingLines > 0 ? (
          <Text style={[styles.diffEllipsis, { color: theme.colors.foregroundMuted }]}>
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
  t: FactoryTranslator;
}) {
  const fileLabel = formatKnowledgeFileLabel(change.file);
  const diff = useMemo(() => {
    if (change.before === change.after) return null;
    const raw = computeBoundedLineDiff(change.before, change.after);
    if (raw.mode === "diff") return raw;
    return {
      ...raw,
      beforePreview: raw.beforeLines.slice(0, MAX_FALLBACK_PREVIEW_LINES).join("\n"),
      afterPreview: raw.afterLines.slice(0, MAX_FALLBACK_PREVIEW_LINES).join("\n"),
    };
  }, [change.after, change.before]);

  return (
    <View
      style={[
        styles.changeCard,
        { backgroundColor: theme.colors.surface0, borderColor: theme.colors.border },
      ]}
    >
      <View
        style={[
          styles.changeHeader,
          { backgroundColor: theme.colors.surface1, borderBottomColor: theme.colors.border },
        ]}
      >
        <Text
          numberOfLines={1}
          ellipsizeMode="middle"
          style={[styles.changeFileName, { color: theme.colors.foreground }]}
        >
          {fileLabel}
        </Text>
        <PillBadge
          theme={theme}
          label={describeChangeKind(change, t)}
          borderColor={theme.colors.border}
        />
      </View>

      {diff ? (
        diff.mode === "diff" ? (
          <View style={styles.diffBody}>
            {diff.lines.length === 0 ? (
              <Text style={[styles.diffEmptyText, { color: theme.colors.foregroundMuted }]}>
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
                        { color: theme.colors.foregroundMuted, backgroundColor: theme.colors.surface1 },
                      ]}
                    >
                      {t("journal.unchangedLines", { count: line.omitted })}
                    </Text>
                  );
                }
                const prefix = line.kind === "add" ? "+ " : line.kind === "remove" ? "- " : "  ";
                const color =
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
                        color,
                        backgroundColor: line.kind === "context" ? "transparent" : theme.colors.surface1,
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
            <Text style={[styles.smallMuted, { color: theme.colors.foregroundMuted }]}>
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
  const { t, locale } = useFactoryTranslation();
  const toast = useToast();
  const targetSig = knowledgeTargetSignature(hostId, target);
  // biome-ignore lint/correctness/useExhaustiveDependencies: targetSig captures all normalized target fields
  const normalizedTarget = useMemo(() => normalizeKnowledgeTarget(target), [targetSig]);

  const listJournalRpc = useRpc(journalListRpc);
  const firstPageQuery = useJournalList(hostId, normalizedTarget, undefined, active);
  const undoMutation = useJournalUndo();

  const [pagination, setPagination] = useState(INITIAL_PAGINATION);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [undoError, setUndoError] = useState<string | null>(null);

  const targetSigRef = useRef(targetSig);
  targetSigRef.current = targetSig;
  const firstPageUpdatedAtRef = useRef(firstPageQuery.dataUpdatedAt);
  firstPageUpdatedAtRef.current = firstPageQuery.dataUpdatedAt;

  // Reset pagination and selection when switching target or host.
  useEffect(() => {
    setPagination(INITIAL_PAGINATION);
    setSelectedId(null);
    setUndoError(null);
  }, [targetSig]);

  // Reset extra pages (and abandon any stale in-flight load-more) when page 1 refreshes.
  useEffect(() => {
    setPagination((prev) =>
      prev.extra.length === 0 &&
      prev.nextCursor === undefined &&
      prev.error === null &&
      !prev.loading
        ? prev
        : INITIAL_PAGINATION,
    );
  }, [firstPageQuery.dataUpdatedAt]);

  const entries = useMemo(() => {
    const first = firstPageQuery.data?.entries ?? EMPTY_ENTRIES;
    if (pagination.extra.length === 0) return first;
    const seen = new Set(first.map((entry) => entry.id));
    const merged = [...first];
    for (const entry of pagination.extra) {
      if (!seen.has(entry.id)) {
        seen.add(entry.id);
        merged.push(entry);
      }
    }
    return merged;
  }, [pagination.extra, firstPageQuery.data?.entries]);

  const nextCursor =
    pagination.nextCursor !== undefined
      ? pagination.nextCursor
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
    if (!nextCursor || pagination.loading) return;
    const capturedSig = targetSig;
    const capturedUpdatedAt = firstPageQuery.dataUpdatedAt;
    const isStale = () =>
      targetSigRef.current !== capturedSig ||
      firstPageUpdatedAtRef.current !== capturedUpdatedAt;
    setPagination((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const page = await listJournalRpc({ target: normalizedTarget, cursor: nextCursor });
      if (isStale()) return;
      setPagination((prev) => ({
        extra: [...prev.extra, ...page.entries],
        nextCursor: page.nextCursor,
        loading: false,
        error: null,
      }));
    } catch (error) {
      if (isStale()) return;
      setPagination((prev) => ({ ...prev, loading: false, error: getErrorMessage(error) }));
    }
  }

  async function handleUndo(entry: JournalEntry) {
    if (!entry.canUndo || undoMutation.isPending) return;
    const capturedSig = targetSig;
    setUndoError(null);
    try {
      await undoMutation.mutateAsync({ hostId, target: normalizedTarget, id: entry.id });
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
    return <FactoryLoadingBox theme={theme} label={t("journal.loadingHistory")} />;
  }

  if (firstPageQuery.error) {
    return (
      <FactoryErrorBanner
        theme={theme}
        message={t("journal.loadHistoryError", { error: getErrorMessage(firstPageQuery.error) })}
        actionLabel={t("common.retry")}
        onAction={() => void firstPageQuery.refetch()}
      />
    );
  }

  if (entries.length === 0) {
    return (
      <FactoryEmptyCard
        theme={theme}
        icon="History"
        title={t("journal.emptyTitle")}
        hint={t("journal.emptyHint")}
      />
    );
  }

  const activeEntry =
    detailQuery.data?.entry ?? entries.find((entry) => entry.id === selectedId) ?? null;

  return (
    <SplitPaneLayout
      compact={compact}
      sidebarWidth={280}
      sidebar={
        <>
          <View style={styles.paneHeader}>
            <Text style={[styles.paneTitle, { color: theme.colors.foregroundMuted }]}>
              {t("journal.changesCount", { count: entries.length })}
            </Text>
            <FactoryIconButton
              icon="RefreshCw"
              size={13}
              theme={theme}
              accessibilityLabel={t("journal.refreshHistory")}
              onPress={() => {
                void firstPageQuery.refetch();
                if (selectedId) void detailQuery.refetch();
              }}
            />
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
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.entryTopRow}>
                    <PillBadge
                      theme={theme}
                      label={sourceMeta.label}
                      icon={sourceMeta.icon}
                      iconColor={theme.colors.accent}
                      textColor={theme.colors.foreground}
                      backgroundColor={theme.colors.surface0}
                      borderColor={theme.colors.border}
                    />
                    <Text
                      numberOfLines={1}
                      style={[styles.entryTimestamp, { color: theme.colors.foregroundMuted }]}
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
                      style={[styles.entryAgentId, { color: theme.colors.foregroundMuted }]}
                    >
                      {t("journal.agentShort", { id: entry.agentId.slice(0, 8) })}
                    </Text>
                  ) : null}
                </Pressable>
              );
            })}
          </View>

          {pagination.error ? (
            <Text style={[styles.smallMuted, { color: theme.colors.statusDanger }]}>
              {pagination.error}
            </Text>
          ) : null}

          {nextCursor ? (
            <FactoryButton
              theme={theme}
              variant="surface"
              size="sm"
              fullWidth
              loading={pagination.loading}
              label={pagination.loading ? t("journal.loading") : t("journal.loadMore")}
              onPress={() => void handleLoadMore()}
            />
          ) : null}
        </>
      }
      detail={
        <View
          style={[
            styles.detailPane,
            { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border },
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
                  <Text style={[styles.detailTitle, { color: theme.colors.foreground }]}>
                    {t("journal.sourceChangeTitle", {
                      source: formatSourceMeta(activeEntry.source, t).label,
                    })}
                  </Text>
                  <Text style={[styles.smallMuted, { color: theme.colors.foregroundMuted }]}>
                    {formatTimestamp(activeEntry.at, locale)}
                    {activeEntry.agentId
                      ? ` · ${t("journal.agentShort", { id: activeEntry.agentId.slice(0, 8) })}`
                      : ""}
                  </Text>
                </View>

                <FactoryButton
                  theme={theme}
                  variant={activeEntry.canUndo ? "primary" : "secondary"}
                  size="sm"
                  icon="RotateCcw"
                  label={t("common.undo")}
                  accessibilityLabel={t("journal.undoThisChangeA11y")}
                  disabled={!activeEntry.canUndo}
                  loading={undoMutation.isPending}
                  onPress={() => void handleUndo(activeEntry)}
                />
              </View>

              {!activeEntry.canUndo ? (
                <Text style={[styles.smallMuted, { color: theme.colors.foregroundMuted }]}>
                  {t("journal.cannotUndoHint")}
                </Text>
              ) : null}

              {undoError ? <FactoryErrorBanner theme={theme} message={undoError} /> : null}

              {detailQuery.isLoading ? (
                <FactoryLoadingBox theme={theme} label={t("journal.loadingDiff")} />
              ) : detailQuery.error ? (
                <FactoryErrorBanner
                  theme={theme}
                  message={t("journal.loadDiffError", {
                    error: getErrorMessage(detailQuery.error),
                  })}
                />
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
      }
    />
  );
}

const styles = StyleSheet.create({
  paneHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  paneTitle: { fontSize: 12, fontWeight: "600" },
  entriesList: { gap: 6 },
  entryRow: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 5 },
  entryTopRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
  entryTimestamp: { fontSize: 11, flex: 1, textAlign: "right" },
  entryFiles: { fontSize: 12, fontWeight: "500" },
  entryAgentId: { fontSize: 11 },
  detailPane: { borderWidth: 1, borderRadius: 10, padding: 14, gap: 12 },
  detailHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 },
  detailTitleCol: { flex: 1, minWidth: 0, gap: 2 },
  detailTitle: { fontSize: 14, fontWeight: "600" },
  changesList: { gap: 10 },
  changeCard: { borderWidth: 1, borderRadius: 8, overflow: "hidden" },
  changeHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  changeFileName: { flex: 1, fontSize: 12, fontWeight: "600" },
  diffBody: { paddingVertical: 6 },
  diffLine: { fontFamily: MONOSPACE_FONT, fontSize: 12, lineHeight: 17, paddingHorizontal: 10, paddingVertical: 1 },
  diffEllipsis: { fontFamily: MONOSPACE_FONT, fontSize: 11, paddingHorizontal: 10, paddingVertical: 3 },
  diffEmptyText: { fontSize: 12, paddingHorizontal: 10, paddingVertical: 6 },
  stackedDiffBody: { padding: 10, gap: 10 },
  stackedSection: { gap: 4 },
  stackedHeading: { fontSize: 12, fontWeight: "600" },
  stackedCodeBox: { borderWidth: 1, borderRadius: 6, paddingVertical: 6 },
  mutedText: { fontSize: 13 },
  smallMuted: { fontSize: 12 },
});
