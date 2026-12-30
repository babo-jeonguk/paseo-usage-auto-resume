import { Icon, SettingsCard } from "@getpaseo/plugin/client/ui";
import { useState, type ReactElement, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { DiscoveredProvider } from "../../shared/rpc";
import { TRUSTED_GATEWAY_CLIS, trustedUrls, type ProviderSettings } from "../../shared/settings";
import {
  gatewayKey,
  useGatewayDiscovery,
  usesGateways,
  type GatewayDiscovery,
  type GatewayProvider,
} from "./gateway-discovery";
import { GatewaySettings } from "./gateway-settings";
import { SaveFailureNote } from "./save-failure-note";
import type { ProviderEdits } from "./settings-edits";
import { sortProviders, trustedGatewaysLabel } from "./settings-values";
import { bodyText, headingText, mutedText, type Theme } from "../common/text-styles";

type Ready = {
  settings: { values: Pick<ProviderSettings, "trustedGateways">; saving: boolean };
  edits: Pick<Extract<ProviderEdits, { status: "ready" }>, "trustedGateways">;
};
type GatewayControl = ReturnType<Ready["edits"]["trustedGateways"]>;

function Disclosure({
  title,
  detail,
  name,
  open,
  onToggle,
  theme,
  children,
}: {
  title: ReactNode;
  detail?: string;
  name: string;
  open: boolean;
  onToggle(): void;
  theme: Theme;
  children?: ReactNode;
}) {
  return (
    <View style={{ gap: 10 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={name}
        aria-expanded={open}
        onPress={onToggle}
        hitSlop={6}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          alignSelf: "flex-start",
          gap: 6,
          minHeight: 28,
          maxWidth: "100%",
          opacity: pressed ? 0.7 : 1,
        })}
      >
        <Icon
          name={open ? "ChevronDown" : "ChevronRight"}
          size={14}
          color={theme.colors.foregroundMuted}
        />
        <View style={{ flexShrink: 1 }}>
          {title}
          {detail ? <Text style={mutedText(theme)}>{detail}</Text> : null}
        </View>
      </Pressable>
      {children}
    </View>
  );
}

type Gateways = {
  hostId: string;
  discovery: ReadonlyMap<string, GatewayDiscovery>;
  advanced: boolean;
  showAdvanced(open: boolean): void;
  managed: string | null;
  manage(key: string | null): void;
  drafts: Readonly<Record<string, string>>;
  setDraft(key: string, update: (current: string) => string): void;
};

function useGateways(hostId: string, providers: readonly GatewayProvider[]): Gateways {
  const discovery = useGatewayDiscovery(hostId, providers);
  const [advanced, setAdvanced] = useState(false);
  const [managed, manage] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  // `managed` must be cleared when its provider disappears: a provider that comes back would otherwise open its panel
  // by itself.
  if (managed !== null && !discovery.has(managed)) manage(null);
  return {
    hostId,
    discovery,
    advanced,
    managed,
    manage,
    drafts,
    showAdvanced: (open) => {
      setAdvanced(open);
      if (!open) manage(null);
    },
    setDraft: (key, update) =>
      setDrafts((current) => ({ ...current, [key]: update(current[key] ?? "") })),
  };
}

type GatewayPanelProps = {
  provider: GatewayProvider;
  gateways: Gateways;
  settings: Ready["settings"];
  control: GatewayControl;
  theme: Theme;
};

function GatewayPanel({ provider, gateways, settings, control, theme }: GatewayPanelProps) {
  const key = gatewayKey(gateways.hostId, provider);
  return (
    <GatewaySettings
      provider={provider}
      discovery={gateways.discovery.get(key) ?? { status: "pending", url: null }}
      urls={trustedUrls(settings.values.trustedGateways, provider.id, provider.cli)}
      saving={settings.saving}
      draft={gateways.drafts[key] ?? ""}
      onDraft={(update) => gateways.setDraft(key, update)}
      onSave={control.save}
      theme={theme}
    />
  );
}

function TrustedGateways(props: GatewayPanelProps) {
  const { provider, gateways, settings, control, theme } = props;
  const [open, setOpen] = useState(false);
  const key = gatewayKey(gateways.hostId, provider);
  const managed = gateways.managed === key;
  // The panel must be closed here, not only hidden while `managed`: closing it under Advanced would otherwise open it
  // again in this place.
  if (managed && open) setOpen(false);
  const label = trustedGatewaysLabel(
    trustedUrls(settings.values.trustedGateways, provider.id, provider.cli).length,
  );
  return (
    <View style={{ gap: 10, paddingHorizontal: 16, paddingBottom: 12 }}>
      <Disclosure
        title={<Text style={mutedText(theme)}>{label}</Text>}
        name={`${label} for ${provider.label}`}
        open={open}
        onToggle={() => {
          if (managed) gateways.manage(null);
          setOpen(!open);
        }}
        theme={theme}
      >
        {open ? <GatewayPanel {...props} /> : null}
      </Disclosure>
      {managed ? null : <SaveFailureNote note={control.note} theme={theme} />}
    </View>
  );
}

function AdvancedGateways({
  providers,
  gateways,
  settings,
  edits,
  theme,
}: {
  providers: readonly GatewayProvider[];
  gateways: Gateways;
  settings: Ready["settings"];
  edits: Ready["edits"];
  theme: Theme;
}) {
  const open = gateways.advanced;
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={headingText(theme)}>
        Advanced
      </Text>
      <SettingsCard>
        <View style={{ paddingVertical: 12, paddingHorizontal: 16 }}>
          <Disclosure
            title={<Text style={bodyText(theme)}>Trusted gateways</Text>}
            name="Trusted gateways"
            open={open}
            onToggle={() => gateways.showAdvanced(!open)}
            theme={theme}
          >
            {open ? (
              <View style={{ gap: 12 }}>
                <Text style={mutedText(theme)}>
                  Choose a provider to add a gateway that its settings don't show.
                </Text>
                {TRUSTED_GATEWAY_CLIS.flatMap((cli) =>
                  sortProviders(providers.filter((provider) => provider.cli === cli)).filter(
                    usesGateways,
                  ),
                ).map((provider) => {
                  const key = gatewayKey(gateways.hostId, provider);
                  const chosen = gateways.managed === key;
                  const control = edits.trustedGateways(provider);
                  return (
                    <Disclosure
                      key={key}
                      title={<Text style={bodyText(theme)}>{provider.label}</Text>}
                      detail={provider.id}
                      name={`Manage gateways for ${provider.label}`}
                      open={chosen}
                      onToggle={() => gateways.manage(chosen ? null : key)}
                      theme={theme}
                    >
                      {chosen ? (
                        <View style={{ gap: 10, paddingLeft: 20 }}>
                          <GatewayPanel
                            provider={provider}
                            gateways={gateways}
                            settings={settings}
                            control={control}
                            theme={theme}
                          />
                          <SaveFailureNote note={control.note} theme={theme} />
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

export function useGatewayPanels(
  hostId: string,
  providers: readonly DiscoveredProvider[],
  ready: Ready | null,
  theme: Theme,
): {
  under(provider: DiscoveredProvider): ReactElement | null;
  advanced: ReactElement | null;
} {
  const able = providers.filter(usesGateways);
  const gateways = useGateways(hostId, able);
  if (!ready) return { under: () => null, advanced: null };
  return {
    under(provider) {
      if (!usesGateways(provider)) return null;
      const key = gatewayKey(hostId, provider);
      const named =
        gateways.discovery.get(key)?.url ||
        trustedUrls(ready.settings.values.trustedGateways, provider.id, provider.cli).length;
      return named ? (
        <TrustedGateways
          key={key}
          provider={provider}
          gateways={gateways}
          settings={ready.settings}
          control={ready.edits.trustedGateways(provider)}
          theme={theme}
        />
      ) : null;
    },
    advanced: able.length ? (
      <AdvancedGateways providers={able} gateways={gateways} {...ready} theme={theme} />
    ) : null,
  };
}
