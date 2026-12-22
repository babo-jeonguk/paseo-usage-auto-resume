import { useRpc, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import * as sdkUi from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { listScheduledRpc, rescheduleRpc, resumeNowRpc, setEnabledRpc, type ScheduledJob } from "../shared/rpc";
import { clockLabel, dayLabel, delayChoices, notePreview, relativeLabel, relativeSpoken, waitingLabel } from "./format";
import { editorLocks, openEditor } from "./edit-session";
import { NoteEditor } from "./note-editor";
import { SpokenText } from "./spoken-text";
import { jobsQueryKey } from "./query-keys";
import { controlsEdits, resumeConfirmKey } from "./reservation-edits";
import { useScheduleChanges } from "./use-changes";
import { accentText, bodyText, chipText, clockText, headingText, mutedText } from "./text-styles";
import { filled, outlined, pressFeedback } from "./button-styles";
import { TimeEditor } from "./time-editor";
import { useEditSession } from "./use-edit-session";
import { Toggle } from "./toggle";

export function ConversationControls(props: PluginButtonContentProps) {
  // Composer contributions are always agent-scoped.
  return props.context === "agent" ? <AgentControls {...props} agentId={props.agentId} /> : null;
}

function AgentControls({ agentId, theme, host, layout, close }: PluginButtonContentProps & { agentId: string }) {
  const list = useRpc(listScheduledRpc);
  const setEnabled = useRpc(setEnabledRpc);
  const reschedule = useRpc(rescheduleRpc);
  const resumeNow = useRpc(resumeNowRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const queryKey = jobsQueryKey(host.id);
  // The full refresh is a safety net; pushed changes and local actions update it at once.
  const query = useQuery({ queryKey, queryFn: async () => (await list({})).jobs, refetchInterval: 120_000 });
  useScheduleChanges(queryClient, host.id, "controls");
  const job = query.data?.find((entry) => entry.agentId === agentId);
  const [now, setNow] = useState(Date.now);
  const [session, dispatch] = useEditSession(query.data);
  const editing = session?.kind ?? null;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(timer);
  }, []);

  const edits = controlsEdits({
    hostId: host.id,
    queryClient,
    toast,
    dispatch,
    agentId,
    close,
    setEnabled,
    reschedule,
    resumeNow,
  });
  const action = useMutation(edits.action);
  const resume = useMutation(edits.resume);
  const { colors } = theme;
  const muted = mutedText(colors);
  const text = bodyText(colors);
  const busy = action.isPending || resume.isPending || !!job?.sending;
  const disabled = busy || query.isError || query.isPending;
  // While a note is written nothing moves or sends the reservation here: the note is for this
  // continue, which would leave it behind, and a move would close the time the user is reading.
  const locks = editorLocks(session);
  const noteLocked = disabled || locks.note;
  const changeLocked = disabled || locks.time;
  const preview = job?.note ? notePreview(job.note, 200) : undefined;
  const button = (label: string, onPress: () => void, icon: string, unavailable = disabled) => (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled: unavailable }}
      disabled={unavailable} onPress={onPress} style={({ pressed }) => outlined(colors, pressed, unavailable)}
    >
      <Icon name={icon} size={16} color={colors.foreground} /><Text style={text}>{label}</Text>
    </Pressable>
  );
  return (
    <PopoverBody>
      <View testID={`resume-conversation-${agentId}`} style={{ padding: 16, gap: 16, width: "100%", maxWidth: 360 }}>
        {!layout.compact ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text accessibilityRole="header" style={headingText(colors)}>Auto Resume</Text>
            {job?.background ? <Text style={muted}>Background</Text> : null}
          </View>
        ) : job?.background ? (
          // The compact sheet has no heading, so the label stands on its own.
          <Text style={muted}>Background</Text>
        ) : null}
        {/* A failed refresh keeps what was shown, with every change off until it loads. */}
        {query.isError && query.data ? <View style={{ gap: 8 }}>
          <Text accessibilityRole="alert" style={muted}>Couldn’t refresh this reservation.</Text>
          {button("Refresh status", () => void query.refetch(), "RefreshCw", query.isFetching)}
        </View> : null}
        {query.isPending ? <ActivityIndicator color={colors.foregroundMuted} /> : !query.data ? <>
          <Text accessibilityRole="alert" style={muted}>Couldn’t load this reservation.</Text>
          {button("Refresh status", () => void query.refetch(), "RefreshCw", query.isFetching)}
        </> : !job ? <>
          <Text style={muted}>Nothing scheduled for this conversation.</Text>
          {button("Close", close, "X", false)}
        </> : <>
          {/* The time and the controls that move it stay together; the editor replaces all of them. */}
          {editing === "time" && !busy && session?.time ? <TimeEditor key={job.dueAt} job={job} now={now} compact stackDays theme={theme} locked={disabled}
            time={session.time} onChange={(entry) => dispatch({ type: "set-time", entry })}
            onSave={(dueAt) => action.mutate({ kind: "move", job, dueAt })} onCancel={() => dispatch({ type: "cancel" })} /> : (
            <View style={{ gap: 4 }}>
              <Text style={muted}>{dayLabel(job.dueAt, now)}</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text style={clockText(colors)}>{clockLabel(job.dueAt)}</Text>
                <Pressable
                  accessibilityRole="button" accessibilityLabel="Change time" accessibilityState={{ disabled: changeLocked }}
                  disabled={changeLocked} hitSlop={6} onPress={() => dispatch(openEditor("time", job))}
                  style={({ pressed }) => ({ ...pressFeedback(colors, pressed, changeLocked), width: 32, height: 32, borderRadius: 6, alignItems: "center", justifyContent: "center" })}
                >
                  <Icon name="Pencil" size={16} color={colors.foregroundMuted} />
                </Pressable>
              </View>
              <SpokenText style={muted} spoken={stateLine(job, relativeSpoken(job.dueAt, now))}>
                {stateLine(job, relativeLabel(job.dueAt, now))}
              </SpokenText>
              {job.waiting ? (
                <SpokenText style={muted} spoken={`Next check ${relativeSpoken(job.dueAt, now)}`}>
                  Next check {relativeLabel(job.dueAt, now)}
                </SpokenText>
              ) : null}
              <View style={{ flexDirection: "row", gap: 6, marginTop: 6 }}>
                {delayChoices(job, now).map((choice) => {
                  const unavailable = changeLocked || !!choice.problem;
                  return (
                    <Pressable
                      key={choice.label} accessibilityRole="button" accessibilityLabel={choice.spoken}
                      accessibilityHint={choice.problem ?? undefined} accessibilityState={{ disabled: unavailable }}
                      disabled={unavailable} hitSlop={{ top: 8, bottom: 8 }}
                      onPress={() => action.mutate({ kind: "move", job, dueAt: choice.dueAt })}
                      style={({ pressed }) => ({ ...outlined(colors, pressed, unavailable), paddingVertical: 4, paddingHorizontal: 10, borderRadius: 999 })}
                    >
                      <Text style={chipText(colors)}>{choice.label}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
            <Text style={{ ...text, flex: 1 }}>Resume this reservation</Text>
            <Toggle theme={theme} value={job.enabled} disabled={disabled}
              accessibilityLabel="Resume this reservation"
              onValueChange={(enabled) => action.mutate({ kind: "toggle", job, enabled })} />
          </View>
          {session?.kind === "note" ? (
            <NoteEditor job={job} session={session} dispatch={dispatch} hostId={host.id} theme={theme} locked={disabled} />
          ) : preview ? (
            <Pressable
              accessibilityRole="button" accessibilityLabel="Edit extra instructions" accessibilityHint={preview}
              accessibilityState={{ disabled: noteLocked }} disabled={noteLocked} onPress={() => dispatch(openEditor("note", job))}
              style={({ pressed }) => ({ ...pressFeedback(colors, pressed, noteLocked), flexDirection: "row", alignItems: "flex-start", gap: 8, padding: 10, borderRadius: 6, borderWidth: 1, borderColor: colors.border })}
            >
              <Icon name="NotebookPen" size={16} color={colors.foregroundMuted} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={muted}>Extra instructions</Text>
                <Text style={text} numberOfLines={2}>{preview}</Text>
              </View>
              <Icon name="Pencil" size={16} color={colors.foregroundMuted} />
            </Pressable>
          ) : button("Add extra instructions", () => dispatch(openEditor("note", job)), "NotebookPen", noteLocked)}
          {/* Keyed by what Send would carry, so a replacement at the same time starts a new question; its key must not repeat the editor's. */}
          <ResumeNow key={resumeConfirmKey(job)} theme={theme} disabled={changeLocked} pending={resume.isPending}
            onSend={() => resume.mutate(job)} />
          {action.isPending ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : null}
        </>}
      </View>
    </PopoverBody>
  );
}

// Paseo 0.20 apps cap the popover's height and leave scrolling to the plugin. Older apps scroll it
// themselves, and in their phone sheet a second sheet scroller would also set the sheet's height,
// so they get the body as it was. The SDK gives no app version: the app supplies this module, and
// ComposerPill arrived in it with the 0.20 popover change, so its presence marks a 0.20 app.
const appScrollsPopover = !("ComposerPill" in sdkUi);

function PopoverBody({ children }: { children: ReactNode }) {
  if (appScrollsPopover) return <>{children}</>;
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">{children}</ScrollView>
    </View>
  );
}

/** The panel's state line; `left` is the time until the due time, compact on screen or in words for screen readers. */
function stateLine(job: ScheduledJob, left: string): string {
  return job.sending ? "Continuing…" : !job.enabled ? "Off" : waitingLabel(job) ?? `${job.kind === "overload" ? "Retries" : "Continues"} ${left}`;
}

/** Resume now asks once more in place: a sent continue cannot be taken back, and the delays sit right above. */
function ResumeNow({ theme, disabled, pending, onSend }: {
  theme: PluginButtonContentProps["theme"];
  disabled: boolean;
  pending: boolean;
  onSend(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  const { colors } = theme;
  const primary = (label: string, onPress: () => void, icon?: string) => (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({ ...filled(colors, pressed, disabled), flex: confirming ? 1 : undefined })}
    >
      {icon ? <Icon name={icon} size={16} color={colors.accentForeground} /> : null}
      <Text style={accentText(colors)}>{label}</Text>
    </Pressable>
  );
  if (pending) return <View style={outlined(colors, false)}><ActivityIndicator size="small" color={colors.foregroundMuted} /></View>;
  if (!confirming) return primary("Resume now", () => setConfirming(true), "Play");
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityLiveRegion="polite" style={bodyText(colors)}>
        Send the continue now?
      </Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Pressable
          accessibilityRole="button" accessibilityLabel="Cancel" onPress={() => setConfirming(false)}
          style={({ pressed }) => ({ ...outlined(colors, pressed), flex: 1 })}
        >
          <Text style={bodyText(colors)}>Cancel</Text>
        </Pressable>
        {primary("Send", () => { setConfirming(false); onSend(); })}
      </View>
    </View>
  );
}
