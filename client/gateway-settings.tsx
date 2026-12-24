import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { discoverGatewayRpc, type DiscoveredProvider } from "../shared/rpc";
import { MAX_TRUSTED_GATEWAYS, normalizeGatewayUrl, type TrustedGatewayCli } from "../shared/settings";
import { filled, outlined } from "./button-styles";
import { gatewayDraft, gatewayLimitReached } from "./settings-values";
import { accentText, bodyText, dangerText, inputText, mutedText } from "./text-styles";

type Colors = PluginSurfaceProps["theme"]["colors"];
type KeyPress = { key: string; stopPropagation(): void };
/** View reports keys on web; the installed React Native types do not list that yet. */
const KeyView = View as ComponentType<ComponentProps<typeof View> & { onKeyDown?: (event: KeyPress) => void }>;

function Action({ text, label = text, primary = false, disabled, onPress, colors }: {
  text: string;
  label?: string;
  primary?: boolean;
  disabled: boolean;
  onPress(): void;
  colors: Colors;
}) {
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => (primary ? filled : outlined)(colors, pressed, disabled)}
    >
      <Text style={primary ? accentText(colors) : bodyText(colors)}>{text}</Text>
    </Pressable>
  );
}

const iconButton = (colors: Colors, active: boolean, unavailable = false) => ({
  width: 32, height: 32, borderRadius: 6, alignItems: "center" as const, justifyContent: "center" as const,
  backgroundColor: active ? colors.surface2 : "transparent", opacity: unavailable ? 0.4 : 1,
});

/** How long a tap shows the explanation in the mobile app, where tapping elsewhere takes no focus away. */
const TAPPED_MS = 4000;

/**
 * The mark of a trusted address. Hover, focus and a tap each show what it means on their own, so
 * losing one leaves it open for the others; a tap while it shows dismisses it for all of them.
 */
function TrustedMark({ url, colors }: { url: string; colors: Colors }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tapped, setTapped] = useState(false);
  const shown = hovered || focused || tapped;
  // Read as the press starts: a touch also focuses the mark, which must not turn its own tap into a dismissal.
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
    <View>
      <Pressable
        accessibilityRole="button" accessibilityLabel={`Trusted gateway ${url}`}
        hitSlop={4}
        onHoverIn={() => setHovered(true)} onHoverOut={() => setHovered(false)}
        onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setTapped(false); }}
        onPressIn={() => { shownAtPress.current = shown; }} onPress={press}
        style={iconButton(colors, false)}
      >
        <Icon name="ShieldCheck" size={20} color={colors.statusSuccess} />
      </Pressable>
      {shown ? (
        // Above the row, where the card cannot clip it, and never in the way of a press.
        <View
          pointerEvents="none"
          style={{
            position: "absolute", bottom: "100%", right: 0, width: 132, zIndex: 10, elevation: 6,
            paddingVertical: 6, paddingHorizontal: 8, borderRadius: 6,
            backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
          }}
        >
          <Text style={[mutedText(colors), { color: colors.foreground, textAlign: "center" }]}>Trusted gateway</Text>
        </View>
      ) : null}
    </View>
  );
}

function Section({ title, colors, children }: { title: string; colors: Colors; children: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={[mutedText(colors), { fontWeight: "600" }]}>{title}</Text>
      {children}
    </View>
  );
}

/**
 * The one thing going on in the panel; starting another ends it. `asked` is the address the field's
 * open confirmation is for.
 */
type Active =
  | { kind: "menu"; url: string }
  /** Confirming the configured address on its own row. */
  | { kind: "trust"; url: string }
  /** The field with the new address being typed, which the caller keeps. */
  | { kind: "add"; asked: string | null }
  /** The field started from an address: a saved one is replaced, a configured one only starts a new address. */
  | { kind: "edit"; from: string; replaces: boolean; text: string; asked: string | null };

/**
 * One provider's gateways while its row is open: the address its own configuration names, then the
 * other saved ones. Trusting any takes a second, separate press under that address. It is mounted per
 * host, provider and CLI, and closing the row drops everything unfinished but the new address typed.
 */
export function GatewaySettings({ hostId, provider, urls, saving, draft, onDraft, onSave, colors }: {
  hostId: string;
  provider: Pick<DiscoveredProvider, "id" | "label"> & { cli: TrustedGatewayCli };
  /** The saved trusted addresses. */
  urls: readonly string[];
  saving: boolean;
  /** The new address being typed; an edit keeps its own text and leaves this one alone. */
  draft: string;
  onDraft(update: (current: string) => string): void;
  onSave(urls: string[], message: string): Promise<boolean>;
  colors: Colors;
}) {
  const { id, cli, label } = provider;
  const discover = useRpc(discoverGatewayRpc);
  // Asked once per opening and forgotten on closing, so an earlier answer is never offered again.
  const discovery = useQuery({
    queryKey: ["usage-auto-resume", "gateway", hostId, id, cli],
    queryFn: async () => (await discover({ id, cli })).url,
    staleTime: Infinity,
    gcTime: 0,
  });
  const configured = discovery.data ?? null;
  const others = urls.filter((url) => url !== configured);
  const full = gatewayLimitReached(urls);

  const [active, setActive] = useState<Active | null>(null);
  const editing = active?.kind === "edit" ? active : null;
  const typing = active?.kind === "add" ? active : editing;
  const replaces = editing?.replaces ? editing.from : null;
  const draftState = gatewayDraft(editing ? editing.text : draft, urls, configured, editing?.from);
  // A replacement does not lengthen the list, so only a new address needs room.
  const typed = typing && (replaces !== null || !full) ? draftState.url : null;
  const configuredOffered = configured !== null && !urls.includes(configured) && !full;

  // What is open ends for good once the address it is about is edited, trusted or gone.
  if (active?.kind === "menu" && active.url !== configured && !urls.includes(active.url)) setActive(null);
  else if (active?.kind === "trust" && !(configuredOffered && active.url === configured)) setActive(null);
  else if (replaces !== null && !urls.includes(replaces)) setActive(null);
  else if (typing && typing.asked !== null && typing.asked !== typed) {
    // An address found to be the configured one while it is being confirmed goes on in its own row.
    setActive(configuredOffered && typing.asked === configured && replaces === null
      ? { kind: "trust", url: configured } : { ...typing, asked: null });
  }

  const cancel = () => {
    if (active?.kind === "add") onDraft(() => "");
    setActive(null);
  };
  const onKey = (event: KeyPress) => {
    if (event.key !== "Escape" || active === null || saving) return;
    event.stopPropagation();
    cancel();
  };
  const trust = async (url: string, old: string | null) => {
    if (saving) return;
    const saved = old === null
      ? await onSave([...urls, url], `Trusted gateway added for ${label}`)
      : await onSave(urls.map((entry) => (entry === old ? url : entry)), `Trusted gateway replaced for ${label}`);
    if (!saved) return;
    setActive(null);
    onDraft((current) => (normalizeGatewayUrl(current) === url ? "" : current));
  };
  const remove = (url: string) => {
    setActive(null);
    void onSave(urls.filter((entry) => entry !== url), `Trusted gateway removed for ${label}`);
  };

  const confirmation = (url: string, old: string | null, showUrl: boolean) => (
    <View accessibilityLiveRegion="polite" style={{ gap: 10, padding: 12, borderRadius: 6, backgroundColor: colors.surface2 }}>
      {showUrl ? <Text selectable style={bodyText(colors)}>{url}</Text> : null}
      {old !== null ? <Text style={mutedText(colors)}>{`Replaces ${old}, which will no longer be trusted.`}</Text> : null}
      <Text style={mutedText(colors)}>
        Automatic resumes through this gateway may incur charges. This plugin can't verify that it uses subscription billing.
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
        <Action text="Cancel" disabled={saving} onPress={cancel} colors={colors} />
        <Action text="Confirm trust" label={`Confirm trust for ${url} for ${label}`} primary disabled={saving} onPress={() => void trust(url, old)} colors={colors} />
      </View>
    </View>
  );

  // The one address field: under the saved address being replaced, else in place of Add gateway.
  const field = () => {
    if (!typing) return null;
    const asked = typing.asked !== null && typing.asked === typed;
    const ask = () => { if (typed !== null && !saving) setActive({ ...typing, asked: typed }); };
    return (
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <TextInput
            // Drawn anew for each address, so the field takes the focus the pressed button gave up.
            key={editing ? `edit:${editing.from}` : "add"}
            autoFocus
            accessibilityLabel={`Trusted gateway base URL for ${label}`}
            value={editing ? editing.text : draft}
            onChangeText={(text) => (editing ? setActive({ ...editing, text }) : onDraft(() => text))}
            // Enter only asks; trusting always takes the confirm button.
            onSubmitEditing={ask}
            onKeyPress={(event) => { if (event.nativeEvent.key === "Escape" && !saving) cancel(); }}
            editable={!saving}
            placeholder="https://gateway.example"
            placeholderTextColor={colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={{
              ...inputText(colors),
              flexGrow: 1, flexShrink: 1, flexBasis: 220, minHeight: 40,
              paddingVertical: 8, paddingHorizontal: 12,
              borderWidth: 1, borderColor: colors.border, borderRadius: 6,
              backgroundColor: colors.surface2,
            }}
          />
          {asked ? null : (
            <>
              <Action text="Cancel" disabled={saving} onPress={cancel} colors={colors} />
              <Action
                text="Trust" label={typed !== null ? `Trust ${typed} for ${label}` : `Trust gateway for ${label}`}
                disabled={saving || typed === null} onPress={ask} colors={colors}
              />
            </>
          )}
        </View>
        {draftState.problem ? <Text accessibilityLiveRegion="polite" style={dangerText(colors)}>{draftState.problem}</Text> : null}
        {asked && typed !== null ? confirmation(typed, replaces, true) : null}
      </View>
    );
  };

  const address = (url: string) => {
    const trusted = urls.includes(url);
    const menuOpen = active?.kind === "menu" && active.url === url;
    const asking = active?.kind === "trust" && active.url === url;
    // While an edit puts this address in place of a saved one, the field alone offers it.
    const offeredByField = replaces !== null && typed === url;
    return (
      <View key={url} style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36 }}>
          <Text selectable style={[bodyText(colors), { flex: 1, minWidth: 0 }]}>{url}</Text>
          {trusted ? <TrustedMark url={url} colors={colors} /> : asking || offeredByField ? null : (
            <Action
              text="Trust" label={`Trust ${url} for ${label}`} disabled={saving || full}
              onPress={() => setActive({ kind: "trust", url })} colors={colors}
            />
          )}
          <Pressable
            accessibilityRole="button" accessibilityLabel={`Gateway actions for ${url} for ${label}`}
            accessibilityState={{ expanded: menuOpen, disabled: saving }} aria-expanded={menuOpen}
            disabled={saving} hitSlop={4}
            onPress={() => setActive(menuOpen ? null : { kind: "menu", url })}
            style={({ pressed }) => iconButton(colors, pressed || menuOpen, saving)}
          >
            <Icon name="Ellipsis" size={18} color={colors.foregroundMuted} />
          </Pressable>
        </View>
        {menuOpen ? (
          // Under its row rather than floating, because the settings card clips what leaves it.
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
            <Action
              text="Edit" label={`Edit ${url} for ${label}`} disabled={saving || (!trusted && full)}
              onPress={() => setActive({ kind: "edit", from: url, replaces: trusted, text: url, asked: null })} colors={colors}
            />
            {trusted ? (
              <Action text="Remove trust" label={`Remove trust for ${url} for ${label}`} disabled={saving} onPress={() => remove(url)} colors={colors} />
            ) : null}
          </View>
        ) : null}
        {asking ? confirmation(url, null, false) : null}
        {replaces === url ? field() : null}
      </View>
    );
  };

  return (
    <KeyView onKeyDown={onKey} style={{ gap: 14 }}>
      {configured !== null ? <Section title="Configured endpoints" colors={colors}>{address(configured)}</Section>
        : discovery.isPending ? <Text style={mutedText(colors)}>Checking provider settings…</Text>
        : discovery.isError ? <Text style={mutedText(colors)}>Couldn't check provider settings. You can still add a gateway.</Text>
        : null}
      {others.length ? <Section title="Other gateways" colors={colors}>{others.map(address)}</Section> : null}
      {typing && replaces === null ? field() : (
        <Pressable
          accessibilityRole="button" accessibilityLabel={`Add gateway for ${label}`} accessibilityState={{ disabled: saving || full }}
          disabled={saving || full} hitSlop={6}
          onPress={() => setActive({ kind: "add", asked: null })}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 6, minHeight: 32, opacity: saving || full ? 0.4 : pressed ? 0.7 : 1 })}
        >
          <Icon name="Plus" size={16} color={colors.foreground} />
          <Text style={bodyText(colors)}>Add gateway</Text>
        </Pressable>
      )}
      {full && replaces === null ? <Text style={mutedText(colors)}>{`Up to ${MAX_TRUSTED_GATEWAYS} gateways can be trusted. Remove one to add another.`}</Text> : null}
    </KeyView>
  );
}
