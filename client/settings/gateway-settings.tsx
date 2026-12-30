import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ComponentType,
  type ReactNode,
} from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { MAX_TRUSTED_GATEWAYS } from "../../shared/settings";
import { filled, outlined } from "../common/button-styles";
import { gatewayEdit, startGatewayEdit } from "./gateway-edit";
import type { GatewayDiscovery, GatewayProvider } from "./gateway-discovery";
import {
  accentText,
  bodyText,
  dangerText,
  inputText,
  mutedText,
  type Colors,
  type Theme,
} from "../common/text-styles";

type KeyPress = { key: string; stopPropagation(): void };
/** View reports keys on web; the installed React Native types do not list that yet. */
const KeyView = View as ComponentType<
  ComponentProps<typeof View> & { onKeyDown?: (event: KeyPress) => void }
>;

function Action({
  text,
  label = text,
  primary = false,
  disabled,
  onPress,
  theme,
}: {
  text: string;
  label?: string;
  primary?: boolean;
  disabled: boolean;
  onPress(): void;
  theme: Theme;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => (primary ? filled : outlined)(theme.colors, pressed, disabled)}
    >
      <Text style={primary ? accentText(theme) : bodyText(theme)}>{text}</Text>
    </Pressable>
  );
}

const ICON_BUTTON_SIZE = 32;
const ROW_GAP = 8;

const iconButton = (colors: Colors, active: boolean, unavailable = false) => ({
  width: ICON_BUTTON_SIZE,
  height: ICON_BUTTON_SIZE,
  borderRadius: 6,
  alignItems: "center" as const,
  justifyContent: "center" as const,
  backgroundColor: active ? colors.surface2 : "transparent",
  opacity: unavailable ? 0.4 : 1,
});

/**
 * In the mobile app a tap elsewhere takes no focus from the mark, so `onBlur` never hides the explanation and a timer
 * has to.
 */
const TAPPED_MS = 4000;

function TrustedMark({ url, theme }: { url: string; theme: Theme }) {
  const { colors } = theme;
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tapped, setTapped] = useState(false);
  const shown = hovered || focused || tapped;
  // Whether the explanation is shown must be read in `onPressIn`: a touch also focuses the mark before `press` runs, so
  // the first tap would find the explanation shown and hide it again.
  const shownAtPress = useRef<boolean | null>(null);
  const press = () => {
    const dismiss = shownAtPress.current ?? shown;
    shownAtPress.current = null;
    setTapped(!dismiss);
    if (!dismiss) return;
    setHovered(false);
    setFocused(false);
  };
  useEffect(() => {
    if (!tapped || Platform.OS === "web") return;
    const timer = setTimeout(() => setTapped(false), TAPPED_MS);
    return () => clearTimeout(timer);
  }, [tapped]);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Trusted gateway ${url}`}
        hitSlop={4}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={() => {
          setFocused(false);
          setTapped(false);
        }}
        onPressIn={() => {
          shownAtPress.current = shown;
        }}
        onPress={press}
        style={iconButton(colors, false)}
      >
        <Icon name="ShieldCheck" size={20} color={colors.statusSuccess} />
      </Pressable>
      {shown ? (
        // The explanation must stay above the mark, where Paseo's settings card does not clip it, and must take no
        // pointer events, so that it never blocks a press on what it covers. It is placed against the row, which bounds
        // its width, and starts from the row's center, where the mark is however many lines the address takes.
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            bottom: "50%",
            marginBottom: ICON_BUTTON_SIZE / 2,
            left: 0,
            right: ICON_BUTTON_SIZE + ROW_GAP,
            alignItems: "flex-end",
            zIndex: 10,
            elevation: 6,
          }}
        >
          <View
            style={{
              minWidth: 132,
              maxWidth: "100%",
              paddingVertical: 6,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={[mutedText(theme), { color: colors.foreground, textAlign: "center" }]}>
              Trusted gateway
            </Text>
          </View>
        </View>
      ) : null}
    </>
  );
}

function Section({ title, theme, children }: { title: string; theme: Theme; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={[mutedText(theme), { fontWeight: "600" }]}>
        {title}
      </Text>
      {children}
    </View>
  );
}

type Panel = Extract<ReturnType<typeof gatewayEdit>, { kind: "show" }>["panel"];
type Row = NonNullable<Panel["configured"]>;
type Field = NonNullable<Row["field"]>;
type Confirmation = NonNullable<Row["confirmation"]>;

export function GatewaySettings({
  provider,
  discovery,
  urls,
  saving,
  draft,
  onDraft,
  onSave,
  theme,
}: {
  provider: Pick<GatewayProvider, "label">;
  discovery: GatewayDiscovery;
  urls: readonly string[];
  saving: boolean;
  draft: string;
  onDraft(update: (current: string) => string): void;
  onSave(urls: string[], message: string): Promise<boolean>;
  theme: Theme;
}) {
  const { colors } = theme;
  const { label } = provider;
  const [local, setLocal] = useState(startGatewayEdit);
  const edit = gatewayEdit(local, {
    label,
    configured: discovery.url,
    urls,
    saving,
    draft,
    setLocal,
    onDraft,
    onSave,
  });
  if (edit.kind === "reconcile") {
    setLocal(edit.next);
    return null;
  }
  const panel = edit.panel;

  const onKey = (event: KeyPress) => {
    if (event.key !== "Escape" || panel.cancelOnEscape === null) return;
    event.stopPropagation();
    panel.cancelOnEscape();
  };

  const confirmation = (entry: Confirmation) => (
    <View
      accessibilityLiveRegion="polite"
      style={{ gap: 10, padding: 12, borderRadius: 6, backgroundColor: colors.surface2 }}
    >
      {entry.showUrl ? (
        <Text selectable style={bodyText(theme)}>
          {entry.url}
        </Text>
      ) : null}
      {entry.replaces !== null ? (
        <Text
          style={mutedText(theme)}
        >{`Replaces ${entry.replaces}, which will no longer be trusted.`}</Text>
      ) : null}
      <Text style={mutedText(theme)}>
        Automatic resumes through this gateway may incur charges. This plugin can't verify that it
        uses subscription billing.
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
        <Action
          text="Cancel"
          disabled={entry.cancel.disabled}
          onPress={entry.cancel.press}
          theme={theme}
        />
        <Action
          text="Confirm trust"
          label={`Confirm trust for ${entry.url} for ${label}`}
          primary
          disabled={entry.confirm.disabled}
          onPress={() => void entry.confirm.press()}
          theme={theme}
        />
      </View>
    </View>
  );

  const field = (entry: Field) => (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <TextInput
          // The key must change with the edited address: `autoFocus` works only when the field is mounted, so a field
          // reused for another address would not take the focus.
          key={entry.key}
          autoFocus
          accessibilityLabel={`Trusted gateway base URL for ${label}`}
          value={entry.text}
          onChangeText={entry.change}
          onSubmitEditing={entry.ask.press}
          onKeyPress={(event) => {
            if (event.nativeEvent.key === "Escape" && !entry.cancel.disabled) entry.cancel.press();
          }}
          editable={entry.editable}
          placeholder="https://gateway.example"
          placeholderTextColor={colors.foregroundMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={{
            ...inputText(theme, "base"),
            flexGrow: 1,
            flexShrink: 1,
            flexBasis: 220,
            minHeight: 40,
            paddingVertical: 8,
            paddingHorizontal: 12,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 6,
            backgroundColor: colors.surface2,
          }}
        />
        {entry.confirmation === null ? (
          <>
            <Action
              text="Cancel"
              disabled={entry.cancel.disabled}
              onPress={entry.cancel.press}
              theme={theme}
            />
            <Action
              text="Trust"
              label={
                entry.askUrl !== null
                  ? `Trust ${entry.askUrl} for ${label}`
                  : `Trust gateway for ${label}`
              }
              disabled={entry.ask.disabled}
              onPress={entry.ask.press}
              theme={theme}
            />
          </>
        ) : null}
      </View>
      {entry.problem ? (
        <Text accessibilityLiveRegion="polite" style={dangerText(theme)}>
          {entry.problem}
        </Text>
      ) : null}
      {entry.confirmation !== null ? confirmation(entry.confirmation) : null}
    </View>
  );

  const row = (entry: Row) => (
    <View key={entry.url} style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: ROW_GAP, minHeight: 36 }}>
        <Text selectable style={[bodyText(theme), { flex: 1, minWidth: 0 }]}>
          {entry.url}
        </Text>
        {entry.trusted ? (
          <TrustedMark url={entry.url} theme={theme} />
        ) : entry.trust === null ? null : (
          <Action
            text="Trust"
            label={`Trust ${entry.url} for ${label}`}
            disabled={entry.trust.disabled}
            onPress={entry.trust.press}
            theme={theme}
          />
        )}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Gateway actions for ${entry.url} for ${label}`}
          aria-expanded={entry.menu !== null}
          disabled={entry.actions.disabled}
          hitSlop={4}
          onPress={entry.actions.press}
          style={({ pressed }) =>
            iconButton(colors, pressed || entry.menu !== null, entry.actions.disabled)
          }
        >
          <Icon name="Ellipsis" size={18} color={colors.foregroundMuted} />
        </Pressable>
      </View>
      {entry.menu !== null ? (
        // The menu must be drawn under its row, not floating, because Paseo's settings card clips whatever extends past
        // the card.
        <View
          style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}
        >
          <Action
            text="Edit"
            label={`Edit ${entry.url} for ${label}`}
            disabled={entry.menu.edit.disabled}
            onPress={entry.menu.edit.press}
            theme={theme}
          />
          {entry.menu.remove !== null ? (
            <Action
              text="Remove trust"
              label={`Remove trust for ${entry.url} for ${label}`}
              disabled={entry.menu.remove.disabled}
              onPress={entry.menu.remove.press}
              theme={theme}
            />
          ) : null}
        </View>
      ) : null}
      {entry.confirmation !== null ? confirmation(entry.confirmation) : null}
      {entry.field !== null ? field(entry.field) : null}
    </View>
  );

  const footer = panel.footer;

  return (
    <KeyView onKeyDown={onKey} style={{ gap: 14 }}>
      {panel.configured !== null ? (
        <Section title="Configured endpoints" theme={theme}>
          {row(panel.configured)}
        </Section>
      ) : discovery.status === "pending" ? (
        <Text style={mutedText(theme)}>Checking provider settings…</Text>
      ) : discovery.status === "failed" ? (
        <Text style={mutedText(theme)}>
          Couldn't check provider settings. You can still add a gateway.
        </Text>
      ) : null}
      {panel.others.length ? (
        <Section title="Other gateways" theme={theme}>
          {panel.others.map((entry) => row(entry))}
        </Section>
      ) : null}
      {"field" in footer ? (
        field(footer.field)
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Add gateway for ${label}`}
          disabled={footer.add.disabled}
          hitSlop={6}
          onPress={footer.add.press}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            alignSelf: "flex-start",
            gap: 6,
            minHeight: 32,
            opacity: footer.add.disabled ? 0.4 : pressed ? 0.7 : 1,
          })}
        >
          <Icon name="Plus" size={16} color={colors.foreground} />
          <Text style={bodyText(theme)}>Add gateway</Text>
        </Pressable>
      )}
      {panel.showLimit ? (
        <Text
          style={mutedText(theme)}
        >{`Up to ${MAX_TRUSTED_GATEWAYS} gateways can be trusted. Remove one to add another.`}</Text>
      ) : null}
    </KeyView>
  );
}
