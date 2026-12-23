import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { discoverGatewayRpc, type DiscoveredProvider } from "../shared/rpc";
import { MAX_TRUSTED_GATEWAYS, normalizeGatewayUrl, type TrustedGatewayCli } from "../shared/settings";
import { filled, outlined } from "./button-styles";
import { gatewayDraft, gatewayLimitReached } from "./settings-values";
import { accentText, bodyText, dangerText, inputText, mutedText } from "./text-styles";

type Colors = PluginSurfaceProps["theme"]["colors"];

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

/** An address being changed in the field: a saved one is replaced, a suggested one only starts a new address. */
type Edit = { from: string; replaces: boolean; text: string };
/** What a confirmation is for: exactly this address, in place of exactly that saved one when there is one. */
type Offer = { url: string; replaces: string | null };
/** The suggested address can be offered on its own and as a replacement at once, so the address alone never decides. */
const sameOffer = (left: Offer | null, right: Offer | null) =>
  left !== null && right !== null && left.url === right.url && left.replaces === right.replaces;

/**
 * One provider's gateways while its row is open: the address its own configuration names, then the
 * ones added by hand. Trusting any takes a second, separate press under that address. It is mounted
 * per host, provider and CLI, and closing the row drops an unfinished edit or confirmation.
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
  const suggested = discovery.data ?? null;
  const full = gatewayLimitReached(urls);

  const [edit, setEdit] = useState<Edit | null>(null);
  const [confirming, setConfirming] = useState<Offer | null>(null);
  const replaces = edit?.replaces ? edit.from : null;
  const { url: typed, problem } = gatewayDraft(edit ? edit.text : draft, urls, suggested, edit?.from);
  // A replacement does not lengthen the list, so only a new address needs room.
  const offers: Offer[] = [
    ...(suggested !== null && !urls.includes(suggested) && !full ? [{ url: suggested, replaces: null }] : []),
    ...(typed !== null && (replaces !== null || !full) ? [{ url: typed, replaces }] : []),
  ];
  const isOffered = (offer: Offer) => offers.some((entry) => sameOffer(entry, offer));
  // An address edited, replaced or trusted elsewhere loses its confirmation for good, and so does an
  // edit whose saved address is no longer trusted.
  if (confirming !== null && !isOffered(confirming)) setConfirming(null);
  if (replaces !== null && !urls.includes(replaces)) setEdit(null);

  const cancel = () => {
    setConfirming(null);
    setEdit(null);
  };
  const startEdit = (from: string) => {
    setConfirming(null);
    setEdit({ from, replaces: urls.includes(from), text: from });
  };
  const trust = async (offer: Offer) => {
    if (saving || !isOffered(offer)) return;
    const { url, replaces: old } = offer;
    const saved = old === null
      ? await onSave([...urls, url], `Trusted gateway added for ${label}`)
      : await onSave(urls.map((entry) => (entry === old ? url : entry)), `Trusted gateway replaced for ${label}`);
    if (!saved) return;
    setEdit(null);
    onDraft((current) => (normalizeGatewayUrl(current) === url ? "" : current));
  };
  const remove = (url: string) =>
    void onSave(urls.filter((entry) => entry !== url), `Trusted gateway removed for ${label}`);

  const editButton = (url: string, disabled: boolean) => (
    <Action text="Edit" label={`Edit ${url} for ${label}`} disabled={disabled} onPress={() => startEdit(url)} colors={colors} />
  );
  const confirmation = (offer: Offer, showUrl: boolean) => (
    <View accessibilityLiveRegion="polite" style={{ gap: 10, padding: 12, borderRadius: 6, backgroundColor: colors.surface2 }}>
      {showUrl ? <Text selectable style={bodyText(colors)}>{offer.url}</Text> : null}
      {offer.replaces !== null ? <Text style={mutedText(colors)}>{`Replaces ${offer.replaces}, which will no longer be trusted.`}</Text> : null}
      <Text style={mutedText(colors)}>
        Automatic resumes through this gateway may incur charges. This plugin can't verify that it uses subscription billing.
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
        <Action text="Cancel" disabled={saving} onPress={cancel} colors={colors} />
        <Action text="Confirm trust" label={`Confirm trust for ${offer.url} for ${label}`} primary disabled={saving} onPress={() => void trust(offer)} colors={colors} />
      </View>
    </View>
  );
  const address = (url: string, source?: string) => {
    const trusted = urls.includes(url);
    const editing = replaces === url;
    const asking = !trusted && sameOffer(confirming, { url, replaces: null });
    // While an edit is putting this address in place of a saved one, the field alone offers it.
    const offeredBelow = replaces !== null && typed === url;
    return (
      <View key={url} style={{ gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {trusted ? (
                <View accessible accessibilityRole="image" accessibilityLabel={`Trusted gateway ${url}`}>
                  <Icon name="Check" size={16} color={colors.statusSuccess} />
                </View>
              ) : null}
              <Text selectable style={[bodyText(colors), { flexShrink: 1 }]}>{url}</Text>
            </View>
            {source ? <Text style={mutedText(colors)}>{source}</Text> : null}
          </View>
          {editing || asking || offeredBelow ? null : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {editButton(url, saving || (!trusted && full))}
              {trusted ? (
                <Action text="Remove trust" label={`Remove trust for ${url} for ${label}`} disabled={saving} onPress={() => remove(url)} colors={colors} />
              ) : (
                <Action
                  text="Trust" label={`Trust ${url} for ${label}`} disabled={saving || full}
                  onPress={() => { setEdit(null); setConfirming({ url, replaces: null }); }} colors={colors}
                />
              )}
            </View>
          )}
        </View>
        {editing ? field() : null}
        {asking && confirming ? confirmation(confirming, false) : null}
      </View>
    );
  };
  // The one address field: under the saved address being changed, else at the end of the list.
  const field = () => {
    const offer = typed === null ? null : offers.find((entry) => sameOffer(entry, { url: typed, replaces })) ?? null;
    const asking = sameOffer(confirming, offer);
    const ask = () => { if (offer !== null && !saving) setConfirming(offer); };
    return (
      <View style={{ gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <TextInput
            // Drawn anew for each edit, so the field takes the focus the pressed Edit gave up.
            key={edit ? `edit:${edit.from}` : "new"}
            autoFocus={edit !== null}
            accessibilityLabel={`Trusted gateway base URL for ${label}`}
            value={edit ? edit.text : draft}
            onChangeText={(text) => (edit ? setEdit({ ...edit, text }) : onDraft(() => text))}
            // Enter only asks; trusting always takes the confirm button.
            onSubmitEditing={ask}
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
          {asking ? null : (
            <>
              {edit ? <Action text="Cancel" disabled={saving} onPress={cancel} colors={colors} /> : null}
              <Action
                text="Trust" label={typed !== null ? `Trust ${typed} for ${label}` : `Trust gateway for ${label}`}
                disabled={saving || offer === null} onPress={ask} colors={colors}
              />
            </>
          )}
        </View>
        {problem ? <Text accessibilityLiveRegion="polite" style={dangerText(colors)}>{problem}</Text> : null}
        {asking && confirming ? confirmation(confirming, true) : null}
      </View>
    );
  };

  const divided = suggested !== null || discovery.isPending || discovery.isError;
  return (
    <View style={{ gap: 12 }}>
      {suggested !== null ? address(suggested, "From provider settings")
        : discovery.isPending ? <Text style={mutedText(colors)}>Checking provider settings…</Text>
        : discovery.isError ? <Text style={mutedText(colors)}>Couldn't check provider settings. You can still enter an address.</Text>
        : null}
      <View style={{ gap: 10, ...(divided ? { paddingTop: 12, borderTopWidth: 1, borderTopColor: colors.border } : {}) }}>
        {urls.filter((url) => url !== suggested).map((url) => address(url))}
        {replaces === null ? field() : null}
        {full && replaces === null ? <Text style={mutedText(colors)}>{`Up to ${MAX_TRUSTED_GATEWAYS} gateways can be trusted. Remove one to add another.`}</Text> : null}
      </View>
    </View>
  );
}
