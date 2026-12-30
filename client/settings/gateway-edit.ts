import {
  GATEWAY_URL_MAX_CHARS,
  MAX_TRUSTED_GATEWAYS,
  normalizeGatewayUrl,
} from "../../shared/settings";

type Local =
  | null
  | { kind: "menu"; url: string }
  | { kind: "trust"; url: string }
  | { kind: "add"; asked: string | null }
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

export function startGatewayEdit(): Local {
  return null;
}

function gatewayDraft(
  text: string,
  trusted: readonly string[],
  suggested: string | null = null,
  editing: string | null = null,
): { url: string | null; problem: string | null } {
  if (!text.trim()) return { url: null, problem: null };
  const url = normalizeGatewayUrl(text);
  if (url === null)
    return {
      url: null,
      problem: "Enter an http(s) base URL without credentials, query or fragment.",
    };
  if (url === editing) return { url: null, problem: null };
  if (url.length > GATEWAY_URL_MAX_CHARS)
    return {
      url: null,
      problem: `Enter an address of at most ${GATEWAY_URL_MAX_CHARS} characters.`,
    };
  if (trusted.includes(url)) return { url: null, problem: "This gateway is already trusted." };
  const replacing = editing !== null && trusted.includes(editing);
  return url === suggested && !replacing
    ? { url: null, problem: "This gateway is already listed above." }
    : { url, problem: null };
}

/**
 * Each press must use the `urls`, the text and the `onSave` of the render it was drawn in, so that the user trusts
 * exactly the address on the screen. A `reconcile` result must be applied before anything is shown, or a confirmation
 * that has ended could come back.
 */
export function gatewayEdit(
  local: Local,
  inputs: Inputs,
): { kind: "reconcile"; next: Local } | { kind: "show"; panel: Panel } {
  const { label, configured, urls, saving, draft, setLocal, onDraft, onSave } = inputs;
  const full = urls.length >= MAX_TRUSTED_GATEWAYS;
  const editing = local?.kind === "edit" ? local : null;
  const typing = local?.kind === "add" || local?.kind === "edit" ? local : null;
  const replaces = editing?.replaces ? editing.from : null;
  const draftState = gatewayDraft(editing ? editing.text : draft, urls, configured, editing?.from);
  // The limit applies only to a new address: a replacement does not make the list longer and must stay possible when
  // the list is full.
  const typed = typing && (replaces !== null || !full) ? draftState.url : null;
  const configuredOffered = configured !== null && !urls.includes(configured) && !full;

  if (local?.kind === "menu" && local.url !== configured && !urls.includes(local.url))
    return { kind: "reconcile", next: null };
  if (local?.kind === "trust" && !(configuredOffered && local.url === configured))
    return { kind: "reconcile", next: null };
  if (replaces !== null && !urls.includes(replaces)) return { kind: "reconcile", next: null };
  if (typing && typing.asked !== null && typing.asked !== typed) {
    return {
      kind: "reconcile",
      next:
        configuredOffered && typing.asked === configured && replaces === null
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
    const saved =
      old === null
        ? await onSave([...urls, url], `Trusted gateway added for ${label}`)
        : await onSave(
            urls.map((entry) => (entry === old ? url : entry)),
            `Trusted gateway replaced for ${label}`,
          );
    if (!saved) return;
    setLocal(null);
    onDraft((current) => (normalizeGatewayUrl(current) === url ? "" : current));
  };
  const remove = (url: string) => {
    setLocal(null);
    void onSave(
      urls.filter((entry) => entry !== url),
      `Trusted gateway removed for ${label}`,
    );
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
        press: () => {
          if (typed !== null && !saving) setLocal({ ...open, asked: typed });
        },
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
    const offeredByField = replaces !== null && typed === url;
    return {
      url,
      trusted,
      trust:
        trusted || asking || offeredByField
          ? null
          : {
              disabled: saving || full,
              press: () => setLocal({ kind: "trust", url }),
            },
      actions: {
        disabled: saving,
        press: () => setLocal(menuOpen ? null : { kind: "menu", url }),
      },
      menu: menuOpen
        ? {
            edit: {
              disabled: saving || (!trusted && full),
              press: () =>
                setLocal({ kind: "edit", from: url, replaces: trusted, text: url, asked: null }),
            },
            remove: trusted
              ? {
                  disabled: saving,
                  press: () => remove(url),
                }
              : null,
          }
        : null,
      confirmation: asking ? confirmation(url, null, false) : null,
      field: replaces === url ? openField : null,
    };
  };

  const footer: Panel["footer"] =
    typing && replaces === null && openField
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
