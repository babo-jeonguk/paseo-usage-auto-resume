import type { SettingsState } from "@getpaseo/plugin/client";
import type { DiscoveredProvider } from "../../shared/rpc";
import {
  providerChoice,
  type ProviderChoice,
  type ProviderSettings,
  type ProviderSettingsSchema,
  type ResumeSettingsSchema,
  type TrustedGatewayCli,
} from "../../shared/settings";
import { saveFailure, type SaveTarget } from "./save-failure";
import { PROVIDER_CHOICE_LABELS, promptToSave } from "./settings-values";

export const OVERLOAD_RETRY_LABEL = "Retry after a provider overload";

/**
 * Every key of the provider settings other than a provider's own ID needs a colon, which Paseo does not allow in an ID.
 * Without it, a provider with that ID shares the key, and a failed save of one can show under the other.
 */
const BACKGROUND_KEY = "card:background";
const RESET_PROVIDERS_KEY = "document:reset";
const gatewaysKey = (providerId: string, cli: TrustedGatewayCli): string =>
  `gateways:${cli}:${providerId}`;

type Providers = SettingsState<typeof ProviderSettingsSchema>;
type Resume = SettingsState<typeof ResumeSettingsSchema>;
type Phase<S> = S extends { status: infer P } ? P : never;
type Repaint = () => void;
type Effects = {
  success(message: string): void;
  error(message: string): void;
  warn(message: string): void;
};
export type SaveNote = null | Readonly<{
  message: string;
  reload: null | Readonly<{ disabled: boolean; press(): Promise<void> }>;
}>;
type NoteOnly = { readonly note: SaveNote };
type SaveControl<A extends unknown[]> = NoteOnly & { save(...args: A): Promise<boolean> };
type Row = Pick<DiscoveredProvider, "id" | "label">;
type Edits<S, Ready> = { retryRead(): Promise<void> } & (
  | ({ status: "ready"; documentReset: NoteOnly } & Ready)
  | { status: "invalid"; documentReset: SaveControl<[]> }
  | { status: Exclude<Phase<S>, "ready" | "invalid">; documentReset: NoteOnly }
);
export type ProviderEdits = Edits<
  Providers,
  {
    provider(p: Row): SaveControl<[choice: ProviderChoice]>;
    background: SaveControl<[on: boolean]>;
    trustedGateways(
      p: Row & { cli: TrustedGatewayCli },
    ): SaveControl<[urls: string[], successMessage: string]>;
  }
>;
export type ResumeEdits = Edits<
  Resume,
  {
    labs: SaveControl<[on: boolean]>;
    prompt: SaveControl<[text: string, clearDraft: () => void]> & {
      resetToDefault(clearDraft: () => void): Promise<void>;
    };
  }
>;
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
      return () => {
        listeners.delete(listener);
      };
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
        failureFor: (key: string) => (shown?.key === key ? failure : null),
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

function controlsOf(
  state: State,
  settings: { saveError: string | null; saving: boolean; reload(): Promise<void> },
  effects: Effects,
) {
  const shown = state.shownWith(settings.saveError);
  return {
    control(key: string) {
      const failure = shown.failureFor(key);
      const note: SaveNote = failure && {
        message: failure.message,
        reload: failure.reload
          ? { disabled: settings.saving, press: () => state.reloadFailure(() => settings.reload()) }
          : null,
      };
      return {
        note,
        run: (target: SaveTarget, write: () => Promise<boolean>) => state.run(key, target, write),
      };
    },
    retryRead: () => settings.reload(),
    afterCommit: () => shown.announce(effects),
  };
}

/**
 * A settings save replaces the whole document, so every other value must travel with the change: a save of the disabled
 * list alone would reset the background switch to its default.
 */
function chooseProvider(
  values: ProviderSettings,
  provider: string,
  choice: ProviderChoice,
): ProviderSettings {
  if (providerChoice(provider, values) === choice) return values;
  const listed = (ids: readonly string[], included: boolean) => {
    const others = ids.filter((id) => id !== provider);
    return [...new Set(included ? [...others, provider] : others)].sort();
  };
  return {
    ...values,
    disabledProviders: listed(values.disabledProviders, choice === "off"),
    manualProviders: listed(values.manualProviders, choice === "manual"),
  };
}

function trustGateways(
  values: ProviderSettings,
  provider: { id: string; cli: TrustedGatewayCli },
  urls: string[],
): ProviderSettings {
  const { [provider.id]: _replaced, ...others } = values.trustedGateways;
  return {
    ...values,
    trustedGateways: urls.length
      ? { ...others, [provider.id]: { cli: provider.cli, urls } }
      : others,
  };
}

function bindProviders(state: State, settings: Providers, effects: Effects): Bound<ProviderEdits> {
  const { control, retryRead, afterCommit } = controlsOf(state, settings, effects);
  const reset = control(RESET_PROVIDERS_KEY);
  if (settings.status === "ready") {
    // `values` and `revision` must come from the same render, here and in `bindResume`: Paseo refuses a save whose
    // revision is outdated, and old values saved with a newer revision could undo a change made on another client.
    const { values, revision } = settings;
    const background = control(BACKGROUND_KEY);
    const edits: ProviderEdits = {
      status: "ready",
      retryRead,
      documentReset: { note: reset.note },
      provider: ({ id, label }) => {
        const { note, run } = control(id);
        return {
          note,
          save: async (choice) => {
            const name = PROVIDER_CHOICE_LABELS[choice];
            const saved = await run({ kind: "choice", label, choice: name }, () =>
              settings.save(chooseProvider(values, id, choice), revision),
            );
            if (saved) effects.success(`${label} set to ${name}`);
            return saved;
          },
        };
      },
      background: {
        note: background.note,
        save: async (on) => {
          const saved = await background.run(
            { kind: "switch", label: "Resume background agents", on },
            () => settings.save({ ...values, resumeBackground: on }, revision),
          );
          if (saved) effects.success(`Background agents turned ${on ? "on" : "off"}`);
          return saved;
        },
      },
      trustedGateways: ({ id, label, cli }) => {
        const { note, run } = control(gatewaysKey(id, cli));
        return {
          note,
          save: async (urls, successMessage) => {
            const saved = await run({ kind: "named", name: `trusted gateways for ${label}` }, () =>
              settings.save(trustGateways(values, { id, cli }, urls), revision),
            );
            if (saved) effects.success(successMessage);
            return saved;
          },
        };
      },
    };
    return { edits, afterCommit };
  }
  if (settings.status === "invalid") {
    const save = () =>
      reset.run({ kind: "named", name: "provider settings" }, () => settings.reset());
    return {
      edits: { status: "invalid", retryRead, documentReset: { note: reset.note, save } },
      afterCommit,
    };
  }
  return {
    edits: { status: settings.status, retryRead, documentReset: { note: reset.note } },
    afterCommit,
  };
}

function bindResume(state: State, settings: Resume, effects: Effects): Bound<ResumeEdits> {
  const { control, retryRead, afterCommit } = controlsOf(state, settings, effects);
  const reset = control("reset");
  if (settings.status === "ready") {
    const { values, revision } = settings;
    const labs = control("labs"),
      prompt = control("prompt");
    const savePrompt = async (
      continuePrompt: string | null,
      clearDraft: () => void,
    ): Promise<boolean> => {
      const saved = await prompt.run({ kind: "named", name: "continue prompt" }, () =>
        settings.save({ ...values, continuePrompt }, revision),
      );
      if (!saved) return false;
      clearDraft();
      effects.success(
        continuePrompt === null ? "Continue prompt reset to default" : "Continue prompt saved",
      );
      return true;
    };
    const edits: ResumeEdits = {
      status: "ready",
      retryRead,
      documentReset: { note: reset.note },
      labs: {
        note: labs.note,
        save: (on) =>
          labs.run({ kind: "switch", label: OVERLOAD_RETRY_LABEL, on }, () =>
            settings.save({ ...values, overloadRetry: on }, revision),
          ),
      },
      prompt: {
        note: prompt.note,
        save: (text, clearDraft) => savePrompt(promptToSave(text), clearDraft),
        resetToDefault: async (clearDraft) => {
          if (values.continuePrompt === null) {
            clearDraft();
            return;
          }
          await savePrompt(null, clearDraft);
        },
      },
    };
    return { edits, afterCommit };
  }
  if (settings.status === "invalid") {
    const save = () =>
      reset.run({ kind: "named", name: "resume settings" }, () => settings.reset());
    return {
      edits: { status: "invalid", retryRead, documentReset: { note: reset.note, save } },
      afterCommit,
    };
  }
  return {
    edits: { status: settings.status, retryRead, documentReset: { note: reset.note } },
    afterCommit,
  };
}

export function createSettingsEdits(kind: "providers"): Doc<Providers, ProviderEdits>;
export function createSettingsEdits(kind: "resume"): Doc<Resume, ResumeEdits>;
export function createSettingsEdits(
  kind: "providers" | "resume",
): Doc<Providers, ProviderEdits> | Doc<Resume, ResumeEdits> {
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
