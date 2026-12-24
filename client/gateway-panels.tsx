import type { PluginSurfaceProps, SettingsState } from "@getpaseo/plugin/client";
import { Icon, SettingsCard } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { TRUSTED_GATEWAY_CLIS, trustedUrls, type ProviderSettingsSchema } from "../shared/settings";
import { gatewayKey, useGatewayDiscovery, usesGateways, type GatewayDiscovery, type GatewayProvider } from "./gateway-discovery";
import { GatewaySettings } from "./gateway-settings";
import { SaveFailureNote } from "./save-failure-note";
import { gatewaysKey, type ProviderEdits } from "./settings-edits";
import { sortProviders, trustedGatewaysLabel } from "./settings-values";
import { bodyText, headingText, mutedText } from "./text-styles";

type ReadySettings = Extract<SettingsState<typeof ProviderSettingsSchema>, { status: "ready" }>;
type ReadyProviderEdits = Extract<ProviderEdits, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];

/** A row that opens what is under it. `name` is what it is called apart from other providers' rows. */
function Disclosure({ title, detail, name, open, onToggle, colors, children }: {
  title: ReactNode;
  detail?: string;
  name: string;
  open: boolean;
  onToggle(): void;
  colors: Theme["colors"];
  children?: ReactNode;
}) {
  return (
    <View style={{ gap: 10 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={name}
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={onToggle}
        hitSlop={6}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 6, minHeight: 28, maxWidth: "100%", opacity: pressed ? 0.7 : 1 })}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        <View style={{ flexShrink: 1 }}>
          {title}
          {detail ? <Text style={mutedText(colors)}>{detail}</Text> : null}
        </View>
      </Pressable>
      {children}
    </View>
  );
}

/**
 * What the rows under the switches and the Advanced list share, so a provider's gateways are the
 * same in both and open in only one of them.
 */
export type Gateways = {
  hostId: string;
  discovery: ReadonlyMap<string, GatewayDiscovery>;
  /** Whether the Advanced list is open; kept with the provider open in it, so a reload of the settings never parts them. */
  advanced: boolean;
  showAdvanced(open: boolean): void;
  /** The provider open under Advanced. */
  managed: string | null;
  manage(key: string | null): void;
  /** New addresses being typed, which survive closing a panel. */
  drafts: Readonly<Record<string, string>>;
  setDraft(key: string, update: (current: string) => string): void;
};

export function useGateways(hostId: string, providers: readonly GatewayProvider[]): Gateways {
  const discovery = useGatewayDiscovery(hostId, providers);
  const [advanced, setAdvanced] = useState(false);
  const [managed, manage] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // A provider that is gone, runs another CLI or was another host's is not chosen again by coming back.
  if (managed !== null && !discovery.has(managed)) manage(null);
  return {
    hostId, discovery, advanced, managed, manage, drafts,
    showAdvanced: (open) => {
      setAdvanced(open);
      if (!open) manage(null);
    },
    setDraft: (key, update) => setDrafts((current) => ({ ...current, [key]: update(current[key] ?? "") })),
  };
}

type GatewayPanelProps = { provider: GatewayProvider; gateways: Gateways; settings: ReadySettings; edits: ReadyProviderEdits; colors: Theme["colors"] };

/** One provider's open gateways, wherever they are shown. */
function GatewayPanel({ provider, gateways, settings, edits, colors }: GatewayPanelProps) {
  const key = gatewayKey(gateways.hostId, provider);
  return (
    <GatewaySettings
      provider={provider}
      discovery={gateways.discovery.get(key) ?? { status: "pending", url: null }}
      urls={trustedUrls(settings.values.trustedGateways, provider.id, provider.cli)}
      saving={settings.saving}
      draft={gateways.drafts[key] ?? ""}
      onDraft={(update) => gateways.setDraft(key, update)}
      onSave={(next, message) => edits.trustedGateways(provider, next, message)}
      colors={colors}
    />
  );
}

function GatewayFailureNote({ provider, settings, edits, colors }: Omit<GatewayPanelProps, "gateways">) {
  return <SaveFailureNote failure={edits.failureFor(gatewaysKey(provider.id, provider.cli))} onReload={edits.reloadFailure} saving={settings.saving} colors={colors} />;
}

/** One provider's trusted gateways, under its switch: collapsed until opened. */
export function TrustedGateways(props: GatewayPanelProps) {
  const { provider, gateways, settings, colors } = props;
  const [open, setOpen] = useState(false);
  const key = gatewayKey(gateways.hostId, provider);
  const managed = gateways.managed === key;
  // Opening it under Advanced closes it here for good.
  if (managed && open) setOpen(false);
  const label = trustedGatewaysLabel(trustedUrls(settings.values.trustedGateways, provider.id, provider.cli).length);
  return (
    <View style={{ gap: 10, paddingHorizontal: 16, paddingBottom: 12 }}>
      <Disclosure
        title={<Text style={mutedText(colors)}>{label}</Text>}
        name={`${label} for ${provider.label}`}
        open={open}
        onToggle={() => {
          if (managed) gateways.manage(null);
          setOpen(!open);
        }}
        colors={colors}
      >
        {open ? <GatewayPanel {...props} /> : null}
      </Disclosure>
      {managed ? null : <GatewayFailureNote {...props} />}
    </View>
  );
}

/** Every provider that can use a gateway, for one whose configuration names none. */
export function AdvancedGateways({ providers, gateways, settings, edits, theme }: {
  providers: readonly GatewayProvider[];
  gateways: Gateways;
  settings: ReadySettings;
  edits: ReadyProviderEdits;
  theme: Theme;
}) {
  const { colors } = theme;
  const open = gateways.advanced;
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={headingText(colors)}>Advanced</Text>
      <SettingsCard>
        <View style={{ paddingVertical: 12, paddingHorizontal: 16 }}>
          <Disclosure
            title={<Text style={bodyText(colors)}>Trusted gateways</Text>}
            name="Trusted gateways"
            open={open}
            onToggle={() => gateways.showAdvanced(!open)}
            colors={colors}
          >
            {open ? (
              <View style={{ gap: 12 }}>
                <Text style={mutedText(colors)}>Choose a provider to add a gateway that its settings don't show.</Text>
                {TRUSTED_GATEWAY_CLIS.flatMap((cli) => sortProviders(providers.filter((provider) => provider.cli === cli)).filter(usesGateways)).map((provider) => {
                  const key = gatewayKey(gateways.hostId, provider);
                  const chosen = gateways.managed === key;
                  const panel = { provider, gateways, settings, edits, colors };
                  return (
                    <Disclosure
                      key={key}
                      title={<Text style={bodyText(colors)}>{provider.label}</Text>}
                      detail={provider.id}
                      name={`Manage gateways for ${provider.label}`}
                      open={chosen}
                      onToggle={() => gateways.manage(chosen ? null : key)}
                      colors={colors}
                    >
                      {chosen ? (
                        <View style={{ gap: 10, paddingLeft: 20 }}>
                          <GatewayPanel {...panel} />
                          <GatewayFailureNote {...panel} />
                        </View>
                      ) : null}
                    </Disclosure>
                  );
                })}
              </View>
            ) : null}
          </Disclosure>
        </View>
      </SettingsCard>
    </View>
  );
}
