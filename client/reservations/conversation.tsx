import { useRpc, type PluginButtonContentProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import * as sdkUi from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  dismissRpc,
  listScheduledRpc,
  rescheduleRpc,
  resumeNowRpc,
  setEnabledRpc,
} from "../../shared/rpc";
import { resumeNowOnly } from "../../shared/schedule";
import { clockLabel, dayLabel, relativeLabel, relativeSpoken } from "./local-time";
import { isChangeable, notePreview, reservationStateLine } from "./reservation-labels";
import { delayChoices } from "./reservation-time";
import { editorLocks, openEditor } from "./edit-session";
import { NoteEditor } from "./note-editor";
import { SpokenText } from "./spoken-text";
import { granted, isDenied, NO_ACCESS, READ_ONLY, readOrDenied } from "../common/access";
import { jobsQueryKey } from "../common/query-keys";
import { controlsEdits, resumeConfirmKey } from "./reservation-edits";
import { useScheduleChanges } from "./use-changes";
import {
  accentText,
  bodyText,
  chipText,
  clockText,
  headingText,
  mutedText,
} from "../common/text-styles";
import { filled, outlined, pressFeedback } from "../common/button-styles";
import { TimeEditor } from "./time-editor";
import { useEditSession } from "./use-edit-session";
import { Toggle } from "../common/toggle";

export function ConversationControls(props: PluginButtonContentProps) {
  // Paseo opens a composer pill's popover only for an agent; the check is there because the SDK type also allows a
  // workspace.
  return props.context === "agent" ? <AgentControls {...props} agentId={props.agentId} /> : null;
}

function AgentControls({
  agentId,
  theme,
  host,
  layout,
  close,
}: PluginButtonContentProps & { agentId: string }) {
  const list = useRpc(listScheduledRpc);
  const setEnabled = useRpc(setEnabledRpc);
  const reschedule = useRpc(rescheduleRpc);
  const resumeNow = useRpc(resumeNowRpc);
  const dismiss = useRpc(dismissRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const queryKey = jobsQueryKey(host.id);
  const query = useQuery({
    queryKey,
    queryFn: () => readOrDenied(async () => (await list({})).jobs),
    refetchInterval: 120_000,
  });
  useScheduleChanges(queryClient, host.id, "controls");
  const [now, setNow] = useState(Date.now);
  const [session, dispatch] = useEditSession(query.data);
  const job = granted(query.data)?.find((entry) => entry.agentId === agentId);
  const changeable = job ? isChangeable(job) : false;
  const late = job ? resumeNowOnly(job, now) : false;
  const schedulable = changeable && !late;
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
    dismiss,
  });
  const action = useMutation(edits.action);
  const resume = useMutation(edits.resume);
  const remove = useMutation(edits.dismiss);
  const { colors } = theme;
  const muted = mutedText(theme);
  const text = bodyText(theme);
  const busy = action.isPending || resume.isPending || remove.isPending || !!job?.sending;
  const disabled = busy || query.isError || query.isPending;
  const locks = editorLocks(session);
  const noteLocked = disabled || locks.note;
  // Resume now, Change time and the delays must be locked while a note is being written (`locks.time`): the continue
  // could be sent without the unsaved note, and a delay could change the time the note is written for.
  const changeLocked = disabled || locks.time;
  const preview = job?.note ? notePreview(job.note, 200) : undefined;
  const button = (label: string, onPress: () => void, icon: string, unavailable = disabled) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={unavailable}
      onPress={onPress}
      style={({ pressed }) => outlined(colors, pressed, unavailable)}
    >
      <Icon name={icon} size={16} color={colors.foreground} />
      <Text style={{ ...text, flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
  return (
    <PopoverBody>
      <View
        testID={`resume-conversation-${agentId}`}
        style={{ padding: 16, gap: 16, width: "100%", maxWidth: 360 }}
      >
        {!layout.compact ? (
          <View
            style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8 }}
          >
            <Text accessibilityRole="header" style={headingText(theme)}>
              Auto Resume
            </Text>
            {job?.background ? <Text style={muted}>Background</Text> : null}
          </View>
        ) : job?.background ? (
          <Text style={muted}>Background</Text>
        ) : null}
        {query.isError && granted(query.data) ? (
          <View style={{ gap: 8 }}>
            <Text accessibilityRole="alert" style={muted}>
              Couldn’t refresh this reservation.
            </Text>
            {button("Refresh status", () => void query.refetch(), "RefreshCw", query.isFetching)}
          </View>
        ) : null}
        {query.isPending ? (
          <ActivityIndicator color={colors.foregroundMuted} />
        ) : isDenied(query.data) ? (
          <>
            <Text accessibilityRole="alert" style={muted}>
              {NO_ACCESS}
            </Text>
            {button("Close", close, "X", false)}
          </>
        ) : !query.data ? (
          <>
            <Text accessibilityRole="alert" style={muted}>
              Couldn’t load this reservation.
            </Text>
            {button("Refresh status", () => void query.refetch(), "RefreshCw", query.isFetching)}
          </>
        ) : !job ? (
          <>
            <Text style={muted}>Nothing scheduled for this conversation.</Text>
            {button("Close", close, "X", false)}
          </>
        ) : (
          <>
            {changeable ? null : <Text style={muted}>{READ_ONLY}</Text>}
            {editing === "time" && !busy && session?.time ? (
              <TimeEditor
                key={job.dueAt}
                job={job}
                now={now}
                compact
                stackDays
                theme={theme}
                locked={disabled}
                time={session.time}
                onChange={(entry) => dispatch({ type: "set-time", entry })}
                onSave={(dueAt) => action.mutate({ kind: "move", job, dueAt })}
                onCancel={() => dispatch({ type: "cancel" })}
              />
            ) : (
              <View style={{ gap: 4 }}>
                <Text style={muted}>{dayLabel(job.dueAt, now)}</Text>
                <View
                  style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}
                >
                  <Text style={clockText(theme)}>{clockLabel(job.dueAt)}</Text>
                  {schedulable ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Change time"
                      disabled={changeLocked}
                      hitSlop={6}
                      onPress={() => dispatch(openEditor("time", job))}
                      style={({ pressed }) => ({
                        ...pressFeedback(colors, pressed, changeLocked),
                        width: 32,
                        height: 32,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                      })}
                    >
                      <Icon name="Pencil" size={16} color={colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>
                <SpokenText
                  style={muted}
                  spoken={reservationStateLine("controls", job, relativeSpoken(job.dueAt, now))}
                >
                  {reservationStateLine("controls", job, relativeLabel(job.dueAt, now))}
                </SpokenText>
                {late ? (
                  <Text style={muted}>Its time has passed. Only Resume now sends it.</Text>
                ) : null}
                {job.waiting && !job.waitingForYou ? (
                  <SpokenText style={muted} spoken={`Next check ${relativeSpoken(job.dueAt, now)}`}>
                    Next check {relativeLabel(job.dueAt, now)}
                  </SpokenText>
                ) : null}
                {schedulable ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                    {delayChoices(job, now).map((choice) => {
                      const unavailable = changeLocked || !!choice.problem;
                      return (
                        <Pressable
                          key={choice.label}
                          accessibilityRole="button"
                          accessibilityLabel={choice.spoken}
                          accessibilityHint={choice.problem ?? undefined}
                          disabled={unavailable}
                          hitSlop={{ top: 8, bottom: 8 }}
                          onPress={() => action.mutate({ kind: "move", job, dueAt: choice.dueAt })}
                          style={({ pressed }) => ({
                            ...outlined(colors, pressed, unavailable),
                            paddingVertical: 4,
                            paddingHorizontal: 10,
                            borderRadius: 999,
                          })}
                        >
                          <Text style={chipText(theme)}>{choice.label}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            )}
            {schedulable ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <Text style={{ ...text, flex: 1 }}>Resume this reservation</Text>
                <Toggle
                  theme={theme}
                  value={job.enabled}
                  disabled={disabled}
                  accessibilityLabel="Resume this reservation"
                  onValueChange={(enabled) => action.mutate({ kind: "toggle", job, enabled })}
                />
              </View>
            ) : null}
            {changeable ? (
              session?.kind === "note" ? (
                <NoteEditor
                  job={job}
                  session={session}
                  dispatch={dispatch}
                  hostId={host.id}
                  theme={theme}
                  locked={disabled}
                />
              ) : preview ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Edit extra instructions"
                  accessibilityHint={preview}
                  disabled={noteLocked}
                  onPress={() => dispatch(openEditor("note", job))}
                  style={({ pressed }) => ({
                    ...pressFeedback(colors, pressed, noteLocked),
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 8,
                    padding: 10,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                  })}
                >
                  <Icon name="NotebookPen" size={16} color={colors.foregroundMuted} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={muted}>Extra instructions</Text>
                    <Text style={text} numberOfLines={2}>
                      {preview}
                    </Text>
                  </View>
                  <Icon name="Pencil" size={16} color={colors.foregroundMuted} />
                </Pressable>
              ) : (
                button(
                  "Add extra instructions",
                  () => dispatch(openEditor("note", job)),
                  "NotebookPen",
                  noteLocked,
                )
              )
            ) : preview ? (
              <View style={{ gap: 2 }}>
                <Text style={muted}>Extra instructions</Text>
                <Text style={text} numberOfLines={2}>
                  {preview}
                </Text>
              </View>
            ) : null}
            {changeable ? (
              <>
                {/* `job.dueAt` alone must not be the key: a question opened for one reservation would stay open for
                  another that replaced it at the same time, and Send would continue that one. TimeEditor, a sibling,
                  already has `job.dueAt` as its key. */}
                <ResumeNow
                  key={resumeConfirmKey(job)}
                  theme={theme}
                  disabled={changeLocked}
                  pending={resume.isPending}
                  onSend={() => resume.mutate(job)}
                />
                {job.waitingForYou
                  ? button("Dismiss", () => remove.mutate(job), "X", changeLocked)
                  : null}
                {action.isPending ? (
                  <ActivityIndicator size="small" color={colors.foregroundMuted} />
                ) : null}
              </>
            ) : null}
          </>
        )}
      </View>
    </PopoverBody>
  );
}

// COMPAT(popoverScroll): added in v0.20.0, remove once floor >= v0.20.0. Older apps scroll the popover themselves, and a
// second scroller in their phone sheet would also set the sheet's height. The SDK gives no app version, but `sdkUi`,
// which the app supplies, has `ComposerPill` only from 0.20 on.
const appScrollsPopover = !("ComposerPill" in sdkUi);

function PopoverBody({ children }: { children: ReactNode }) {
  if (appScrollsPopover) return <>{children}</>;
  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">
        {children}
      </ScrollView>
    </View>
  );
}

/** Resume now must ask for a confirmation, because a sent continue cannot be taken back. */
function ResumeNow({
  theme,
  disabled,
  pending,
  onSend,
}: {
  theme: PluginButtonContentProps["theme"];
  disabled: boolean;
  pending: boolean;
  onSend(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  const { colors } = theme;
  const text = bodyText(theme);
  const shared = { flexGrow: 1, flexShrink: 1, flexBasis: text.fontSize * 8 };
  const primary = (label: string, onPress: () => void, icon?: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        ...filled(colors, pressed, disabled),
        ...(confirming ? shared : null),
      })}
    >
      {icon ? <Icon name={icon} size={16} color={colors.accentForeground} /> : null}
      <Text style={{ ...accentText(theme), flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
  if (pending)
    return (
      <View style={outlined(colors, false)}>
        <ActivityIndicator size="small" color={colors.foregroundMuted} />
      </View>
    );
  if (!confirming) return primary("Resume now", () => setConfirming(true), "Play");
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityLiveRegion="polite" style={text}>
        Send the continue now?
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          onPress={() => setConfirming(false)}
          style={({ pressed }) => ({ ...outlined(colors, pressed), ...shared })}
        >
          <Text style={text}>Cancel</Text>
        </Pressable>
        {primary("Send", () => {
          setConfirming(false);
          onSend();
        })}
      </View>
    </View>
  );
}
