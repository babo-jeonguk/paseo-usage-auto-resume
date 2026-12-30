import { useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { Icon, SettingsAction, SettingsCard, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, type ComponentProps, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { DEFAULT_CONTINUE_PROMPT } from "../../shared/prompt";
import { PROMPT_MAX_CHARS, resumeSettings, ResumeSettingsSchema } from "../../shared/settings";
import { filled, outlined } from "../common/button-styles";
import { charactersLeft } from "../common/characters-left";
import { SaveFailureNote } from "./save-failure-note";
import { OVERLOAD_RETRY_LABEL, type ResumeEdits } from "./settings-edits";
import { promptToSave } from "./settings-values";
import {
  accentText,
  bodyText,
  headingText,
  inputText,
  mutedText,
  unsizedText,
} from "../common/text-styles";
import { Toggle } from "../common/toggle";
import { useResumeEdits } from "./use-settings-edits";

type ReadyResumeSettings = Extract<SettingsState<typeof ResumeSettingsSchema>, { status: "ready" }>;
type ReadyResumeEdits = Extract<ResumeEdits, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];

const OVERLOAD_RETRY_INFO =
  "If a turn fails because the provider is busy, retry the turn up to 3 times — about 3, 10, then 25 minutes later.";
const OVERLOAD_RETRY_FINE = "Claude, Codex and Antigravity only. Usage limits are checked first.";
/** View accepts pointer events on web; the installed React Native types do not list them yet. */
const HoverView = View as ComponentType<
  ComponentProps<typeof View> & { onPointerEnter?: () => void; onPointerLeave?: () => void }
>;

function PromptEditor({
  settings,
  prompt,
  theme,
}: {
  settings: ReadyResumeSettings;
  prompt: ReadyResumeEdits["prompt"];
  theme: Theme;
}) {
  const { colors } = theme;
  const saved = settings.values.continuePrompt;
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved ?? DEFAULT_CONTINUE_PROMPT;
  const next = promptToSave(text);
  const changed = next !== saved;
  const clearDraft = () => setDraft(null);
  const canSave = changed && !settings.saving;
  const canReset = (saved !== null || text !== DEFAULT_CONTINUE_PROMPT) && !settings.saving;
  const left = charactersLeft(text.length, PROMPT_MAX_CHARS);
  const status = [
    saved === null ? "Default prompt" : "Custom prompt",
    changed ? "unsaved changes" : null,
    left,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsCard>
      <TextInput
        accessibilityLabel="Continue prompt"
        multiline
        numberOfLines={8}
        maxLength={PROMPT_MAX_CHARS}
        value={text}
        onChangeText={setDraft}
        editable={!settings.saving}
        placeholder="Empty sends the default prompt"
        placeholderTextColor={colors.foregroundMuted}
        textAlignVertical="top"
        style={{
          ...inputText(theme, "content"),
          minHeight: 184,
          maxHeight: 360,
          paddingVertical: 12,
          paddingHorizontal: 16,
        }}
      />
      <View style={{ gap: 12, paddingVertical: 12, paddingHorizontal: 16 }}>
        <Text accessibilityLiveRegion="polite" style={mutedText(theme)}>
          {status}
        </Text>
        <SaveFailureNote note={prompt.note} theme={theme} />
        <View
          style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Reset to default"
            disabled={!canReset}
            onPress={() => void prompt.resetToDefault(clearDraft)}
            style={({ pressed }) => outlined(colors, pressed, !canReset)}
          >
            <Text style={bodyText(theme)}>Reset to default</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Save"
            aria-busy={settings.saving}
            disabled={!canSave}
            onPress={() => void prompt.save(text, clearDraft)}
            style={({ pressed }) => filled(colors, pressed, !canSave)}
          >
            {settings.saving ? (
              <ActivityIndicator size="small" color={colors.accentForeground} />
            ) : null}
            <Text style={accentText(theme)}>Save</Text>
          </Pressable>
        </View>
      </View>
    </SettingsCard>
  );
}

/**
 * Paseo's `SettingsCard` clips its children, which would cut off the tooltip above the row, so this component draws the
 * surface of the card itself.
 */
function OverloadRetrySetting({
  value,
  disabled,
  onValueChange,
  theme,
}: {
  value: boolean;
  disabled: boolean;
  onValueChange(value: boolean): void;
  theme: Theme;
}) {
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = bodyText(theme);
  const clearHide = () => {
    if (hideTimer.current) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };
  const show = () => {
    clearHide();
    setOpen(true);
  };
  // A short delay lets the pointer move from the label into the tooltip without closing it.
  const hide = () => {
    if (pinned) return;
    clearHide();
    hideTimer.current = setTimeout(() => setOpen(false), 120);
  };
  const dismiss = () => {
    clearHide();
    setPinned(false);
    setOpen(false);
  };
  useEffect(() => () => clearHide(), []);
  return (
    <View
      style={{
        position: "relative",
        backgroundColor: colors.surface1,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 12,
          paddingVertical: 16,
          paddingHorizontal: 16,
        }}
      >
        <HoverView
          onPointerEnter={show}
          onPointerLeave={hide}
          style={{
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: 160,
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 6,
          }}
        >
          <Text style={[text, { flexShrink: 1 }]}>{OVERLOAD_RETRY_LABEL}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`About ${OVERLOAD_RETRY_LABEL}`}
            accessibilityHint="Shows what this setting does."
            aria-expanded={open}
            hitSlop={8}
            onFocus={show}
            onBlur={dismiss}
            onPress={() => {
              const next = !pinned;
              setPinned(next);
              setOpen(next);
            }}
            style={({ pressed }) => ({
              width: 20,
              height: 20,
              borderRadius: 10,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed || open ? colors.surface2 : "transparent",
            })}
          >
            <Icon name="Info" size={15} color={open ? colors.foreground : colors.foregroundMuted} />
          </Pressable>
        </HoverView>
        <Toggle
          theme={theme}
          value={value}
          disabled={disabled}
          accessibilityLabel={OVERLOAD_RETRY_LABEL}
          onValueChange={onValueChange}
        />
      </View>
      {open ? (
        <HoverView
          onPointerEnter={show}
          onPointerLeave={hide}
          accessibilityLiveRegion="polite"
          style={{
            position: "absolute",
            bottom: "100%",
            right: 0,
            marginBottom: 8,
            width: Math.max(300, text.fontSize * 20),
            maxWidth: "100%",
            gap: 6,
            paddingVertical: 10,
            paddingHorizontal: 12,
            backgroundColor: colors.surface1,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            shadowColor: "#000",
            shadowOpacity: 0.18,
            shadowRadius: 12,
            shadowOffset: { width: 0, height: 4 },
            elevation: 6,
            zIndex: 10,
          }}
        >
          <Text style={text}>{OVERLOAD_RETRY_INFO}</Text>
          <Text style={mutedText(theme)}>{OVERLOAD_RETRY_FINE}</Text>
        </HoverView>
      ) : null}
    </View>
  );
}

export function ResumeSettings({ theme }: { theme: Theme }) {
  const settings = useSettings(resumeSettings);
  const edits = useResumeEdits(settings);
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 8 }}>
        <View style={{ gap: 4 }}>
          <Text accessibilityRole="header" style={headingText(theme)}>
            Continue prompt
          </Text>
          <Text style={mutedText(theme)}>Sent to the agent when its reservation continues.</Text>
        </View>
        {settings.status === "ready" ? (
          edits.status === "ready" ? (
            <PromptEditor settings={settings} prompt={edits.prompt} theme={theme} />
          ) : null
        ) : settings.status === "loading" ? (
          <Text style={unsizedText(theme)}>Loading the continue prompt…</Text>
        ) : (
          <View style={{ gap: 8 }}>
            <SettingsCard>
              <SettingsAction
                label="The continue prompt could not be read"
                hint={`${settings.error}\nContinues send the default prompt until this is fixed.`}
                actionLabel="Retry"
                onPress={() => void edits.retryRead()}
              />
              {edits.status === "invalid" ? (
                <SettingsAction
                  label="Reset the continue prompt"
                  hint="Goes back to the default prompt."
                  actionLabel="Reset"
                  disabled={settings.saving}
                  onPress={() => void edits.documentReset.save()}
                />
              ) : null}
            </SettingsCard>
            <SaveFailureNote note={edits.documentReset.note} theme={theme} />
          </View>
        )}
      </View>
      {settings.status === "ready" && edits.status === "ready" ? (
        <View style={{ gap: 8 }}>
          <View style={{ gap: 4 }}>
            <Text accessibilityRole="header" style={headingText(theme)}>
              Labs
            </Text>
            <Text style={mutedText(theme)}>Experimental automatic resumes still being tested.</Text>
          </View>
          <OverloadRetrySetting
            value={settings.values.overloadRetry}
            disabled={settings.saving}
            onValueChange={(overloadRetry) => void edits.labs.save(overloadRetry)}
            theme={theme}
          />
          <SaveFailureNote note={edits.labs.note} theme={theme} />
        </View>
      ) : null}
    </View>
  );
}
