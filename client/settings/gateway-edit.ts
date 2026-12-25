import { GATEWAY_URL_MAX_CHARS, MAX_TRUSTED_GATEWAYS, normalizeGatewayUrl } from "../../shared/settings";

/**
 * The one thing going on in the panel; starting another ends it. `asked` is the address the field's
 * open confirmation is for.
 */
type Local = null
  /** The row's menu is open. */
  | { kind: "menu"; url: string }
  /** Confirming the configured address on its own row. */
  | { kind: "trust"; url: string }
  /** The field with the new address being typed, which the caller keeps. */
  | { kind: "add"; asked: string | null }
  /** The field started from an address: a saved one is replaced, a configured one only starts a new address. */
  | { kind: "edit"; from: string; replaces: boolean; text: string; asked: string | null };

type Inputs = {
  label: string;
  configured: string | null;
  urls: readonly string[];
  saving: boolean;
  draft: string;
  setLocal(next: Local): void;
  onDraft(update: (current: string) => string): void;
  onSave(next: string[], message: string): Promise<boolean>;
};

type Press = { disabled: boolean; press(): void };

type Confirmation = {
  url: string;
  replaces: string | null;
  showUrl: boolean;
  cancel: Press;
  confirm: { disabled: boolean; press(): Promise<void> };
};

type Field = {
  key: string;
  text: string;
  editable: boolean;
  change(text: string): void;
  problem: string | null;
  askUrl: string | null;
  ask: Press;
  cancel: Press;
  confirmation: Confirmation | null;
};

type Row = {
  url: string;
  trusted: boolean;
  trust: Press | null;
  actions: Press;
  menu: null | { edit: Press; remove: Press | null };
  confirmation: Confirmation | null;
  field: Field | null;
};

type Panel = {
  configured: Row | null;
  others: readonly Row[];
  footer: { field: Field } | { add: Press };
  showLimit: boolean;
  cancelOnEscape: (() => void) | null;
};

/** What an opened panel starts with: nothing going on. */
export function startGatewayEdit(): Local {
  return null;
}

/**
 * The base URL a typed gateway would be saved as, or why it cannot be added; empty text is neither.
 * `suggested` is the address already offered above the field, and `editing` the one an edit started
 * from, which left as it is offers nothing and is no mistake. Only a saved address being edited can
 * become the suggested one: that replaces it, where a new entry would repeat the row above.
 */
function gatewayDraft(
  text: string, trusted: readonly string[], suggested: string | null = null, editing: string | null = null,
): { url: string | null; problem: string | null } {
  if (!text.trim()) return { url: null, problem: null };
  const url = normalizeGatewayUrl(text);
  if (url === null) return { url: null, problem: "Enter an http(s) base URL without credentials, query or fragment." };
  if (url === editing) return { url: null, problem: null };
  if (url.length > GATEWAY_URL_MAX_CHARS) return { url: null, problem: `Enter an address of at most ${GATEWAY_URL_MAX_CHARS} characters.` };
  if (trusted.includes(url)) return { url: null, problem: "This gateway is already trusted." };
  const replacing = editing !== null && trusted.includes(editing);
  return url === suggested && !replacing ? { url: null, problem: "This gateway is already listed above." } : { url, problem: null };
}

/**
 * One provider's gateways and what can be done with them now, for the panel to draw. A null control
 * is not there; a disabled one is. Each press acts on the addresses, the text and the save of the
 * render it was drawn in, never on newer ones, so trust goes to the address that was on screen.
 *
 * `reconcile` means what was going on no longer fits what is saved, configured or typed: keep `next`
 * and call again before showing anything, so a confirmation that ended is never seen or brought back.
 */
export function gatewayEdit(local: Local, inputs: Inputs): { kind: "reconcile"; next: Local } | { kind: "show"; panel: Panel } {
  const { label, configured, urls, saving, draft, setLocal, onDraft, onSave } = inputs;
  const full = urls.length >= MAX_TRUSTED_GATEWAYS;
  const editing = local?.kind === "edit" ? local : null;
  const typing = local?.kind === "add" || local?.kind === "edit" ? local : null;
  const replaces = editing?.replaces ? editing.from : null;
  const draftState = gatewayDraft(editing ? editing.text : draft, urls, configured, editing?.from);
  // A replacement does not lengthen the list, so only a new address needs room.
  const typed = typing && (replaces !== null || !full) ? draftState.url : null;
  const configuredOffered = configured !== null && !urls.includes(configured) && !full;

  // What is open ends for good once the address it is about is edited, trusted or gone.
  if (local?.kind === "menu" && local.url !== configured && !urls.includes(local.url)) return { kind: "reconcile", next: null };
  if (local?.kind === "trust" && !(configuredOffered && local.url === configured)) return { kind: "reconcile", next: null };
  if (replaces !== null && !urls.includes(replaces)) return { kind: "reconcile", next: null };
  if (typing && typing.asked !== null && typing.asked !== typed) {
    // An address found to be the configured one while it is being confirmed goes on in its own row.
    return {
      kind: "reconcile",
      next: configuredOffered && typing.asked === configured && replaces === null
        ? { kind: "trust", url: configured }
        : { ...typing, asked: null },
    };
  }

  const cancel = () => {
    if (local?.kind === "add") onDraft(() => "");
    setLocal(null);
  };
  const trust = async (url: string, old: string | null) => {
    if (saving) return;
    const saved = old === null
      ? await onSave([...urls, url], `Trusted gateway added for ${label}`)
      : await onSave(urls.map((entry) => (entry === old ? url : entry)), `Trusted gateway replaced for ${label}`);
    if (!saved) return;
    setLocal(null);
    onDraft((current) => (normalizeGatewayUrl(current) === url ? "" : current));
  };
  const remove = (url: string) => {
    setLocal(null);
    void onSave(urls.filter((entry) => entry !== url), `Trusted gateway removed for ${label}`);
  };

  const confirmation = (url: string, replaces: string | null, showUrl: boolean): Confirmation => ({
    url,
    replaces,
    showUrl,
    cancel: { disabled: saving, press: cancel },
    confirm: { disabled: saving, press: () => trust(url, replaces) },
  });

  const field = (): Field | null => {
    const open = typing;
    if (!open) return null;
    const asked = open.asked !== null && open.asked === typed;
    return {
      key: editing ? `edit:${editing.from}` : "add",
      text: editing ? editing.text : draft,
      editable: !saving,
      change: (text) => (editing ? setLocal({ ...editing, text }) : onDraft(() => text)),
      problem: draftState.problem,
      askUrl: typed,
      ask: {
        disabled: saving || typed === null,
        press: () => { if (typed !== null && !saving) setLocal({ ...open, asked: typed }); },
      },
      cancel: { disabled: saving, press: cancel },
      confirmation: asked && typed !== null ? confirmation(typed, replaces, true) : null,
    };
  };
  const openField = field();

  const address = (url: string): Row => {
    const trusted = urls.includes(url);
    const menuOpen = local?.kind === "menu" && local.url === url;
    const asking = local?.kind === "trust" && local.url === url;
    // While an edit puts this address in place of a saved one, the field alone offers it.
    const offeredByField = replaces !== null && typed === url;
    return {
      url,
      trusted,
      trust: trusted || asking || offeredByField ? null : {
        disabled: saving || full,
        press: () => setLocal({ kind: "trust", url }),
      },
      actions: {
        disabled: saving,
        press: () => setLocal(menuOpen ? null : { kind: "menu", url }),
      },
      menu: menuOpen ? {
        edit: {
          disabled: saving || (!trusted && full),
          press: () => setLocal({ kind: "edit", from: url, replaces: trusted, text: url, asked: null }),
        },
        remove: trusted ? {
          disabled: saving,
          press: () => remove(url),
        } : null,
      } : null,
      confirmation: asking ? confirmation(url, null, false) : null,
      field: replaces === url ? openField : null,
    };
  };

  // The one address field: under the saved address being replaced, else in place of Add gateway.
  const footer: Panel["footer"] = typing && replaces === null && openField
    ? { field: openField }
    : {
      add: {
        disabled: saving || full,
        press: () => setLocal({ kind: "add", asked: null }),
      },
    };

  return {
    kind: "show",
    panel: {
      configured: configured !== null ? address(configured) : null,
      others: urls.filter((url) => url !== configured).map((url) => address(url)),
      footer,
      showLimit: full && replaces === null,
      cancelOnEscape: local === null || saving ? null : cancel,
    },
  };
}
