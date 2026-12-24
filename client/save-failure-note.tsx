import { Pressable, Text, View } from "react-native";
import { outlined } from "./button-styles";
import type { SaveFailure } from "./save-failure";
import { bodyText, dangerText, type Colors } from "./text-styles";

/** The failed save's message beside its control. Not a live region: the toast already announces it. */
export function SaveFailureNote({ failure, onReload, saving, colors }: { failure: SaveFailure | null; onReload(): Promise<void>; saving: boolean; colors: Colors }) {
  if (!failure) return null;
  return (
    <View style={{ gap: 8, paddingHorizontal: 4, flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
      <Text style={[dangerText(colors), { flex: 1, minWidth: 200 }]}>{failure.message}</Text>
      {failure.reload ? (
        <Pressable
          accessibilityRole="button" accessibilityLabel="Reload" accessibilityState={{ disabled: saving }} disabled={saving}
          onPress={() => void onReload()} style={({ pressed }) => outlined(colors, pressed, saving)}
        >
          <Text style={bodyText(colors)}>Reload</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
