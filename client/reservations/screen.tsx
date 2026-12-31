import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import {
  dismissRpc,
  listHistoryRpc,
  listScheduledRpc,
  rescheduleRpc,
  setAllEnabledRpc,
  setEnabledRpc,
  type HistoryRow,
  type ScheduledJob,
} from "../../shared/rpc";
import { resumeNowOnly } from "../../shared/schedule";
import { clockLabel, relativeLabel, relativeSpoken } from "./local-time";
import { historyDateLabel, historyLabel, historySummary } from "./reservation-history";
import {
  bulkAction,
  groupByDay,
  isChangeable,
  notePreview,
  placeLabel,
  providerLabel,
  reservationStateLine,
  summaryLabels,
} from "./reservation-labels";
import { delayChoices, RESUME_NOW_ONLY } from "./reservation-time";
import {
  granted,
  isDenied,
  NO_ACCESS,
  READ_ONLY,
  readOrDenied,
  type Denied,
} from "../common/access";
import { Toggle } from "../common/toggle";
import { TimeEditor } from "./time-editor";
import { editorLocks, openEditor, type EditEvent, type EditSession } from "./edit-session";
import { useEditSession } from "./use-edit-session";
import { NoteEditor } from "./note-editor";
import { historyQueryKey, jobsQueryKey } from "../common/query-keys";
import { bodyLineHeight, chipText, fontSizes, smallText } from "../common/text-styles";
import { listEdits } from "./reservation-edits";
import { useScheduleChanges } from "./use-changes";
import { SpokenText } from "./spoken-text";

type Theme = PluginScreenProps["theme"];

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function createStyles(theme: Theme, compact: boolean, fontScale: number) {
  const { colors } = theme;
  const fontSize = fontSizes(theme, "list");
  // Controls beside a text must move to another line before the text gets narrower than about 20 characters.
  const readable = {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: fontSize.base * fontScale * 10,
    minWidth: 0,
  };
  return {
    scroll: { flex: 1, backgroundColor: colors.surface0 },
    content: {
      padding: compact ? 16 : 24,
      paddingBottom: 48,
      width: "100%" as const,
      maxWidth: 600,
      alignSelf: "center" as const,
    },
    header: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 8,
      marginBottom: 24,
    },
    headerText: { ...readable, gap: 4 },
    summary: { color: colors.foreground, fontSize: fontSize.xl, fontWeight: "600" as const },
    summaryDetail: {
      color: colors.foregroundMuted,
      fontSize: fontSize.base,
      fontVariant: ["tabular-nums" as const],
    },
    iconButton: {
      width: 36,
      height: 36,
      borderRadius: 6,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    pressed: { backgroundColor: colors.surface2 },
    disabled: { opacity: 0.4 },
    section: { marginBottom: 24 },
    sectionTitle: {
      color: colors.foregroundMuted,
      fontSize: fontSize.sm,
      marginLeft: 4,
      marginBottom: 12,
    },
    card: {
      backgroundColor: colors.surface1,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: colors.border,
      overflow: "hidden" as const,
    },
    row: { paddingVertical: 14, paddingHorizontal: 16 },
    rowLine: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 6,
    },
    jobBody: readable,
    rowActions: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 6,
      maxWidth: "100%" as const,
      marginLeft: "auto" as const,
    },
    rowDivider: { borderTopWidth: 1, borderTopColor: colors.border },
    rowBody: { flex: 1, minWidth: 0 },
    timeLine: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "baseline" as const,
      columnGap: 8,
    },
    time: {
      fontSize: fontSize["3xl"],
      fontWeight: "600" as const,
      letterSpacing: -0.5,
      fontVariant: ["tabular-nums" as const],
    },
    timeEditable: {
      textDecorationLine: "underline" as const,
      textDecorationStyle: "dotted" as const,
      textDecorationColor: colors.foregroundMuted,
    },
    relative: {
      color: colors.foregroundMuted,
      fontSize: fontSize.sm,
      fontVariant: ["tabular-nums" as const],
    },
    status: { flexShrink: 1 },
    title: { fontSize: fontSize.base, marginTop: 2 },
    note: { color: colors.foregroundMuted, fontSize: fontSize.sm, marginTop: 4 },
    noteEditor: { marginTop: 12 },
    titleLine: { flexDirection: "row" as const, alignItems: "center" as const, gap: 4 },
    titleText: { flexShrink: 1 },
    metaButton: {
      width: 28,
      height: 28,
      borderRadius: 6,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    meta: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 6,
      marginTop: 8,
    },
    chip: {
      backgroundColor: colors.surface2,
      borderRadius: 4,
      paddingHorizontal: 6,
      paddingVertical: 2,
      flexShrink: 1,
      maxWidth: "100%" as const,
    },
    chipText: { color: colors.foreground, fontSize: fontSize.sm, fontWeight: "500" as const },
    metaText: { color: colors.foregroundMuted, fontSize: fontSize.sm, flexShrink: 1 },
    pill: {
      minHeight: 30,
      paddingVertical: 4,
      paddingHorizontal: 10,
      borderRadius: 15,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    pillText: { ...chipText(theme), fontWeight: "500" as const },
    button: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 6,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      paddingHorizontal: 12,
      paddingVertical: 7,
    },
    buttonText: { ...smallText(theme), fontWeight: "500" as const },
    centered: {
      alignItems: "center" as const,
      paddingVertical: 64,
      paddingHorizontal: 24,
      gap: 12,
    },
    emptyIcon: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: colors.surface1,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: "center" as const,
      justifyContent: "center" as const,
      marginBottom: 4,
    },
    emptyTitle: { color: colors.foreground, fontSize: fontSize.lg, fontWeight: "600" as const },
    emptyBody: {
      color: colors.foregroundMuted,
      fontSize: fontSize.base,
      textAlign: "center" as const,
      lineHeight: bodyLineHeight(fontSize.base),
    },
    retry: {
      marginTop: 4,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      paddingHorizontal: 14,
      paddingVertical: 8,
    },
    retryText: { color: colors.foreground, fontSize: fontSize.base, fontWeight: "500" as const },
    stale: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 8,
      flexWrap: "wrap" as const,
    },
    staleText: { color: colors.foregroundMuted, fontSize: fontSize.base, flex: 1, minWidth: 180 },
    historyHeader: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      gap: 6,
      paddingVertical: 6,
      paddingHorizontal: 4,
      marginBottom: 6,
      borderRadius: 6,
    },
    historyChevron: { marginTop: 2 },
    historyHeadingLine: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "baseline" as const,
      justifyContent: "space-between" as const,
      columnGap: 8,
    },
    historyHeading: { ...smallText(theme), fontWeight: "600" as const },
    historyHint: {
      color: colors.foregroundMuted,
      fontSize: fontSize.sm,
      fontVariant: ["tabular-nums" as const],
    },
    historySummary: { marginTop: 2 },
    historyRow: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      columnGap: 12,
      rowGap: 4,
      paddingVertical: 10,
      paddingHorizontal: 16,
    },
    historyTime: { minWidth: 64 },
    historyMain: {
      ...readable,
      flexDirection: "row" as const,
      alignItems: "center" as const,
      gap: 12,
    },
    historyClock: {
      color: colors.foreground,
      fontSize: fontSize.base,
      fontVariant: ["tabular-nums" as const],
    },
    historyOutcome: {
      color: colors.foreground,
      fontSize: fontSize.base,
      fontWeight: "500" as const,
    },
    historyMeta: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 6,
      marginTop: 4,
    },
    historyError: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: 8,
      padding: 16,
    },
    historyErrorText: { flex: 1, minWidth: 120 },
  };
}

type Styles = ReturnType<typeof createStyles>;

function JobRow(props: {
  job: ScheduledJob;
  now: number;
  divided: boolean;
  session: EditSession | null;
  dispatch(event: EditEvent): void;
  compact: boolean;
  hostId: string;
  theme: Theme;
  styles: Styles;
  onReschedule(job: ScheduledJob, dueAt: string): void;
  onToggle(job: ScheduledJob, enabled: boolean): void;
  onDismiss(job: ScheduledJob): void;
  onOpen?: (agentId: string) => void;
}) {
  const { job, now, styles, theme, onOpen, session, dispatch } = props;
  const changeable = isChangeable(job);
  const late = resumeNowOnly(job, now);
  const schedulable = changeable && !late;
  const editing = session?.reservation === job.id ? session.kind : null;
  const on = job.enabled;
  const busy = job.sending;
  const locks = editorLocks(session);
  const timeLocked = busy || locks.time;
  const noteLocked = busy || locks.note;
  const tone = on || job.waitingForYou ? theme.colors.foreground : theme.colors.foregroundMuted;
  const title = job.title ?? "Untitled agent";
  const place = placeLabel(job);
  const bump = delayChoices(job, now)[0]!;
  const bumpUnavailable = busy || !!bump.problem;
  const status = reservationStateLine("list", job, relativeLabel(job.dueAt, now));
  const resetSpoken =
    job.kind === "overload"
      ? "overload retry"
      : job.resetAt
        ? `limit resets at ${clockLabel(job.resetAt)}`
        : "reset time unknown, checks again";
  const noteButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        job.note ? `Edit extra instructions for ${title}` : `Add extra instructions for ${title}`
      }
      disabled={noteLocked}
      hitSlop={4}
      onPress={() => dispatch(openEditor("note", job))}
      style={({ pressed }) => [
        props.compact ? styles.metaButton : styles.iconButton,
        noteLocked ? styles.disabled : null,
        pressed ? styles.pressed : null,
      ]}
    >
      <Icon
        name="NotebookPen"
        size={props.compact ? 16 : 18}
        color={job.note ? theme.colors.accent : theme.colors.foregroundMuted}
      />
    </Pressable>
  );

  return (
    <View
      testID={`resume-reservation-${job.agentId}`}
      style={[styles.row, props.divided ? styles.rowDivider : null]}
    >
      {editing === "time" && session?.time ? (
        <TimeEditor
          job={job}
          now={now}
          compact={props.compact}
          theme={theme}
          time={session.time}
          onChange={(entry) => dispatch({ type: "set-time", entry })}
          onSave={(dueAt) => props.onReschedule(job, dueAt)}
          onCancel={() => dispatch({ type: "cancel" })}
        />
      ) : null}
      <View style={styles.rowLine}>
        <View style={styles.jobBody}>
          {editing === "time" ? null : (
            <View style={styles.timeLine}>
              {schedulable ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Change time for ${title}, now ${clockLabel(job.dueAt)}`}
                  disabled={timeLocked}
                  hitSlop={8}
                  onPress={() => dispatch(openEditor("time", job))}
                >
                  <Text
                    style={[styles.time, { color: tone }, timeLocked ? null : styles.timeEditable]}
                  >
                    {clockLabel(job.dueAt)}
                  </Text>
                </Pressable>
              ) : (
                <Text style={[styles.time, { color: tone }]}>{clockLabel(job.dueAt)}</Text>
              )}
              <SpokenText
                style={[styles.relative, styles.status]}
                spoken={reservationStateLine("list", job, relativeSpoken(job.dueAt, now))}
              >
                {status}
              </SpokenText>
            </View>
          )}
          {late && editing !== "time" ? (
            <Text style={styles.relative}>{RESUME_NOW_ONLY}</Text>
          ) : null}
          <View style={styles.titleLine}>
            <Text style={[styles.title, styles.titleText, { color: tone }]} numberOfLines={1}>
              {title}
            </Text>
            {changeable && props.compact && editing === null ? noteButton : null}
          </View>
          {job.note && editing !== "note" ? (
            <Text style={styles.note} numberOfLines={1}>
              Extra Instructions : {notePreview(job.note, 120)}
            </Text>
          ) : null}
          <View style={styles.meta}>
            <View style={styles.chip}>
              <Text style={styles.chipText} numberOfLines={1}>
                {providerLabel(job)}
              </Text>
            </View>
            {job.background ? (
              <View style={styles.chip}>
                <Text style={styles.chipText}>Background</Text>
              </View>
            ) : null}
            {place ? (
              <Text style={styles.metaText} numberOfLines={1}>
                {place}
              </Text>
            ) : null}
          </View>
        </View>
        {editing ? null : (
          <View style={styles.rowActions}>
            {schedulable ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${bump.spoken} for ${title}`}
                accessibilityHint={bump.problem ?? undefined}
                disabled={bumpUnavailable}
                hitSlop={6}
                onPress={() => props.onReschedule(job, bump.dueAt)}
                style={({ pressed }) => [
                  styles.pill,
                  bumpUnavailable ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.pillText}>{bump.label}</Text>
              </Pressable>
            ) : null}
            {changeable && job.waitingForYou ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Dismiss ${title}`}
                disabled={busy}
                hitSlop={6}
                onPress={() => props.onDismiss(job)}
                style={({ pressed }) => [
                  styles.pill,
                  busy ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Text style={styles.pillText}>Dismiss</Text>
              </Pressable>
            ) : null}
            {changeable && !props.compact ? noteButton : null}
            {onOpen ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Open ${title}`}
                disabled={busy}
                hitSlop={4}
                onPress={() => onOpen(job.agentId)}
                style={({ pressed }) => [
                  styles.iconButton,
                  busy ? styles.disabled : null,
                  pressed ? styles.pressed : null,
                ]}
              >
                <Icon name="SquareArrowOutUpRight" size={18} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
            {schedulable ? (
              <Toggle
                value={on}
                disabled={busy}
                onValueChange={(value) => props.onToggle(job, value)}
                theme={theme}
                accessibilityLabel={`Continue ${title} automatically at ${clockLabel(job.dueAt)}, ${resetSpoken}`}
              />
            ) : null}
          </View>
        )}
      </View>
      {session && editing === "note" ? (
        <View style={styles.noteEditor}>
          <NoteEditor
            job={job}
            session={session}
            dispatch={dispatch}
            hostId={props.hostId}
            theme={theme}
            locked={busy}
          />
        </View>
      ) : null}
    </View>
  );
}

function HistorySection(props: {
  query: UseQueryResult<HistoryRow[] | Denied>;
  theme: Theme;
  styles: Styles;
  onOpen?: (agentId: string) => void;
}) {
  const { query, theme, styles, onOpen } = props;
  const [open, setOpen] = useState(false);
  if (query.isPending || isDenied(query.data)) return null;
  if (query.isError) {
    return (
      <View style={styles.section}>
        <View style={styles.historyHeader}>
          <Text style={styles.historyHeading}>Recent activity</Text>
        </View>
        <View style={[styles.card, styles.historyError]}>
          <Icon name="TriangleAlert" size={16} color={theme.colors.statusDanger} />
          <Text style={[styles.metaText, styles.historyErrorText]}>
            Couldn’t load recent activity
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void query.refetch()}
            style={styles.button}
          >
            <Text style={styles.buttonText}>Try again</Text>
          </Pressable>
        </View>
      </View>
    );
  }
  const entries = granted(query.data) ?? [];
  if (entries.length === 0) return null;
  const summary = historySummary(entries);
  return (
    <View style={styles.section}>
      <Pressable
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityLabel={`Recent activity in the last 24 hours: ${summary}`}
        onPress={() => setOpen(!open)}
        style={({ pressed }) => [styles.historyHeader, pressed ? styles.pressed : null]}
      >
        <View style={styles.historyChevron}>
          <Icon
            name={open ? "ChevronDown" : "ChevronRight"}
            size={14}
            color={theme.colors.foregroundMuted}
          />
        </View>
        <View style={styles.rowBody}>
          <View style={styles.historyHeadingLine}>
            <Text style={styles.historyHeading}>Recent activity</Text>
            <Text style={styles.historyHint}>Last 24 hours</Text>
          </View>
          <Text style={[styles.historyHint, styles.historySummary]}>{summary}</Text>
        </View>
      </Pressable>
      {open ? (
        <View style={styles.card}>
          {entries.map((entry, index) => {
            const title = entry.title ?? "Untitled agent";
            return (
              <View
                key={entry.id}
                style={[styles.historyRow, index > 0 ? styles.rowDivider : null]}
              >
                <View style={styles.historyTime}>
                  <Text style={styles.historyClock}>{clockLabel(entry.at)}</Text>
                  <Text style={styles.relative}>{historyDateLabel(entry.at)}</Text>
                </View>
                <View style={styles.historyMain}>
                  <View style={styles.rowBody}>
                    <Text style={styles.historyOutcome}>{historyLabel(entry)}</Text>
                    <View style={styles.historyMeta}>
                      <View style={styles.chip}>
                        <Text style={styles.chipText} numberOfLines={1}>
                          {providerLabel(entry)}
                        </Text>
                      </View>
                      {entry.background ? (
                        <View style={styles.chip}>
                          <Text style={styles.chipText}>Background</Text>
                        </View>
                      ) : null}
                      <Text style={styles.metaText} numberOfLines={1}>
                        {title}
                      </Text>
                    </View>
                  </View>
                  {onOpen && entry.workspaceId ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        entry.archived ? `Open ${title} (archived)` : `Open ${title}`
                      }
                      disabled={entry.archived}
                      hitSlop={4}
                      onPress={() => onOpen(entry.agentId)}
                      style={({ pressed }) => [
                        styles.iconButton,
                        entry.archived ? styles.disabled : null,
                        pressed ? styles.pressed : null,
                      ]}
                    >
                      <Icon
                        name="SquareArrowOutUpRight"
                        size={16}
                        color={theme.colors.foregroundMuted}
                      />
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

export function AutoResumeScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const { fontScale } = useWindowDimensions();
  const styles = useMemo(
    () => createStyles(theme, layout.compact, fontScale),
    [theme, layout.compact, fontScale],
  );
  const listScheduled = useRpc(listScheduledRpc);
  const listHistory = useRpc(listHistoryRpc);
  const setEnabled = useRpc(setEnabledRpc);
  const setAllEnabled = useRpc(setAllEnabledRpc);
  const reschedule = useRpc(rescheduleRpc);
  const dismiss = useRpc(dismissRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const now = useNow(15_000);
  const queryKey = useMemo(() => jobsQueryKey(host.id), [host.id]);

  const historyKey = useMemo(() => historyQueryKey(host.id), [host.id]);

  const query = useQuery({
    queryKey,
    queryFn: () => readOrDenied(async () => (await listScheduled({})).jobs),
    refetchInterval: 120_000,
  });
  const [session, dispatch] = useEditSession(query.data);
  const history = useQuery({
    queryKey: historyKey,
    queryFn: () => readOrDenied(async () => (await listHistory({})).entries),
    refetchInterval: 120_000,
  });
  useScheduleChanges(queryClient, host.id, "list");
  const refresh = () => {
    void query.refetch();
    void history.refetch();
  };

  const edits = listEdits({
    hostId: host.id,
    queryClient,
    toast,
    dispatch,
    setEnabled,
    reschedule,
    setAllEnabled,
    dismiss,
  });
  const toggle = useMutation(edits.toggle);
  const move = useMutation(edits.move);
  const toggleAll = useMutation(edits.bulk);
  const remove = useMutation(edits.dismiss);

  const openAgent = navigation ? (agentId: string) => navigation.openAgent({ agentId }) : undefined;
  const jobs = granted(query.data) ?? [];
  const changeableJobs = jobs.filter(isChangeable);
  const switchableJobs = changeableJobs.filter((job) => !resumeNowOnly(job, now));
  const summary = summaryLabels(jobs);
  const bulk = bulkAction(switchableJobs);

  let content;
  if (query.isPending) {
    content = (
      <View style={styles.centered}>
        <ActivityIndicator color={theme.colors.foregroundMuted} />
      </View>
    );
  } else if (isDenied(query.data)) {
    content = (
      <View style={styles.centered}>
        <Text style={styles.emptyTitle}>{NO_ACCESS}</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void query.refetch()}
          style={styles.retry}
        >
          <Text style={styles.retryText}>Try again</Text>
        </Pressable>
      </View>
    );
  } else if (!query.data) {
    content = (
      <View style={styles.centered}>
        <Icon name="TriangleAlert" size={24} color={theme.colors.statusDanger} />
        <Text style={styles.emptyTitle}>Couldn’t load schedules</Text>
        <Text style={styles.emptyBody}>
          {query.error instanceof Error ? query.error.message : String(query.error)}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => void query.refetch()}
          style={styles.retry}
        >
          <Text style={styles.retryText}>Try again</Text>
        </Pressable>
      </View>
    );
  } else if (jobs.length === 0) {
    content = (
      <View style={styles.centered}>
        <View style={styles.emptyIcon}>
          <Icon name="AlarmClockCheck" size={24} color={theme.colors.foregroundMuted} />
        </View>
        <Text style={styles.emptyTitle}>Nothing scheduled</Text>
        <Text style={styles.emptyBody}>Agents stopped by a usage limit appear here.</Text>
      </View>
    );
  } else {
    content = (
      <>
        <View style={styles.header}>
          <View style={styles.headerText}>
            <Text style={styles.summary} accessibilityRole="header">
              {summary.title}
            </Text>
            {summary.detail ? <Text style={styles.summaryDetail}>{summary.detail}</Text> : null}
            {changeableJobs.length === 0 ? (
              <Text style={styles.summaryDetail}>{READ_ONLY}</Text>
            ) : null}
          </View>
          {switchableJobs.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={bulk.label}
              hitSlop={4}
              onPress={() =>
                toggleAll.mutate({
                  enabled: bulk.enabled,
                  jobs: switchableJobs.filter((job) => !job.sending),
                })
              }
              style={({ pressed }) => [styles.button, pressed ? styles.pressed : null]}
            >
              <Icon
                name={bulk.enabled ? "Power" : "PowerOff"}
                size={14}
                color={theme.colors.foreground}
              />
              <Text style={styles.buttonText}>{layout.compact ? bulk.shortLabel : bulk.label}</Text>
            </Pressable>
          ) : null}
          {layout.compact ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh"
              hitSlop={4}
              onPress={refresh}
              style={({ pressed }) => [styles.iconButton, pressed ? styles.pressed : null]}
            >
              <Icon name="RefreshCw" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
          )}
        </View>
        {groupByDay(jobs, now).map((group) => (
          <View key={group.label} style={styles.section}>
            <Text style={styles.sectionTitle}>{group.label}</Text>
            <View style={styles.card}>
              {group.jobs.map((job, index) => (
                <JobRow
                  key={job.agentId}
                  job={job}
                  now={now}
                  divided={index > 0}
                  session={session}
                  dispatch={dispatch}
                  compact={layout.compact}
                  hostId={host.id}
                  theme={theme}
                  styles={styles}
                  onOpen={openAgent}
                  onReschedule={(target, dueAt) => move.mutate({ job: target, dueAt })}
                  onToggle={(target, enabled) => toggle.mutate({ job: target, enabled })}
                  onDismiss={(target) => remove.mutate(target)}
                />
              ))}
            </View>
          </View>
        ))}
      </>
    );
  }

  return (
    <ScrollView
      style={styles.scroll}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl
          refreshing={query.isRefetching}
          onRefresh={refresh}
          tintColor={theme.colors.foregroundMuted}
        />
      }
    >
      {query.isError && granted(query.data) ? (
        <View style={styles.stale}>
          <Icon name="TriangleAlert" size={16} color={theme.colors.statusDanger} />
          <Text accessibilityRole="alert" style={styles.staleText}>
            Couldn’t refresh schedules. This list may be out of date.
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={query.isFetching}
            onPress={refresh}
            style={[styles.retry, query.isFetching ? styles.disabled : null]}
          >
            <Text style={styles.retryText}>Try again</Text>
          </Pressable>
        </View>
      ) : null}
      {content}
      {granted(query.data) === undefined ? null : (
        <HistorySection query={history} theme={theme} styles={styles} onOpen={openAgent} />
      )}
    </ScrollView>
  );
}
