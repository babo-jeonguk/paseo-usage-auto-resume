import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { listProvidersRpc, listScheduledRpc } from "../shared/rpc";
import { isProviderOn, providerSettings, ProviderSettingsSchema, trustedUrls, USAGE_SOURCES } from "../shared/settings";
import { gatewayKey, usesGateways } from "./gateway-discovery";
import { AdvancedGateways, TrustedGateways, useGateways, type Gateways } from "./gateway-panels";
import { jobsQueryKey } from "./query-keys";
import { ResumeSettings } from "./resume-settings";
import { SaveFailureNote } from "./save-failure-note";
import type { ProviderEdits } from "./settings-edits";
import { providerHint, sortProviders } from "./settings-values";
import { headingText, mutedText } from "./text-styles";
import { useProviderEdits } from "./use-settings-edits";

type ReadySettings = Extract<SettingsState<typeof ProviderSettingsSchema>, { status: "ready" }>;
type ReadyProviderEdits = Extract<ProviderEdits, { status: "ready" }>;

const CLI_NAMES = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" } as const;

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
