import type { SettingsState } from "@getpaseo/plugin/client";
import type { DiscoveredProvider } from "../../shared/rpc";
import { isProviderOn, type ProviderSettings, type ProviderSettingsSchema, type ResumeSettingsSchema, type TrustedGatewayCli } from "../../shared/settings";
import { saveFailure, type SaveFailure, type SaveTarget } from "./save-failure";
import { promptToSave } from "./settings-values";

export const OVERLOAD_RETRY_LABEL = "Retry after a provider overload";

/**
 * Every key of the provider settings other than a provider's own ID needs a colon, which Paseo does not allow in an ID.
 * Without it, a provider with that ID shares the key, and a failed save of one can show under the other.
 */
export const BACKGROUND_KEY = "card:background";
export const RESET_PROVIDERS_KEY = "document:reset";
export const gatewaysKey = (providerId: string, cli: TrustedGatewayCli): string => `gateways:${cli}:${providerId}`;

type Providers = SettingsState<typeof ProviderSettingsSchema>;
type Resume = SettingsState<typeof ResumeSettingsSchema>;
type Phase<S> = S extends { status: infer P } ? P : never;
type Repaint = () => void;
type Effects = {
  success(message: string): void;
  error(message: string): void;
  warn(message: string): void;
};
type Feedback = {
  failureFor(key: string): SaveFailure | null;
  reloadFailure(): Promise<void>;
  retryRead(): Promise<void>;
};
type PReady = {
  status: "ready";
  provider(p: Pick<DiscoveredProvider, "id" | "label">, on: boolean): Promise<boolean>;
  background(on: boolean): Promise<boolean>;
  trustedGateways(p: Pick<DiscoveredProvider, "id" | "label"> & { cli: TrustedGatewayCli }, urls: string[], message: string): Promise<boolean>;
};
type RReady = {
  status: "ready";
  labs(on: boolean): Promise<boolean>;
  prompt(text: string, clearDraft: () => void): Promise<boolean>;
  resetPrompt(clearDraft: () => void): Promise<void>;
};
type NonReady<S> =
  | { status: "invalid"; resetDocument(): Promise<boolean> }
  | { status: Exclude<Phase<S>, "ready" | "invalid"> };
type Bind<S, R> = Feedback & (R | NonReady<S>);
export type ProviderEdits = Bind<Providers, PReady>;
export type ResumeEdits = Bind<Resume, RReady>;
type Bound<T> = {
  edits: T;
  afterCommit(): void;
};
type Doc<S, V> = {
  subscribe(listener: Repaint): () => void;
  snapshot(): number;
  bind(settings: S, effects: Effects): Bound<V>;
};

type Failed = { target: SaveTarget; key: string; attempt: number };

function createState() {
  const listeners = new Set<Repaint>();
  let tick = 0;
  let failed: Failed | null = null;
  let attempts = 0;
  let announced = 0;
  const update = (next: Failed | null) => {
    if (failed === next) return;
    failed = next;
    tick += 1;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: Repaint) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => tick,
    async run(key: string, target: SaveTarget, write: () => Promise<boolean>): Promise<boolean> {
      // `failed` must be cleared before `write`: the settings hook may publish this save's error before `write`
      // resolves, and that error would show under the control of the previous failure.
      update(null);
      const ok = await write();
      update(ok ? null : { target, key, attempt: ++attempts });
      return ok;
    },
    async reloadFailure(reload: () => Promise<void>): Promise<void> {
      await reload();
      update(null);
    },
    /**
     * `failed` and `saveError` must come from the same render: the effects of an older render can run after a newer
     * save has failed, and would then report the older error as the newer save's.
     */
    shownWith(saveError: string | null) {
      const shown = failed;
      const failure = shown && saveError !== null ? saveFailure(saveError, shown.target) : null;
      return {
        failureFor: (key: string): SaveFailure | null => (shown?.key === key ? failure : null),
        announce(effects: Effects): void {
          // The settings hook can publish `saveError` one render after the save resolves. `announced` may only be set
          // once there is a `failure` to tell, or that failure would never be announced.
          if (!shown || !failure || announced === shown.attempt) return;
          announced = shown.attempt;
          effects.warn(`[usage-auto-resume] settings save failed: ${saveError}`);
          effects.error(failure.message);
        },
      };
    },
  };
}
type State = ReturnType<typeof createState>;

function feedbackFor(
  state: State,
  settings: { saveError: string | null; reload(): Promise<void> },
  effects: Effects,
): { feedback: Feedback; afterCommit(): void } {
  const shown = state.shownWith(settings.saveError);
  return {
    feedback: {
      failureFor: shown.failureFor,
      reloadFailure: () => state.reloadFailure(() => settings.reload()),
      retryRead: () => settings.reload(),
    },
    afterCommit: () => shown.announce(effects),
  };
}

/**
 * A settings save replaces the whole document, so every other value must travel with the change: a save of the disabled
 * list alone would reset the background switch to its default.
 */
function switchProvider(values: ProviderSettings, provider: string, on: boolean): ProviderSettings {
  if (isProviderOn(provider, values) === on) return values;
  const others = values.disabledProviders.filter((id) => id !== provider);
  return { ...values, disabledProviders: [...new Set(on ? others : [...others, provider])].sort() };
}

function trustGateways(values: ProviderSettings, provider: { id: string; cli: TrustedGatewayCli }, urls: string[]): ProviderSettings {
  const { [provider.id]: _replaced, ...others } = values.trustedGateways;
  return { ...values, trustedGateways: urls.length ? { ...others, [provider.id]: { cli: provider.cli, urls } } : others };
}

function bindProviders(state: State, settings: Providers, effects: Effects): Bound<ProviderEdits> {
  const { feedback, afterCommit } = feedbackFor(state, settings, effects);
  if (settings.status === "ready") {
    // `values` and `revision` must come from the same render, here and in `bindResume`: Paseo refuses a save whose
    // revision is outdated, and old values saved with a newer revision could undo a change made on another client.
    const { values, revision } = settings;
    const edits: ProviderEdits = {
      ...feedback,
      status: "ready",
      provider: async (provider, on) => {
        const saved = await state.run(provider.id, { kind: "switch", label: provider.label, on }, () =>
          settings.save(switchProvider(values, provider.id, on), revision));
        if (saved) effects.success(`${provider.label} turned ${on ? "on" : "off"}`);
        return saved;
      },
      background: async (on) => {
        const saved = await state.run(BACKGROUND_KEY, { kind: "switch", label: "Resume background agents", on }, () =>
          settings.save({ ...values, resumeBackground: on }, revision));
        if (saved) effects.success(`Background agents turned ${on ? "on" : "off"}`);
        return saved;
      },
      trustedGateways: async (provider, urls, message) => {
        const saved = await state.run(gatewaysKey(provider.id, provider.cli), { kind: "named", name: `trusted gateways for ${provider.label}` }, () =>
          settings.save(trustGateways(values, provider, urls), revision));
        if (saved) effects.success(message);
        return saved;
      },
    };
    return { edits, afterCommit };
  }
  if (settings.status === "invalid") {
    const edits: ProviderEdits = {
      ...feedback,
      status: "invalid",
      resetDocument: () =>
        state.run(RESET_PROVIDERS_KEY, { kind: "named", name: "provider settings" }, () => settings.reset()),
    };
    return { edits, afterCommit };
  }
  const edits: ProviderEdits = { ...feedback, status: settings.status };
  return { edits, afterCommit };
}

function bindResume(state: State, settings: Resume, effects: Effects): Bound<ResumeEdits> {
  const { feedback, afterCommit } = feedbackFor(state, settings, effects);
  if (settings.status === "ready") {
    const { values, revision } = settings;
    const savePrompt = async (continuePrompt: string | null, clearDraft: () => void): Promise<boolean> => {
      const saved = await state.run("prompt", { kind: "named", name: "continue prompt" }, () =>
        settings.save({ ...values, continuePrompt }, revision));
      if (!saved) return false;
      clearDraft();
      effects.success(continuePrompt === null ? "Continue prompt reset to default" : "Continue prompt saved");
      return true;
    };
    const edits: ResumeEdits = {
      ...feedback,
      status: "ready",
      labs: (on) =>
        state.run("labs", { kind: "switch", label: OVERLOAD_RETRY_LABEL, on }, () =>
          settings.save({ ...values, overloadRetry: on }, revision)),
      prompt: (text, clearDraft) => savePrompt(promptToSave(text), clearDraft),
      resetPrompt: async (clearDraft) => {
        if (values.continuePrompt === null) {
          clearDraft();
          return;
        }
        await savePrompt(null, clearDraft);
      },
    };
    return { edits, afterCommit };
  }
  if (settings.status === "invalid") {
    const edits: ResumeEdits = {
      ...feedback,
      status: "invalid",
      resetDocument: () =>
        state.run("reset", { kind: "named", name: "resume settings" }, () => settings.reset()),
    };
    return { edits, afterCommit };
  }
  const edits: ResumeEdits = { ...feedback, status: settings.status };
  return { edits, afterCommit };
}

export function createSettingsEdits(kind: "providers"): Doc<Providers, ProviderEdits>;
export function createSettingsEdits(kind: "resume"): Doc<Resume, ResumeEdits>;
export function createSettingsEdits(kind: "providers" | "resume"): Doc<Providers, ProviderEdits> | Doc<Resume, ResumeEdits> {
  const state = createState();
  if (kind === "providers") {
    return {
      subscribe: state.subscribe,
      snapshot: state.snapshot,
      bind: (settings: Providers, effects: Effects) => bindProviders(state, settings, effects),
    };
  }
  return {
    subscribe: state.subscribe,
    snapshot: state.snapshot,
    bind: (settings: Resume, effects: Effects) => bindResume(state, settings, effects),
  };
}
