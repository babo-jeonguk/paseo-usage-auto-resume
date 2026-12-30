import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useReducer } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import type { ScheduledJob } from "../../shared/rpc";
import { readTimeField, type TimeDraft, type TimeEntry } from "./edit-session";
import { relativeLabel, relativeSpoken } from "./local-time";
import { SpokenText } from "./spoken-text";
import { fontSizes, smallText } from "../common/text-styles";

type Theme = PluginScreenProps["theme"];

function createTimeEditorStyles(theme: Theme, compact: boolean, fontScale: number) {
  const { colors } = theme;
  const fontSize = fontSizes(theme, "timeEditor");
  const inputSize = compact ? fontSize.xl : fontSize["2xl"];
  // "00:00" in tabular digits is up to 2.9 times as wide as its text size; 18 is the padding and the border.
  const inputWidth = Math.max(compact ? 74 : 92, Math.ceil(inputSize * fontScale * 2.9) + 18);
  return {
    iconButton: {
      width: 36,
      height: 36,
      borderRadius: 6,
      alignItems: "center" as const,
      justifyContent: "center" as const,
    },
    pressed: { backgroundColor: colors.surface2 },
    disabled: { opacity: 0.4 },
    edit: { gap: 8, marginBottom: 6 },
    editLine: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      alignItems: "center" as const,
      gap: compact ? 4 : 8,
    },
    editActions: {
      flexDirection: "row" as const,
      gap: compact ? 4 : 8,
      marginLeft: "auto" as const,
    },
    editInput: {
      width: inputWidth,
      maxWidth: "100%" as const,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      paddingHorizontal: 8,
      paddingVertical: 4,
      color: colors.foreground,
      fontSize: inputSize,
      fontVariant: ["tabular-nums" as const],
    },
    segments: {
      alignSelf: "flex-start" as const,
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      maxWidth: "100%" as const,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 6,
      overflow: "hidden" as const,
    },
    segment: { paddingHorizontal: compact ? 9 : 12, paddingVertical: 6 },
    segmentActive: { backgroundColor: colors.surface2 },
    segmentText: { ...smallText(theme), color: colors.foregroundMuted, fontWeight: "500" as const },
    segmentTextActive: { color: colors.foreground },
    save: { backgroundColor: colors.accent },
    editHint: { color: colors.foregroundMuted, fontSize: fontSize.sm },
    editError: { color: colors.statusDanger, fontSize: fontSize.sm },
  };
}

export function TimeEditor(props: {
  job: ScheduledJob;
  now: number;
  compact: boolean;
  stackDays?: boolean;
  theme: Theme;
  time: TimeDraft;
  onChange(entry: TimeEntry): void;
  locked?: boolean;
  onSave(dueAt: string): void;
  onCancel(): void;
}) {
  const { job, now, theme } = props;
  const { fontScale } = useWindowDimensions();
  const styles = createTimeEditorStyles(theme, props.compact, fontScale);
  const { entry } = props.time;
  const { text, day } = entry;
  const field = readTimeField(props.time, job, !!props.locked);
  const { choices, feedback, disabled: blocked } = field;
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const save = () => {
    const result = field.save();
    if (result.kind === "close") props.onCancel();
    else if (result.kind === "move") props.onSave(result.dueAt);
    else if (!blocked) redraw();
  };
  const daysBelow = props.stackDays || (props.compact && choices.length > 2);

  const days = (
    <View style={styles.segments} accessibilityRole="radiogroup">
      {choices.map((choice) => {
        const active = choice.offset === day;
        return (
          <Pressable
            key={choice.offset}
            accessibilityRole="radio"
            aria-checked={active}
            hitSlop={{ top: 6, bottom: 6 }}
            onPress={() => props.onChange({ ...entry, day: choice.offset })}
            style={[styles.segment, active ? styles.segmentActive : null]}
          >
            <Text style={[styles.segmentText, active ? styles.segmentTextActive : null]}>
              {choice.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View style={styles.edit}>
      <View style={styles.editLine}>
        <TextInput
          value={text}
          onChangeText={(value) => props.onChange({ ...entry, text: value })}
          autoFocus
          selectTextOnFocus
          maxLength={5}
          placeholder="HH:MM"
          placeholderTextColor={theme.colors.foregroundMuted}
          keyboardType="numbers-and-punctuation"
          returnKeyType="done"
          accessibilityLabel={`New time for ${job.title ?? "Untitled agent"}`}
          onSubmitEditing={save}
          onKeyPress={(event) => {
            if (event.nativeEvent.key === "Escape") props.onCancel();
          }}
          style={styles.editInput}
        />
        {daysBelow ? null : days}
        <View style={styles.editActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Cancel"
            hitSlop={8}
            onPress={props.onCancel}
            style={({ pressed }) => [styles.iconButton, pressed ? styles.pressed : null]}
          >
            <Icon name="X" size={18} color={theme.colors.foregroundMuted} />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save time"
            hitSlop={8}
            disabled={blocked}
            onPress={save}
            style={[styles.iconButton, styles.save, blocked ? styles.disabled : null]}
          >
            <Icon name="Check" size={18} color={theme.colors.accentForeground} />
          </Pressable>
        </View>
      </View>
      {daysBelow ? days : null}
      {feedback.kind === "problem" ? (
        <Text style={styles.editError} accessibilityLiveRegion="polite">
          {feedback.message}
        </Text>
      ) : (
        <SpokenText
          style={styles.editHint}
          spoken={`${job.waiting ? "Checks again" : "Continues"} ${relativeSpoken(feedback.dueAt, now)}.`}
        >
          {job.waiting ? "Checks again" : "Continues"} {relativeLabel(feedback.dueAt, now)}.
        </SpokenText>
      )}
    </View>
  );
}
