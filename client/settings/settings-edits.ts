import type { SettingsState } from "@getpaseo/plugin/client";
import type { DiscoveredProvider } from "../../shared/rpc";
import { isProviderOn, type ProviderSettings, type ProviderSettingsSchema, type ResumeSettingsSchema, type TrustedGatewayCli } from "../../shared/settings";
import { saveFailure, type SaveFailure, type SaveTarget } from "./save-failure";
import { promptToSave } from "./settings-values";

export const OVERLOAD_RETRY_LABEL = "Retry after a provider overload";

/**
 * The failure key of a provider's trusted gateways on one CLI, so an ID reused for another CLI does
 * not show it. Paseo provider IDs cannot contain a colon.
 */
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
  /** The friendly failure for the control saved under `key`, or null. */
  failureFor(key: string): SaveFailure | null;
  /** Reloads this document; only a successful reload clears its failure. */
  reloadFailure(): Promise<void>;
  /** Reloads an unreadable document directly, without touching a save's failure. */
  retryRead(): Promise<void>;
};
type PReady = {
  status: "ready";
  provider(p: Pick<DiscoveredProvider, "id" | "label">, on: boolean): Promise<boolean>;
  background(on: boolean): Promise<boolean>;
  /** Saves one provider's whole list; its failure is kept under `gatewaysKey`, apart from its switch's. */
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
  /** Runs after every commit; announces a failed attempt once its saveError is present. */
  afterCommit(): void;
};
type Doc<S, V> = {
  subscribe(listener: Repaint): () => void;
  snapshot(): number;
  /** Pure: bind to the current render's settings; intents use that render's values and revision. */
  bind(settings: S, effects: Effects): Bound<V>;
};

type Failed = { target: SaveTarget; key: string; attempt: number };

/**
 * Feedback for one settings document. A failed save shows one toast, keeps a friendly message
 * beside the control that failed (by key) until the next successful save or reload, and logs the
 * raw error once; the raw error is never shown.
 */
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
    /** Runs one write; a failure is reported once, a success clears any earlier failure. */
    async run(key: string, target: SaveTarget, write: () => Promise<boolean>): Promise<boolean> {
      // The previous failure must not pick up this save's error text under the wrong control.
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
     * One render's failure, read together with that render's error text: a render whose effects run
     * after another save has failed must not tell its error as the newer save's.
     */
    shownWith(saveError: string | null) {
      const shown = failed;
      const failure = shown && saveError !== null ? saveFailure(saveError, shown.target) : null;
      return {
        failureFor: (key: string): SaveFailure | null => (shown?.key === key ? failure : null),
        announce(effects: Effects): void {
          // The settings hook can publish saveError a render after the save resolves.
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
 * The full settings document after turning one provider on or off. A settings save replaces the
 * whole document, so every other value must travel with the change; a save that carried only the
 * disabled list would reset the background switch to its default. The input is not changed.
 */
function switchProvider(values: ProviderSettings, provider: string, on: boolean): ProviderSettings {
  if (isProviderOn(provider, values) === on) return values;
  const others = values.disabledProviders.filter((id) => id !== provider);
  return { ...values, disabledProviders: [...new Set(on ? others : [...others, provider])].sort() };
}

/** The full settings document after changing one provider's trusted gateways, like `switchProvider`. */
function trustGateways(values: ProviderSettings, provider: { id: string; cli: TrustedGatewayCli }, urls: string[]): ProviderSettings {
  const { [provider.id]: _replaced, ...others } = values.trustedGateways;
  return { ...values, trustedGateways: urls.length ? { ...others, [provider.id]: { cli: provider.cli, urls } } : others };
}

function bindProviders(state: State, settings: Providers, effects: Effects): Bound<ProviderEdits> {
  const { feedback, afterCommit } = feedbackFor(state, settings, effects);
  if (settings.status === "ready") {
    const { values, revision } = settings;
    const edits: ProviderEdits = {
      ...feedback,
      status: "ready",
      provider: async (provider, on) => {
        // The switch shows the saved value, so a failed save leaves it as it was and cancels nothing.
        const saved = await state.run(provider.id, { kind: "switch", label: provider.label, on }, () =>
          settings.save(switchProvider(values, provider.id, on), revision));
        if (saved) effects.success(`${provider.label} turned ${on ? "on" : "off"}`);
        return saved;
      },
      background: async (on) => {
        // Its own key, so a provider's failure never shows under this card, and the switch shows the
        // saved value: a failed save leaves it as it was and cancels nothing.
        const saved = await state.run("background", { kind: "switch", label: "Resume background agents", on }, () =>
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
        state.run("reset", { kind: "named", name: "provider settings" }, () => settings.reset()),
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
