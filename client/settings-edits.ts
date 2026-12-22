import type { SettingsState } from "@getpaseo/plugin/client";
import type { DiscoveredProvider } from "../shared/rpc";
import { switchProvider, type ProviderSettingsSchema, type ResumeSettingsSchema } from "../shared/settings";
import { promptToSave } from "./format";
import { saveFailure, type SaveFailure, type SaveTarget } from "./save-failure";

export const OVERLOAD_RETRY_LABEL = "Retry after a provider overload";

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
  const failure = (saveError: string | null): SaveFailure | null =>
    failed && saveError !== null ? saveFailure(saveError, failed.target) : null;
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
    failureFor(saveError: string | null, key: string): SaveFailure | null {
      return failed?.key === key ? failure(saveError) : null;
    },
    afterCommit(saveError: string | null, effects: Effects): void {
      // The settings hook can publish saveError a render after the save resolves.
      if (!failed || saveError === null) return;
      const shown = failure(saveError);
      if (!shown || announced === failed.attempt) return;
      announced = failed.attempt;
      effects.warn(`[usage-auto-resume] settings save failed: ${saveError}`);
      effects.error(shown.message);
    },
  };
}
type State = ReturnType<typeof createState>;

function feedbackFor(state: State, settings: { saveError: string | null; reload(): Promise<void> }): Feedback {
  const saveError = settings.saveError;
  return {
    failureFor: (key) => state.failureFor(saveError, key),
    reloadFailure: () => state.reloadFailure(() => settings.reload()),
    retryRead: () => settings.reload(),
  };
}

function bindProviders(state: State, settings: Providers, effects: Effects): Bound<ProviderEdits> {
  const saveError = settings.saveError;
  const feedback: Feedback = feedbackFor(state, settings);
  const afterCommit = () => state.afterCommit(saveError, effects);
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
  const saveError = settings.saveError;
  const feedback: Feedback = feedbackFor(state, settings);
  const afterCommit = () => state.afterCommit(saveError, effects);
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
