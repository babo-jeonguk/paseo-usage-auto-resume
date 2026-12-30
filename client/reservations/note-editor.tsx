import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { NOTE_MAX_CHARS } from "../../shared/prompt";
import { setNoteRpc, type ScheduledJob } from "../../shared/rpc";
import { filled, outlined } from "../common/button-styles";
import type { EditEvent, EditSession } from "./edit-session";
import { charactersLeft } from "../common/characters-left";
import { noteEdit } from "./reservation-edits";
import { accentText, bodyText, dangerText, inputText, mutedText } from "../common/text-styles";

type Theme = PluginSurfaceProps["theme"];

export function NoteEditor(props: {
  job: ScheduledJob;
  session: EditSession;
  dispatch(event: EditEvent): void;
  hostId: string;
  theme: Theme;
  locked?: boolean;
}) {
  const { job, session, dispatch, theme } = props;
  const { colors } = theme;
  const setNote = useRpc(setNoteRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const { agentId } = job;
  const save = useMutation(
    noteEdit({ hostId: props.hostId, queryClient, toast, dispatch, agentId, setNote }),
  );
  const submit = (note: string) => {
    dispatch({ type: "save" });
    save.mutate({ note, reservation: session.reservation, opened: session.opened });
  };

  const { draft: text, problem } = session;
  const busy = session.saving;
  const blocked = busy || !!props.locked;
  // This must compare with `job.note`, not with the note as it was when the editor opened: another screen may have
  // changed the saved note since, and Save could stay disabled although the draft differs from it.
  const unchanged = text.trim() === (job.note ?? "");
  const left = charactersLeft(text.length, NOTE_MAX_CHARS);
  const button = (label: string, onPress: () => void, unavailable: boolean) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={unavailable}
      onPress={onPress}
      style={({ pressed }) => outlined(colors, pressed, unavailable)}
    >
      <Text style={bodyText(theme)}>{label}</Text>
    </Pressable>
  );
  return (
    <View style={{ gap: 8 }}>
      <TextInput
        accessibilityLabel={`Extra instructions for ${job.title ?? "Untitled agent"}`}
        multiline
        numberOfLines={5}
        maxLength={NOTE_MAX_CHARS}
        autoFocus
        value={text}
        onChangeText={(value) => dispatch({ type: "type", text: value })}
        editable={!busy}
        placeholder="Extra instructions sent after the continue prompt"
        placeholderTextColor={colors.foregroundMuted}
        textAlignVertical="top"
        onKeyPress={(event) => {
          if (event.nativeEvent.key === "Escape") dispatch({ type: "escape" });
        }}
        style={{
          ...inputText(theme, "content"),
          minHeight: 112,
          maxHeight: 220,
          borderWidth: 1,
          borderColor: colors.border,
          borderRadius: 6,
          paddingVertical: 8,
          paddingHorizontal: 10,
        }}
      />
      {problem ? (
        <Text accessibilityRole="alert" style={dangerText(theme)}>
          {problem}
        </Text>
      ) : left ? (
        <Text accessibilityLiveRegion="polite" style={mutedText(theme)}>
          {left}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {job.note ? button("Remove", () => submit(""), blocked) : null}
        <View style={{ flex: 1 }} />
        {button("Cancel", () => dispatch({ type: "cancel" }), busy)}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Save extra instructions"
          aria-busy={busy}
          disabled={blocked || unchanged}
          onPress={() => submit(text)}
          style={({ pressed }) => filled(colors, pressed, blocked || unchanged)}
        >
          {busy ? <ActivityIndicator size="small" color={colors.accentForeground} /> : null}
          <Text style={accentText(theme)}>Save</Text>
        </Pressable>
      </View>
    </View>
  );
}
