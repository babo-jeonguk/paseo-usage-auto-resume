import { useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ComponentProps, type ComponentType } from "react";
import { ActivityIndicator, Pressable, Text, useWindowDimensions, View } from "react-native";
import { DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { listProvidersRpc, listScheduledRpc, type DiscoveredProvider } from "../shared/rpc";
import { isProviderOn, PROMPT_MAX_CHARS, providerSettings, ProviderSettingsSchema, resumeSettings, ResumeSettingsSchema, trustedUrls, USAGE_SOURCES, type TrustedGatewayCli } from "../shared/settings";
import { filled, outlined } from "./button-styles";
import { charactersLeft } from "./characters-left";
import { jobsQueryKey } from "./query-keys";
import type { SaveFailure } from "./save-failure";
import { gatewaysKey, OVERLOAD_RETRY_LABEL, type ProviderEdits, type ResumeEdits } from "./settings-edits";
import { gatewayDraft, promptToSave, providerHint, sortProviders, trustedGatewaysLabel } from "./settings-values";
import { accentText, bodyText, dangerText, headingText, inputText, mutedText } from "./text-styles";
import { Toggle } from "./toggle";
import { useProviderEdits, useResumeEdits } from "./use-settings-edits";

type ReadySettings = Extract<SettingsState<typeof ProviderSettingsSchema>, { status: "ready" }>;
type ReadyResumeSettings = Extract<SettingsState<typeof ResumeSettingsSchema>, { status: "ready" }>;
type ReadyProviderEdits = Extract<ProviderEdits, { status: "ready" }>;
type ReadyResumeEdits = Extract<ResumeEdits, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];

const CLI_NAMES = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", opencode: "OpenCode" } as const;
const OVERLOAD_RETRY_INFO = "If a turn fails because the provider is busy, retry the turn up to 3 times — about 3, 10, then 25 minutes later.";
const OVERLOAD_RETRY_FINE = "Claude, Codex and Antigravity only. Usage limits are checked first.";
/** View accepts pointer events on web; the installed React Native types do not list them yet. */
const HoverView = View as ComponentType<ComponentProps<typeof View> & { onPointerEnter?: () => void; onPointerLeave?: () => void }>;

/** The failed save's message beside its control. Not a live region: the toast already announces it. */
function SaveFailureNote({ failure, onReload, saving, colors }: { failure: SaveFailure | null; onReload(): Promise<void>; saving: boolean; colors: Theme["colors"] }) {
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

/** One provider's trusted gateways, under its switch: collapsed until opened, and the draft survives closing. */
function TrustedGateways({ provider, settings, edits, theme }: {
  provider: DiscoveredProvider & { cli: TrustedGatewayCli };
  settings: ReadySettings;
  edits: ReadyProviderEdits;
  theme: Theme;
}) {
  const { colors } = theme;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const urls = trustedUrls(settings.values.trustedGateways, provider.id, provider.cli);
  const { url: next, problem } = gatewayDraft(draft, urls);
  const canAdd = next !== null && !settings.saving;
  const add = async () => {
    if (next === null || settings.saving) return;
    if (await edits.trustedGateways(provider, [...urls, next], `Trusted gateway added for ${provider.label}`)) setDraft("");
  };
  const remove = (url: string) =>
    void edits.trustedGateways(provider, urls.filter((entry) => entry !== url), `Trusted gateway removed for ${provider.label}`);
  const label = trustedGatewaysLabel(urls.length);
  return (
    <View style={{ gap: 10, paddingHorizontal: 16, paddingBottom: 12 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label} for ${provider.label}`}
        accessibilityState={{ expanded: open }}
        aria-expanded={open}
        onPress={() => setOpen(!open)}
        hitSlop={6}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 6, minHeight: 28, opacity: pressed ? 0.7 : 1 })}
      >
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={colors.foregroundMuted} />
        <Text style={mutedText(colors)}>{label}</Text>
      </Pressable>
      {open ? (
        <>
          <Text style={mutedText(colors)}>
            Only add gateways you've confirmed use subscription billing. This plugin can't verify how a gateway bills.
          </Text>
          {urls.map((url) => (
            <View key={url} style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <Text selectable style={[bodyText(colors), { flexGrow: 1, flexShrink: 1, flexBasis: 180 }]}>{url}</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Remove trusted gateway ${url} for ${provider.label}`}
                accessibilityState={{ disabled: settings.saving }}
                disabled={settings.saving}
                onPress={() => remove(url)}
                style={({ pressed }) => outlined(colors, pressed, settings.saving)}
              >
                <Text style={bodyText(colors)}>Remove</Text>
              </Pressable>
            </View>
          ))}
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <TextInput
              accessibilityLabel={`Trusted gateway base URL for ${provider.label}`}
              value={draft}
              onChangeText={setDraft}
              onSubmitEditing={() => void add()}
              editable={!settings.saving}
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
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`Add trusted gateway for ${provider.label}`}
              accessibilityState={{ disabled: !canAdd }}
              disabled={!canAdd}
              onPress={() => void add()}
              style={({ pressed }) => filled(colors, pressed, !canAdd)}
            >
              <Text style={accentText(colors)}>Add</Text>
            </Pressable>
          </View>
          {problem ? <Text accessibilityLiveRegion="polite" style={dangerText(colors)}>{problem}</Text> : null}
        </>
      ) : null}
      <SaveFailureNote failure={edits.failureFor(gatewaysKey(provider.id))} onReload={edits.reloadFailure} saving={settings.saving} colors={colors} />
    </View>
  );
}

function ProviderSwitches({ settings, edits, host, theme }: { settings: ReadySettings; edits: ReadyProviderEdits } & Pick<PluginSurfaceProps, "host" | "theme">) {
  const listProviders = useRpc(listProvidersRpc);
  const listScheduled = useRpc(listScheduledRpc);
  const providers = useQuery({
    queryKey: ["usage-auto-resume", "providers", host.id],
    queryFn: async () => (await listProviders({})).providers,
  });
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
                // Only these CLIs have gateways; each provider keeps its own list under its switch.
                return cli === "claude" || cli === "codex" ? (
                  <View key={provider.id}>
                    {row}
                    <TrustedGateways provider={{ ...provider, cli }} settings={settings} edits={edits} theme={theme} />
                  </View>
                ) : row;
              })}
            </SettingsCard>
            <SaveFailureNote failure={rows.map((provider) => edits.failureFor(provider.id)).find(Boolean) ?? null} onReload={edits.reloadFailure} saving={settings.saving} colors={theme.colors} />
          </SettingsSection>
        );
      })}
    </>
  );
}

/** The text a continue sends. Typing keeps a draft through failed saves and other clients' changes. */
function PromptEditor({ settings, edits, theme }: { settings: ReadyResumeSettings; edits: ReadyResumeEdits; theme: Theme }) {
  const { colors } = theme;
  const saved = settings.values.continuePrompt;
  // Null shows the saved prompt, so a change saved elsewhere appears until the user types.
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? saved ?? DEFAULT_CONTINUE_PROMPT;
  const next = promptToSave(text);
  const changed = next !== saved;
  const clearDraft = () => setDraft(null);
  const canSave = changed && !settings.saving;
  const canReset = (saved !== null || text !== DEFAULT_CONTINUE_PROMPT) && !settings.saving;
  const left = charactersLeft(text.length, PROMPT_MAX_CHARS);
  const status = [saved === null ? "Default prompt" : "Custom prompt", changed ? "unsaved changes" : null, left].filter(Boolean).join(" · ");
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
        style={{ ...inputText(colors), minHeight: 184, maxHeight: 360, paddingVertical: 12, paddingHorizontal: 16 }}
      />
      <View style={{ gap: 12, paddingVertical: 12, paddingHorizontal: 16 }}>
        <Text accessibilityLiveRegion="polite" style={mutedText(colors)}>{status}</Text>
        <SaveFailureNote failure={edits.failureFor("prompt")} onReload={edits.reloadFailure} saving={settings.saving} colors={colors} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 }}>
          <Pressable
            accessibilityRole="button" accessibilityLabel="Reset to default" accessibilityState={{ disabled: !canReset }}
            disabled={!canReset} onPress={() => void edits.resetPrompt(clearDraft)} style={({ pressed }) => outlined(colors, pressed, !canReset)}
          >
            <Text style={bodyText(colors)}>Reset to default</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button" accessibilityLabel="Save" accessibilityState={{ disabled: !canSave, busy: settings.saving }}
            disabled={!canSave} onPress={() => void edits.prompt(text, clearDraft)}
            style={({ pressed }) => filled(colors, pressed, !canSave)}
          >
            {settings.saving ? <ActivityIndicator size="small" color={colors.accentForeground} /> : null}
            <Text style={accentText(colors)}>Save</Text>
          </Pressable>
        </View>
      </View>
    </SettingsCard>
  );
}

/**
 * The Labs switch with an (i) that explains it on hover. SettingsCard clips its children, so this
 * card draws the same surface without clipping the tooltip above the row.
 */
function OverloadRetrySetting({ value, disabled, onValueChange, theme }: {
  value: boolean;
  disabled: boolean;
  onValueChange(value: boolean): void;
  theme: Theme;
}) {
  const { colors } = theme;
  const { width } = useWindowDimensions();
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipWidth = Math.min(300, Math.max(200, width - 32));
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
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12, paddingVertical: 16, paddingHorizontal: 16 }}>
        <HoverView
          onPointerEnter={show}
          onPointerLeave={hide}
          style={{ flexGrow: 1, flexShrink: 1, flexBasis: 160, flexDirection: "row", alignItems: "flex-start", gap: 6 }}
        >
          <Text style={[bodyText(colors), { flexShrink: 1 }]}>{OVERLOAD_RETRY_LABEL}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`About ${OVERLOAD_RETRY_LABEL}`}
            accessibilityHint="Shows what this setting does."
            accessibilityState={{ expanded: open }}
            hitSlop={8}
            onFocus={show}
            onBlur={dismiss}
            onPress={() => {
              const next = !pinned;
              setPinned(next);
              setOpen(next);
            }}
            style={({ pressed }) => ({
              width: 20, height: 20, borderRadius: 10,
              alignItems: "center", justifyContent: "center",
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
            position: "absolute", bottom: "100%", right: 0, marginBottom: 8,
            width: tooltipWidth, maxWidth: "100%",
            gap: 6, paddingVertical: 10, paddingHorizontal: 12,
            backgroundColor: colors.surface1,
            borderWidth: 1, borderColor: colors.border, borderRadius: 8,
            shadowColor: "#000", shadowOpacity: 0.18, shadowRadius: 12, shadowOffset: { width: 0, height: 4 },
            elevation: 6, zIndex: 10,
          }}
        >
          <Text style={bodyText(colors)}>{OVERLOAD_RETRY_INFO}</Text>
          <Text style={mutedText(colors)}>{OVERLOAD_RETRY_FINE}</Text>
        </HoverView>
      ) : null}
    </View>
  );
}

/** Read apart from the provider switches, so either one can fail without the other. */
function ResumeSettings({ theme }: { theme: Theme }) {
  const settings = useSettings(resumeSettings);
  const edits = useResumeEdits(settings);
  const { colors } = theme;
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 8 }}>
        <View style={{ gap: 4 }}>
          <Text accessibilityRole="header" style={headingText(colors)}>Continue prompt</Text>
          <Text style={mutedText(colors)}>Sent to the agent when its reservation continues.</Text>
        </View>
        {settings.status === "ready" ? (
          edits.status === "ready" ? <PromptEditor settings={settings} edits={edits} theme={theme} /> : null
        ) : settings.status === "loading" ? (
          <Text style={{ color: colors.foreground }}>Loading the continue prompt…</Text>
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
                  onPress={() => void edits.resetDocument()}
                />
              ) : null}
            </SettingsCard>
            <SaveFailureNote failure={edits.failureFor("reset")} onReload={edits.reloadFailure} saving={settings.saving} colors={colors} />
          </View>
        )}
      </View>
      {settings.status === "ready" && edits.status === "ready" ? (
        <View style={{ gap: 8 }}>
          <View style={{ gap: 4 }}>
            <Text accessibilityRole="header" style={headingText(colors)}>Labs</Text>
            <Text style={mutedText(colors)}>Experimental automatic resumes still being tested.</Text>
          </View>
          <OverloadRetrySetting
            value={settings.values.overloadRetry}
            disabled={settings.saving}
            onValueChange={(overloadRetry) => void edits.labs(overloadRetry)}
            theme={theme}
          />
          <SaveFailureNote failure={edits.failureFor("labs")} onReload={edits.reloadFailure} saving={settings.saving} colors={colors} />
        </View>
      ) : null}
    </View>
  );
}

export function ProviderSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(providerSettings);
  const edits = useProviderEdits(settings);
  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding: 24, gap: 16, maxWidth: 600, width: "100%", alignSelf: "center" }}
    >
      {settings.status === "ready" ? (
        edits.status === "ready" ? (
          <View style={{ gap: 16 }}>
            <ProviderSwitches settings={settings} edits={edits} host={host} theme={theme} />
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
    </ScrollView>
  );
}
