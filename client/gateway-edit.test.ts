import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayEdit, startGatewayEdit } from "./gateway-edit";

// One provider's open gateways, driven only by the controls it offers, as the panel draws them.

const A = "https://a.example", B = "https://b.example", C = "https://c.example";
const many = (count: number) => Array.from({ length: count }, (_, index) => `https://manual${index}.example`);

type Local = ReturnType<typeof startGatewayEdit>;
type Inputs = Parameters<typeof gatewayEdit>[1];
type Shown = Extract<ReturnType<typeof gatewayEdit>, { kind: "show" }>["panel"];
type Given = { configured?: string | null; urls?: readonly string[]; saving?: boolean };

/** What outlives a panel: the new address being typed. */
const typedText = () => {
  let text = "";
  return { get: () => text, set: (update: (current: string) => string) => { text = update(text); } };
};

/** One mounted panel. A save stays open until the test settles it. */
function open(given: Given = {}, draft = typedText()) {
  let local: Local = startGatewayEdit();
  const props = { configured: null as string | null, urls: [] as readonly string[], saving: false, ...given };
  /** Every save, with the list its render's `onSave` came with and whether a menu was open as it started. */
  const saves: Array<{ urls: string[]; message: string; from: readonly string[]; menuOpen: boolean; settle(saved: boolean): void; fail(error: Error): void }> = [];
  /** Settles what an earlier render invalidated before anything is shown, as React repeats a render. */
  const show = (): Shown => {
    const from = props.urls;
    for (let pass = 0; pass < 5; pass += 1) {
      const inputs: Inputs = {
        ...props, label: "Work", draft: draft.get(), onDraft: draft.set, setLocal: (next) => { local = next; },
        onSave: (urls, message) => new Promise((resolve, reject) => {
          saves.push({ urls, message, from, menuOpen: menuOpen(), settle: resolve, fail: reject });
        }),
      };
      const render = gatewayEdit(local, inputs);
      if (render.kind === "show") return render.panel;
      local = render.next;
    }
    throw new Error("the panel never settled");
  };
  const menuOpen = () => {
    const panel = show();
    return [panel.configured, ...panel.others].some((entry) => !!entry?.menu);
  };
  const row = (url: string) => {
    const panel = show();
    const found = [panel.configured, ...panel.others].find((entry) => entry?.url === url);
    assert.ok(found, `no row for ${url}`);
    return found;
  };
  /** The one open address field, wherever it is drawn. */
  const field = () => {
    const panel = show();
    const fields = [panel.configured?.field, ...panel.others.map((entry) => entry.field), "field" in panel.footer ? panel.footer.field : null].filter((entry) => !!entry);
    assert.ok(fields.length <= 1, "one field at most");
    return fields[0] ?? null;
  };
  const typing = () => { const found = field(); assert.ok(found, "no address field"); return found; };
  const adding = () => { const { footer } = show(); assert.ok("add" in footer, "no Add gateway"); return footer.add; };
  return {
    show, row, field, typing, adding, saves,
    give: (next: Given) => { Object.assign(props, next); show(); },
    type: (text: string) => { typing().change(text); return typing(); },
    edit: (url: string) => { row(url).actions.press(); row(url).menu!.edit.press(); return typing(); },
    /** Every confirmation on screen. */
    confirming: () => {
      const panel = show();
      return [panel.configured, ...panel.others].flatMap((entry) => [entry?.confirmation, entry?.field?.confirmation])
        .concat("field" in panel.footer ? panel.footer.field.confirmation : null).filter((entry) => !!entry);
    },
  };
}

test("a typed address is offered only as a new exact base URL, and says why it is not", () => {
  const panel = open({ configured: B, urls: [A] });
  panel.adding().press();
  const longest = `${C}/`.padEnd(2048, "a");
  const cases: Array<[text: string, url: string | null, problem: string | null]> = [
    ["  ", null, null],
    [" http://LOCALHOST:8317/ ", "http://localhost:8317", null],
    ["https://user:pass@c.example", null, "Enter an http(s) base URL without credentials, query or fragment."],
    [`${A}/`, null, "This gateway is already trusted."],
    [`${B}/`, null, "This gateway is already listed above."],
    [longest, longest, null],
    [`${longest}a`, null, "Enter an address of at most 2048 characters."],
  ];
  for (const [text, url, problem] of cases) {
    const field = panel.type(text);
    assert.deepEqual([field.text, field.askUrl, field.problem, field.ask.disabled], [text, url, problem, url === null], text.slice(0, 40));
  }
  // An edit left as it was offers nothing and is no mistake.
  const edit = panel.edit(A);
  assert.deepEqual([edit.text, edit.askUrl, edit.problem], [A, null, null]);
  assert.equal(panel.saves.length, 0);
});

test("trust belongs to the address on screen at the second press", async () => {
  const panel = open({ urls: [A] });
  panel.adding().press();
  panel.type("not a url").ask.press();
  assert.deepEqual(panel.confirming(), [], "nothing to ask about");
  panel.type("https://B.example/").ask.press();
  assert.deepEqual(panel.confirming().map(({ url, replaces, showUrl }) => ({ url, replaces, showUrl })), [{ url: B, replaces: null, showUrl: true }]);
  panel.type(B);
  assert.equal(panel.confirming().length, 1, "another spelling of the same address");
  panel.type(C);
  assert.equal(panel.confirming().length, 0);
  panel.type(B);
  assert.equal(panel.confirming().length, 0, "typing it back does not confirm it");
  assert.equal(panel.saves.length, 0, "asking saves nothing");
  panel.typing().ask.press();
  const confirmed = panel.confirming()[0]!.confirm.press();
  assert.deepEqual(panel.saves.map(({ urls, message }) => ({ urls, message })), [{ urls: [A, B], message: "Trusted gateway added for Work" }]);
  panel.give({ urls: [A, B] });
  panel.saves[0]!.settle(true);
  await confirmed;
  assert.equal(panel.field(), null);
  panel.adding().press();
  assert.equal(panel.typing().text, "", "the saved address is not offered again");
});

test("the configured address is trusted on its own row", async () => {
  const panel = open({ configured: B, urls: [A] });
  assert.deepEqual(panel.show().others.map(({ url, trusted }) => ({ url, trusted })), [{ url: A, trusted: true }]);
  assert.deepEqual([panel.row(B).trusted, panel.row(B).trust?.disabled, panel.row(A).trust], [false, false, null]);
  panel.row(B).trust!.press();
  assert.deepEqual([panel.row(B).trust, panel.row(B).confirmation?.showUrl], [null, false]);
  const confirmed = panel.row(B).confirmation!.confirm.press();
  assert.deepEqual(panel.saves[0]!.urls, [A, B]);
  panel.saves[0]!.settle(false);
  await confirmed;
  assert.equal(panel.confirming().length, 1, "a failed save leaves it open to try again");
  panel.give({ urls: [A, B] });
  assert.deepEqual([panel.confirming().length, panel.row(B).trusted], [0, true]);
  assert.deepEqual(panel.show().others.map(({ url }) => url), [A]);
});

test("an address found to be the configured one while a new entry is confirmed goes on in its own row", () => {
  const panel = open({ urls: [A] });
  panel.adding().press();
  panel.type(B).ask.press();
  panel.give({ configured: B });
  assert.equal(panel.field(), null);
  assert.equal(panel.row(B).confirmation?.showUrl, false);
  assert.equal(panel.saves.length, 0);
  panel.row(B).confirmation!.cancel.press();
  panel.adding().press();
  assert.equal(panel.typing().text, B, "only canceling the new entry itself clears it");

  // The configured address going away takes its confirmation with it, for good.
  const gone = open({ configured: B });
  gone.row(B).trust!.press();
  gone.give({ configured: C });
  gone.give({ configured: B });
  assert.equal(gone.confirming().length, 0);
});

test("an edit of a saved address replaces it in place, and one of the configured address starts a new entry", async () => {
  const panel = open({ configured: B, urls: [A, C] });
  panel.edit(A);
  assert.ok(panel.row(A).field, "under the address it replaces");
  assert.equal(panel.adding().disabled, false);
  panel.type(B).ask.press();
  assert.equal(panel.row(B).trust, null, "the field alone offers it");
  assert.deepEqual(panel.confirming().map(({ url, replaces }) => ({ url, replaces })), [{ url: B, replaces: A }]);
  const confirmed = panel.confirming()[0]!.confirm.press();
  assert.deepEqual([panel.saves[0]!.urls, panel.saves[0]!.message], [[B, C], "Trusted gateway replaced for Work"]);
  panel.saves[0]!.settle(true);
  await confirmed;
  assert.equal(panel.field(), null);

  panel.edit(A);
  panel.type("https://d.example").ask.press();
  panel.give({ urls: [C] });
  assert.equal(panel.field(), null, "the address being replaced is gone");

  panel.edit(B);
  assert.ok("field" in panel.show().footer);
  panel.type("https://d.example").ask.press();
  panel.give({ configured: null });
  assert.equal(panel.confirming().length, 1, "a new entry does not depend on where it started");
  void panel.confirming()[0]!.confirm.press();
  assert.deepEqual([panel.saves[1]!.urls, panel.saves[1]!.message], [[C, "https://d.example"], "Trusted gateway added for Work"]);
});

test("filling the last place withdraws a new address but not a replacement", () => {
  const panel = open({ urls: many(31) });
  panel.adding().press();
  panel.type(B).ask.press();
  panel.give({ urls: many(32) });
  assert.deepEqual([panel.confirming().length, panel.typing().text, panel.typing().askUrl, panel.typing().problem], [0, B, null, null]);
  assert.equal(panel.show().showLimit, true);
  panel.give({ urls: many(31) });
  assert.deepEqual([panel.confirming().length, panel.typing().askUrl, panel.show().showLimit], [0, B, false], "room again only offers it");

  const full = open({ configured: B, urls: many(32) });
  assert.deepEqual([full.adding().disabled, full.row(B).trust?.disabled, full.show().showLimit], [true, true, true]);
  full.row(B).actions.press();
  assert.deepEqual([full.row(B).menu?.edit.disabled, full.row(B).menu?.remove], [true, null]);
  full.edit(many(1)[0]!);
  assert.equal(full.show().showLimit, false, "a replacement needs no room");
  full.type(B).ask.press();
  void full.confirming()[0]!.confirm.press();
  assert.deepEqual(full.saves[0]!.urls, [B, ...many(32).slice(1)]);
});

test("an address trusted elsewhere meanwhile is no longer asked about", () => {
  const panel = open();
  panel.adding().press();
  panel.type(B).ask.press();
  panel.give({ urls: [B] });
  assert.deepEqual([panel.confirming().length, panel.typing().problem], [0, "This gateway is already trusted."]);
});

test("a save belongs to the list it was pressed with, and clears only what it saved", async () => {
  const draft = typedText();
  const before = [A];
  const panel = open({ urls: before }, draft);
  panel.adding().press();
  panel.type(B).ask.press();
  // Drawn before the list changed and pressed after: the save goes to the settings it was drawn from, which refuse it.
  const drawn = panel.confirming()[0]!.confirm;
  panel.give({ urls: [A, C] });
  const failed = drawn.press();
  assert.deepEqual(panel.saves[0]!.urls, [A, B]);
  assert.equal(panel.saves[0]!.from, before);
  panel.give({ saving: true });
  const { confirm, cancel } = panel.confirming()[0]!;
  assert.deepEqual([confirm.disabled, cancel.disabled, panel.typing().editable, panel.show().cancelOnEscape], [true, true, false, null]);
  await confirm.press();
  assert.equal(panel.saves.length, 1, "one save at a time");
  panel.saves[0]!.settle(false);
  await failed;
  panel.give({ saving: false });
  assert.equal(draft.get(), B);
  const retried = panel.confirming()[0]!.confirm.press();
  assert.deepEqual(panel.saves[1]!.urls, [A, C, B], "trying again uses the list shown now");

  // The panel closed and reopened before the answer: it starts idle, and the text typed since stays.
  const again = open({ urls: [A, C] }, draft);
  assert.equal(again.field(), null);
  again.adding().press();
  assert.equal(again.typing().text, B);
  assert.equal(again.confirming().length, 0);
  again.type("https://d.example");
  panel.saves[1]!.settle(true);
  await retried;
  assert.equal(again.typing().text, "https://d.example");

  const thrown = open();
  thrown.adding().press();
  thrown.type(B).ask.press();
  const cause = new Error("no connection");
  const press = thrown.confirming()[0]!.confirm.press();
  thrown.saves[0]!.fail(cause);
  await assert.rejects(press, (error) => error === cause);
  assert.deepEqual([thrown.confirming().length, thrown.typing().text], [1, B]);
});

test("removing closes the menu at once and never brings it back", async () => {
  const draft = typedText();
  draft.set(() => B);
  const panel = open({ urls: [A, B, C] }, draft);
  panel.row(B).actions.press();
  assert.deepEqual([panel.row(B).menu !== null, panel.row(A).menu], [true, null]);
  panel.row(B).menu!.remove!.press();
  assert.equal(panel.row(B).menu, null);
  assert.deepEqual(panel.saves.map(({ urls, message, menuOpen }) => ({ urls, message, menuOpen })), [{ urls: [A, C], message: "Trusted gateway removed for Work", menuOpen: false }]);
  panel.saves[0]!.settle(false);
  await Promise.resolve();
  assert.deepEqual([panel.row(B).menu, draft.get()], [null, B]);
});

test("a menu closes on a second press or once its address is gone, and starting something else ends it", () => {
  const panel = open({ configured: B, urls: [A, B] });
  panel.row(A).actions.press();
  panel.row(A).actions.press();
  assert.equal(panel.row(A).menu, null);
  panel.row(B).actions.press();
  panel.give({ configured: null });
  assert.ok(panel.row(B).menu, "still a saved address");
  panel.give({ urls: [A] });
  panel.give({ urls: [A, B] });
  assert.equal(panel.row(B).menu, null);
  panel.row(A).actions.press();
  panel.adding().press();
  assert.equal(panel.row(A).menu, null);
});

test("canceling clears only a new address, by button or Escape, and nothing open leaves Escape alone", () => {
  const panel = open({ configured: B, urls: [A] });
  assert.equal(panel.show().cancelOnEscape, null);
  panel.adding().press();
  panel.type(C);
  panel.row(A).actions.press();
  panel.show().cancelOnEscape!();
  panel.adding().press();
  assert.equal(panel.typing().text, C, "closing a menu keeps it");
  panel.edit(A);
  panel.type("https://d.example");
  panel.typing().cancel.press();
  panel.adding().press();
  assert.equal(panel.typing().text, C, "so does canceling an edit");
  const twice = panel.show().cancelOnEscape!;
  twice();
  twice();
  assert.equal(panel.field(), null);
  panel.adding().press();
  assert.equal(panel.typing().text, "");
});
