import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { listProvidersRpc, listScheduledRpc } from "../shared/rpc";
import { isProviderOn, providerSettings, ProviderSettingsSchema, TRUSTED_GATEWAY_CLIS, trustedUrls, USAGE_SOURCES } from "../shared/settings";
import { gatewayKey, useGatewayDiscovery, usesGateways, type GatewayDiscovery, type GatewayProvider } from "./gateway-discovery";
import { GatewaySettings } from "./gateway-settings";
import { jobsQueryKey } from "./query-keys";
import { ResumeSettings } from "./resume-settings";
import { SaveFailureNote } from "./save-failure-note";
import { gatewaysKey, type ProviderEdits } from "./settings-edits";
import { providerHint, sortProviders, trustedGatewaysLabel } from "./settings-values";
import { bodyText, headingText, mutedText } from "./text-styles";
import { useProviderEdits } from "./use-settings-edits";

type ReadySettings = Extract<SettingsState<typeof ProviderSettingsSchema>, { status: "ready" }>;
type ReadyProviderEdits = Extract<ProviderEdits, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];

const CLI_NAMES = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" } as const;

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
type Gateways = {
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

function useGateways(hostId: string, providers: readonly GatewayProvider[]): Gateways {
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
function TrustedGateways(props: GatewayPanelProps) {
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
function AdvancedGateways({ providers, gateways, settings, edits, theme }: {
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

function useProviders(hostId: string) {
  const listProviders = useRpc(listProvidersRpc);
  return useQuery({
    queryKey: ["usage-auto-resume", "providers", hostId],
    queryFn: async () => (await listProviders({})).providers,
  });
}

function ProviderSwitches({ settings, edits, providers, gateways, host, theme }: {
  settings: ReadySettings;
  edits: ReadyProviderEdits;
  providers: ReturnType<typeof useProviders>;
  gateways: Gateways;
} & Pick<PluginSurfaceProps, "host" | "theme">) {
  const listScheduled = useRpc(listScheduledRpc);
  // Shares the Auto Resume screen's cache, so counts match the list there.
  const jobs = useQuery({
    queryKey: jobsQueryKey(host.id),
    queryFn: async () => (await listScheduled({})).jobs,
  });
  const pending = new Map<string, number>();
  for (const job of jobs.data ?? []) if (!job.sending) pending.set(job.provider, (pending.get(job.provider) ?? 0) + 1);

  if (!providers.data) {
    return providers.error ? (
      <SettingsSection title="Providers">
        <SettingsCard>
          <SettingsAction
            label="Providers could not be listed"
            hint={String(providers.error)}
            actionLabel="Retry"
            onPress={() => void providers.refetch()}
          />
        </SettingsCard>
      </SettingsSection>
    ) : (
      <Text style={{ color: theme.colors.foreground }}>Loading providers…</Text>
    );
  }
  if (providers.data.length === 0) {
    return <Text style={{ color: theme.colors.foregroundMuted }}>Paseo has no Claude, Codex, Antigravity, or OpenCode provider.</Text>;
  }

  return (
    <>
      <View style={{ gap: 4, marginBottom: 8 }}>
        <Text accessibilityRole="header" style={headingText(theme.colors)}>Automatic resume</Text>
        <Text style={mutedText(theme.colors)}>
          Choose which providers continue after a usage limit. Turning one off cancels its pending reservations.
        </Text>
      </View>
      <SettingsSection title="Background agents">
        <SettingsCard>
          <SettingsSwitch
            label="Resume background agents"
            hint="Agents Paseo hides from lists, and agents in background workspaces"
            value={settings.values.resumeBackground}
            onValueChange={(resumeBackground) => void edits.background(resumeBackground)}
            disabled={settings.saving}
          />
        </SettingsCard>
        <SaveFailureNote failure={edits.failureFor("background")} onReload={edits.reloadFailure} saving={settings.saving} colors={theme.colors} />
      </SettingsSection>
      {USAGE_SOURCES.map((cli) => {
        const rows = sortProviders(providers.data.filter((provider) => provider.cli === cli));
        if (rows.length === 0) return null;
        return (
          <SettingsSection key={cli} title={CLI_NAMES[cli]}>
            <SettingsCard>
              {rows.map((provider) => {
                const on = isProviderOn(provider.id, settings.values);
                const row = (
                  <SettingsSwitch
                    key={provider.id}
                    label={provider.label}
                    hint={providerHint(provider, on ? (pending.get(provider.id) ?? 0) : 0)}
                    value={on}
                    onValueChange={(value) => void edits.provider(provider, value)}
                    disabled={settings.saving}
                  />
                );
                if (!usesGateways(provider)) return row;
                // Shown only for a gateway that is saved or configured; any other starts under Advanced.
                const key = gatewayKey(host.id, provider);
                const named = gateways.discovery.get(key)?.url || trustedUrls(settings.values.trustedGateways, provider.id, provider.cli).length;
                return (
                  <View key={provider.id}>
                    {row}
                    {named ? <TrustedGateways key={key} provider={provider} gateways={gateways} settings={settings} edits={edits} colors={theme.colors} /> : null}
                  </View>
                );
              })}
            </SettingsCard>
            <SaveFailureNote failure={rows.map((provider) => edits.failureFor(provider.id)).find(Boolean) ?? null} onReload={edits.reloadFailure} saving={settings.saving} colors={theme.colors} />
          </SettingsSection>
        );
      })}
    </>
  );
}

export function ProviderSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(providerSettings);
  const edits = useProviderEdits(settings);
  const providers = useProviders(host.id);
  const gatewayProviders = (providers.data ?? []).filter(usesGateways);
  const gateways = useGateways(host.id, gatewayProviders);
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 600, width: "100%", alignSelf: "center" }}
    >
      {settings.status === "ready" ? (
        edits.status === "ready" ? (
          <View style={{ gap: 16 }}>
            <ProviderSwitches settings={settings} edits={edits} providers={providers} gateways={gateways} host={host} theme={theme} />
          </View>
        ) : null
      ) : settings.status === "loading" ? (
        <Text style={{ color: theme.colors.foreground }}>Loading provider settings…</Text>
      ) : (
        <SettingsSection title="Provider settings">
          <SettingsCard>
            <SettingsAction
              label="Provider settings could not be read"
              hint={settings.error}
              actionLabel="Retry"
              onPress={() => void edits.retryRead()}
            />
            {edits.status === "invalid" ? (
              <SettingsAction
                label="Reset provider settings"
                hint="Turns every Claude, Codex, Antigravity, and OpenCode provider back on and removes trusted gateways."
                actionLabel="Reset"
                disabled={settings.saving}
                onPress={() => void edits.resetDocument()}
              />
            ) : null}
          </SettingsCard>
          <SaveFailureNote failure={edits.failureFor("reset")} onReload={edits.reloadFailure} saving={settings.saving} colors={theme.colors} />
        </SettingsSection>
      )}
      <ResumeSettings theme={theme} />
      {settings.status === "ready" && edits.status === "ready" && gatewayProviders.length ? (
        <AdvancedGateways providers={gatewayProviders} gateways={gateways} settings={settings} edits={edits} theme={theme} />
      ) : null}
    </ScrollView>
  );
}
