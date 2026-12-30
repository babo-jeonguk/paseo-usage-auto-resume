import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { listProvidersRpc, listScheduledRpc } from "../../shared/rpc";
import {
  PROVIDER_CHOICES,
  providerChoice,
  providerSettings,
  ProviderSettingsSchema,
  USAGE_SOURCES,
} from "../../shared/settings";
import { useGatewayPanels } from "./gateway-panels";
import { granted, isDenied, NO_ACCESS, readOrDenied } from "../common/access";
import { jobsQueryKey } from "../common/query-keys";
import { ResumeSettings } from "./resume-settings";
import { SaveFailureNote } from "./save-failure-note";
import type { ProviderEdits } from "./settings-edits";
import { PROVIDER_CHOICE_LABELS, providerHint, sortProviders } from "./settings-values";
import { headingText, mutedText, unsizedText } from "../common/text-styles";
import { useProviderEdits } from "./use-settings-edits";

type ReadySettings = Extract<SettingsState<typeof ProviderSettingsSchema>, { status: "ready" }>;
type ReadyProviderEdits = Extract<ProviderEdits, { status: "ready" }>;

const CLI_NAMES = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
} as const;

const CHOICE_OPTIONS = PROVIDER_CHOICES.map((value) => ({
  label: PROVIDER_CHOICE_LABELS[value],
  value,
}));

function useProviders(hostId: string) {
  const listProviders = useRpc(listProvidersRpc);
  return useQuery({
    queryKey: ["usage-auto-resume", "providers", hostId],
    queryFn: () => readOrDenied(async () => (await listProviders({})).providers),
    refetchInterval: 120_000,
  });
}

function ProviderChoices({
  settings,
  edits,
  providers,
  gateways,
  host,
  theme,
}: {
  settings: ReadySettings;
  edits: ReadyProviderEdits;
  providers: ReturnType<typeof useProviders>;
  gateways: ReturnType<typeof useGatewayPanels>;
} & Pick<PluginSurfaceProps, "host" | "theme">) {
  const listScheduled = useRpc(listScheduledRpc);
  const jobs = useQuery({
    queryKey: jobsQueryKey(host.id),
    queryFn: () => readOrDenied(async () => (await listScheduled({})).jobs),
    refetchInterval: 120_000,
  });
  const pending = new Map<string, number>();
  for (const job of granted(jobs.data) ?? []) {
    if (!job.sending) pending.set(job.provider, (pending.get(job.provider) ?? 0) + 1);
  }

  const providerRows = granted(providers.data);
  if (!providerRows) {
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
      <Text style={unsizedText(theme)}>Loading providers…</Text>
    );
  }
  if (providerRows.length === 0) {
    return (
      <Text style={{ ...unsizedText(theme), color: theme.colors.foregroundMuted }}>
        Paseo has no Claude, Codex, Antigravity, or OpenCode provider.
      </Text>
    );
  }

  return (
    <>
      <View style={{ gap: 4, marginBottom: 8 }}>
        <Text accessibilityRole="header" style={headingText(theme)}>
          Automatic resume
        </Text>
        <Text style={mutedText(theme)}>
          Choose what each provider does after a usage limit. Automatic continues on its own, Manual
          waits for you, and Off cancels its pending reservations. Manual does not apply to overload
          retries.
        </Text>
      </View>
      <SettingsSection title="Background agents">
        <SettingsCard>
          <SettingsSwitch
            label="Resume background agents"
            hint="Agents Paseo hides from lists, and agents in background workspaces"
            value={settings.values.resumeBackground}
            onValueChange={(resumeBackground) => void edits.background.save(resumeBackground)}
            disabled={settings.saving}
          />
        </SettingsCard>
        <SaveFailureNote note={edits.background.note} theme={theme} />
      </SettingsSection>
      {USAGE_SOURCES.map((cli) => {
        const rows = sortProviders(providerRows.filter((provider) => provider.cli === cli)).map(
          (provider) => ({ provider, control: edits.provider(provider) }),
        );
        if (rows.length === 0) return null;
        return (
          <SettingsSection key={cli} title={CLI_NAMES[cli]}>
            <SettingsCard>
              {rows.map(({ provider, control }) => {
                const choice = providerChoice(provider.id, settings.values);
                return (
                  <View key={provider.id}>
                    <SettingsSelect
                      label={provider.label}
                      hint={providerHint(
                        provider,
                        choice === "off" ? 0 : (pending.get(provider.id) ?? 0),
                      )}
                      value={choice}
                      options={CHOICE_OPTIONS}
                      onValueChange={(value) => void control.save(value)}
                      disabled={settings.saving}
                    />
                    {gateways.under(provider)}
                  </View>
                );
              })}
            </SettingsCard>
            <SaveFailureNote
              note={rows.map(({ control }) => control.note).find(Boolean) ?? null}
              theme={theme}
            />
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
  const ready =
    settings.status === "ready" && edits.status === "ready" ? { settings, edits } : null;
  const providerRows = granted(providers.data) ?? [];
  const gateways = useGatewayPanels(host.id, providerRows, ready, theme);
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{
        padding: 24,
        gap: 16,
        maxWidth: 600,
        width: "100%",
        alignSelf: "center",
      }}
    >
      {isDenied(providers.data) ? (
        <SettingsSection title="Settings">
          <SettingsCard>
            <SettingsAction
              label={NO_ACCESS}
              actionLabel="Retry"
              onPress={() => void providers.refetch()}
            />
          </SettingsCard>
        </SettingsSection>
      ) : (
        <>
          {settings.status === "ready" ? (
            ready ? (
              <View style={{ gap: 16 }}>
                <ProviderChoices
                  {...ready}
                  providers={providers}
                  gateways={gateways}
                  host={host}
                  theme={theme}
                />
              </View>
            ) : null
          ) : settings.status === "loading" ? (
            <Text style={unsizedText(theme)}>Loading provider settings…</Text>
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
                    hint="Sets every Claude, Codex, Antigravity, and OpenCode provider back to Automatic and removes trusted gateways."
                    actionLabel="Reset"
                    disabled={settings.saving}
                    onPress={() => void edits.documentReset.save()}
                  />
                ) : null}
              </SettingsCard>
              <SaveFailureNote note={edits.documentReset.note} theme={theme} />
            </SettingsSection>
          )}
          <ResumeSettings theme={theme} />
          {gateways.advanced}
        </>
      )}
    </ScrollView>
  );
}
