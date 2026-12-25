import { Pressable, Text, View } from "react-native";
import { outlined } from "../common/button-styles";
import type { SaveNote } from "./settings-edits";
import { bodyText, dangerText, type Colors } from "../common/text-styles";

/**
 * The note must not be a live region: the toast already announces the same failure, and a screen reader would read it
 * twice.
 */
export function SaveFailureNote({ note, colors }: { note: SaveNote; colors: Colors }) {
  if (!note) return null;
  const { message, reload } = note;
  return (
    <View style={{ gap: 8, paddingHorizontal: 4, flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
      <Text style={[dangerText(colors), { flex: 1, minWidth: 200 }]}>{message}</Text>
      {reload ? (
        <Pressable
          accessibilityRole="button" accessibilityLabel="Reload" accessibilityState={{ disabled: reload.disabled }} disabled={reload.disabled}
          onPress={() => void reload.press()} style={({ pressed }) => outlined(colors, pressed, reload.disabled)}
        >
          <Text style={bodyText(colors)}>Reload</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
