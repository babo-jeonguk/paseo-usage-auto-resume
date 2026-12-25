import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type TrustedGateways } from "../../shared/settings";
import { BACKGROUND_KEY, createSettingsEdits, gatewaysKey, OVERLOAD_RETRY_LABEL, RESET_PROVIDERS_KEY } from "./settings-edits";

const CONFLICT = "Settings changed on another client. Reload before saving again.";
type Write<V> = { op: "save"; values: V; revision: string } | { op: "reset" } | { op: "reload" };

function document<V>(values: V) {
  let state = { status: "ready", values, revision: "r1", saveError: null as string | null, saving: false, error: undefined as string | undefined };
  const writes: Write<V>[] = [];
  const settle: Array<{ resolve(ok: boolean): void; reject(error: Error): void }> = [];
  const pending = () => new Promise<boolean>((resolve, reject) => { settle.push({ resolve, reject }); });
  const actions = {
    save: (next: V, revision: string) => { writes.push({ op: "save", values: next, revision }); return pending(); },
    reset: () => { writes.push({ op: "reset" }); return pending(); },
    reload: async () => { writes.push({ op: "reload" }); await pending(); },
  };
  return {
    writes,
    render: () => ({ ...state, ...actions }),
    publish: (next: Partial<typeof state>) => { state = { ...state, ...next }; },
    answer: async (ok: boolean) => { settle.shift()!.resolve(ok); await new Promise((done) => setImmediate(done)); },
    fail: async (error: Error) => { settle.shift()!.reject(error); await new Promise((done) => setImmediate(done)); },
  };
}

function screen() {
  const said: string[] = [];
  const effects = {
    success: (message: string) => { said.push(`success: ${message}`); },
    error: (message: string) => { said.push(`error: ${message}`); },
    warn: (message: string) => { said.push(`warn: ${message}`); },
  };
  return { said, effects };
}
function providers(t: TestContext, values: Partial<ProviderSettings> = {}) {
  const doc = document<ProviderSettings>({ ...DEFAULT_PROVIDER_SETTINGS, ...values });
  const edits = createSettingsEdits("providers");
  const { said, effects } = screen();
  const bind = () => edits.bind(doc.render() as never, effects);
  const render = () => {
    const bound = bind();
    bound.afterCommit();
    return bound.edits;
  };
  const ready = () => { const shown = render(); assert.ok(shown.status === "ready"); return shown; };
  return { doc, edits, said, bind, render, ready };
}
function resume(t: TestContext, values: Partial<ResumeSettings> = {}) {
  const doc = document<ResumeSettings>({ ...DEFAULT_RESUME_SETTINGS, ...values });
  const edits = createSettingsEdits("resume");
  const { said, effects } = screen();
  const render = () => {
    const bound = edits.bind(doc.render() as never, effects);
    bound.afterCommit();
    return bound.edits;
  };
  const ready = () => { const shown = render(); assert.ok(shown.status === "ready"); return shown; };
  return { doc, edits, said, render, ready };
}
const mine = { id: "mine", label: "My Codex" };

test("a switch saves the whole document it was shown with, at that revision", async (t) => {
  const p = providers(t, { disabledProviders: ["zeta"], resumeBackground: true });
  const held = p.doc.render().values, before = structuredClone(held);
  const shown = p.ready();
  p.doc.publish({ values: { disabledProviders: [], resumeBackground: false, trustedGateways: {} }, revision: "r2" });
  const off = shown.provider(mine, false);
  assert.deepEqual(p.doc.writes, [{ op: "save", values: { disabledProviders: ["mine", "zeta"], resumeBackground: true, trustedGateways: {} }, revision: "r1" }]);
  assert.deepEqual(held, before, "the values the switch was shown with are not edited in place");
  await p.doc.answer(true);
  assert.equal(await off, true);
  void p.ready().background(true);
  assert.deepEqual(p.doc.writes[1], { op: "save", values: { disabledProviders: [], resumeBackground: true, trustedGateways: {} }, revision: "r2" });
  await p.doc.answer(true);
  assert.deepEqual(p.said, ["success: My Codex turned off", "success: Background agents turned on"]);

  const r = resume(t, { continuePrompt: "Go." });
  void r.ready().labs(true);
  await r.doc.answer(true);
  r.doc.publish({ values: { overloadRetry: true, continuePrompt: "Go." }, revision: "r9" });
  void r.ready().prompt("  Next.  ", () => {});
  assert.deepEqual(r.doc.writes, [
    { op: "save", values: { overloadRetry: true, continuePrompt: "Go." }, revision: "r1" },
    { op: "save", values: { overloadRetry: true, continuePrompt: "Next." }, revision: "r9" },
  ]);
  assert.deepEqual(r.said, [], "the Labs switch says nothing when it is saved");
});

test("a failed save is told once, beside its own control, when its error arrives", async (t) => {
  const p = providers(t);
  let repaints = 0;
  t.after(p.edits.subscribe(() => { repaints += 1; }));
  const tick = p.edits.snapshot();
  const saved = p.ready().provider(mine, false);
  await p.doc.answer(false);
  assert.equal(await saved, false);
  assert.ok(repaints > 0 && p.edits.snapshot() !== tick);
  assert.equal(p.render().failureFor("mine"), null, "the hook may publish the error a render later");
  assert.deepEqual(p.said, []);

  p.doc.publish({ saveError: "EACCES /secret/path" });
  for (let i = 0; i < 3; i++) {
    const shown = p.render();
    assert.deepEqual(shown.failureFor("mine"), { message: "Couldn’t turn off My Codex. Try again.", reload: false });
    assert.equal(shown.failureFor(BACKGROUND_KEY), null);
  }
  assert.deepEqual(p.said, ["warn: [usage-auto-resume] settings save failed: EACCES /secret/path", "error: Couldn’t turn off My Codex. Try again."]);

  void p.ready().background(true);
  assert.equal(p.render().failureFor("mine"), null);
  await p.doc.answer(false);
  assert.equal(p.render().failureFor(BACKGROUND_KEY)!.message, "Couldn’t turn on Resume background agents. Try again.");
  assert.equal(p.said.length, 4, "the same text is told again for a new attempt");
  void p.ready().background(true);
  await p.doc.answer(true);
  assert.equal(p.render().failureFor(BACKGROUND_KEY), null);
  assert.equal(p.said.at(-1), "success: Background agents turned on");
});

test("a render keeps its own failure and error when another save fails before its effects run", async (t) => {
  const p = providers(t);
  void p.ready().provider(mine, false);
  await p.doc.answer(false);
  p.doc.publish({ saveError: CONFLICT });
  const late = p.bind();
  void p.ready().background(true);
  p.said.length = 0;
  await p.doc.answer(false);
  assert.equal(late.edits.failureFor(BACKGROUND_KEY), null);
  assert.equal(late.edits.failureFor("mine")!.reload, true);

  p.doc.publish({ saveError: "EACCES" });
  const next = p.bind();
  late.afterCommit();
  assert.ok(!p.said.some((line) => line.includes("Resume background agents")), "the conflict is not told as the newer save's");
  p.said.length = 0;
  next.afterCommit();
  assert.deepEqual(p.said, ["warn: [usage-auto-resume] settings save failed: EACCES", "error: Couldn’t turn on Resume background agents. Try again."]);
});

test("a conflict offers Reload, which clears the note only once it has reloaded and resends nothing", async (t) => {
  const r = resume(t);
  void r.ready().labs(true);
  await r.doc.answer(false);
  r.doc.publish({ saveError: CONFLICT });
  assert.deepEqual(r.render().failureFor("labs"), { message: "Settings changed elsewhere. Reload and try again.", reload: true });
  const failed = assert.rejects(r.render().reloadFailure(), /offline/);
  await r.doc.fail(new Error("offline"));
  await failed;
  assert.ok(r.render().failureFor("labs"));
  const retried = r.render().retryRead();
  await r.doc.answer(true);
  await retried;
  assert.ok(r.render().failureFor("labs"));
  const reloaded = r.render().reloadFailure();
  await r.doc.answer(true);
  await reloaded;
  assert.equal(r.render().failureFor("labs"), null);
  assert.deepEqual(r.doc.writes.map((write) => write.op), ["save", "reload", "reload", "reload"]);
});

test("a save that throws is passed on, not told as a failed save", async (t) => {
  const p = providers(t);
  const saved = p.ready().provider(mine, false);
  const thrown = assert.rejects(saved, /closed/);
  await p.doc.fail(new Error("closed"));
  await thrown;
  p.doc.publish({ saveError: "late" });
  assert.equal(p.render().failureFor("mine"), null);
  assert.deepEqual(p.said, []);
});

test("one document's failure never shows for the other", async (t) => {
  const p = providers(t), r = resume(t);
  void p.ready().provider({ id: "prompt", label: "Prompt" }, false);
  void r.ready().prompt("x", () => {});
  await r.doc.answer(true);
  await p.doc.answer(false);
  p.doc.publish({ saveError: "no" });
  assert.ok(p.render().failureFor("prompt"));
  assert.equal(r.render().failureFor("prompt"), null);
});

test("a typed prompt is let go only once it is saved", async (t) => {
  const r = resume(t);
  let draft: string | null = "Typed";
  const clear = () => { draft = null; r.said.push("cleared"); };
  void r.ready().prompt(draft, clear);
  await r.doc.answer(false);
  r.doc.publish({ saveError: CONFLICT });
  const reloading = r.render().reloadFailure();
  await r.doc.answer(true);
  await reloading;
  r.doc.publish({ values: { overloadRetry: true, continuePrompt: "Elsewhere" }, revision: "r2", saveError: null });
  assert.equal(draft, "Typed");
  r.said.length = 0;
  void r.ready().prompt(draft, clear);
  assert.deepEqual(r.doc.writes.at(-1), { op: "save", values: { overloadRetry: true, continuePrompt: "Typed" }, revision: "r2" });
  await r.doc.answer(true);
  assert.deepEqual(r.said, ["cleared", "success: Continue prompt saved"]);
});

test("a blank prompt and a reset both save the default; a reset with nothing saved only drops the draft", async (t) => {
  const r = resume(t, { continuePrompt: "Go.", overloadRetry: true });
  let cleared = 0;
  const clear = () => { cleared += 1; };
  void r.ready().prompt("   ", clear);
  await r.doc.answer(true);
  void r.ready().resetPrompt(clear);
  await r.doc.answer(true);
  const saved = { op: "save", values: { overloadRetry: true, continuePrompt: null }, revision: "r1" };
  assert.deepEqual(r.doc.writes, [saved, saved]);
  assert.deepEqual(r.said, ["success: Continue prompt reset to default", "success: Continue prompt reset to default"]);
  assert.equal(cleared, 2);

  const none = resume(t);
  void none.ready().labs(true);
  await none.doc.answer(false);
  none.doc.publish({ saveError: "no" });
  none.render();
  await none.ready().resetPrompt(clear);
  assert.equal(cleared, 3);
  assert.equal(none.doc.writes.length, 1);
  assert.ok(none.render().failureFor("labs"), "dropping a draft is not a save");
});

test("only a damaged document can be reset, quietly, and only a readable one edited", async (t) => {
  for (const [make, name, key] of [[providers, "provider settings", RESET_PROVIDERS_KEY], [resume, "resume settings", "reset"]] as const) {
    const d = make(t);
    for (const status of ["loading", "error"]) {
      d.doc.publish({ status });
      const shown = d.render();
      assert.equal(shown.status, status);
      for (const intent of ["resetDocument", "provider", "background", "labs", "prompt", "resetPrompt", "trustedGateways"]) assert.ok(!(intent in shown), intent);
    }
    d.doc.publish({ status: "invalid" });
    const reset = async (ok: boolean) => {
      const shown = d.render();
      assert.ok(shown.status === "invalid");
      const done = shown.resetDocument();
      await d.doc.answer(ok);
      assert.equal(await done, ok);
    };
    await reset(false);
    d.doc.publish({ saveError: "no" });
    assert.equal(d.render().failureFor(key)!.message, `Couldn’t save the ${name}. Try again.`);
    d.said.length = 0;
    await reset(true);
    assert.equal(d.render().failureFor(key), null);
    assert.deepEqual([d.said, d.doc.writes], [[], [{ op: "reset" }, { op: "reset" }]]);
  }
});

test("a provider named like another control of the screen shares no failure with it", async (t) => {
  const named = (id: string) => ({ id, label: `My ${id}` });
  const off = (id: string) => `Couldn’t turn off My ${id}. Try again.`;
  const shownBy = (p: ReturnType<typeof providers>, id: string, control: string) => {
    const shown = p.render();
    return { provider: shown.failureFor(id)?.message, control: shown.failureFor(control)?.message };
  };
  const failing = async (p: ReturnType<typeof providers>, save: Promise<boolean>) => {
    await p.doc.answer(false);
    assert.equal(await save, false);
    p.doc.publish({ saveError: "no" });
  };

  await t.test("the background card fails", async (t) => {
    const p = providers(t);
    await failing(p, p.ready().background(true));
    assert.deepEqual(shownBy(p, "background", BACKGROUND_KEY), { provider: undefined, control: "Couldn’t turn on Resume background agents. Try again." });
  });
  await t.test("the provider beside the background card fails", async (t) => {
    const p = providers(t);
    await failing(p, p.ready().provider(named("background"), false));
    assert.deepEqual(shownBy(p, "background", BACKGROUND_KEY), { provider: off("background"), control: undefined });
  });
  await t.test("a reset fails and another client repairs the settings", async (t) => {
    const p = providers(t);
    p.doc.publish({ status: "invalid" });
    const damaged = p.render();
    assert.ok(damaged.status === "invalid");
    await failing(p, damaged.resetDocument());
    p.doc.publish({ status: "ready" });
    assert.deepEqual(shownBy(p, "reset", RESET_PROVIDERS_KEY), { provider: undefined, control: "Couldn’t save the provider settings. Try again." });
  });
  await t.test("the provider fails and the settings are damaged afterwards", async (t) => {
    const p = providers(t);
    await failing(p, p.ready().provider(named("reset"), false));
    p.doc.publish({ status: "invalid" });
    assert.deepEqual(shownBy(p, "reset", RESET_PROVIDERS_KEY), { provider: off("reset"), control: undefined });
  });
});

test("the Labs failure names the switch as the screen does", async (t) => {
  const r = resume(t);
  void r.ready().labs(true);
  await r.doc.answer(false);
  r.doc.publish({ saveError: "no" });
  assert.equal(r.render().failureFor("labs")!.message, `Couldn’t turn on ${OVERLOAD_RETRY_LABEL}. Try again.`);
});

test("a trusted gateway save changes only that provider, and its failure shows beside it", async (t) => {
  const sub = { cli: "codex" as const, urls: ["http://127.0.0.1:8080"] };
  const p = providers(t, { disabledProviders: ["zeta"], resumeBackground: true, trustedGateways: { "codex-sub": sub } });
  const work = { id: "claude-work", label: "Claude Work", cli: "claude" as const };
  const saving = p.ready().trustedGateways(work, ["https://gateway.example"], "Trusted gateway added for Claude Work");
  assert.deepEqual(p.doc.writes, [{
    op: "save",
    values: { disabledProviders: ["zeta"], resumeBackground: true, trustedGateways: { "codex-sub": sub, "claude-work": { cli: "claude", urls: ["https://gateway.example"] } } },
    revision: "r1",
  }]);
  await p.doc.answer(true);
  assert.equal(await saving, true);
  assert.deepEqual(p.said, ["success: Trusted gateway added for Claude Work"]);

  void p.ready().trustedGateways(work, [], "Trusted gateway removed for Claude Work");
  await p.doc.answer(false);
  p.doc.publish({ saveError: CONFLICT });
  const shown = p.render();
  assert.equal(shown.failureFor(gatewaysKey(work.id, work.cli))?.reload, true);
  assert.equal(p.render().failureFor(gatewaysKey(work.id, "codex")), null, "the same ID on another CLI has no gateway error");
  assert.equal(p.render().failureFor(gatewaysKey(work.id, work.cli))?.reload, true, "reopening the original gateway panel keeps the failure");
  assert.equal(shown.failureFor("claude-work"), null, "the provider's own switch did not fail");
  assert.equal(shown.failureFor(gatewaysKey("codex-sub", "codex")), null);
});

async function saved(p: ReturnType<typeof providers>, edit: (shown: ReturnType<typeof p.ready>) => Promise<boolean>): Promise<ProviderSettings> {
  const shown = p.doc.render(), before = structuredClone(shown.values);
  const saving = edit(p.ready());
  const write = p.doc.writes.at(-1)!;
  assert.ok(write.op === "save");
  assert.equal(write.revision, shown.revision);
  assert.deepEqual(shown.values, before, "the values shown are not edited in place");
  await p.doc.answer(true);
  assert.equal(await saving, true);
  p.doc.publish({ values: write.values, revision: `r${p.doc.writes.length + 1}` });
  return write.values;
}

test("turning a provider off or on keeps every other value, and one already so is saved as it was", async (t) => {
  const trustedGateways: TrustedGateways = { claude: { cli: "claude", urls: ["https://gateway.example"] }, "codex-sub": { cli: "codex", urls: ["http://127.0.0.1:8080"] } };
  const before: ProviderSettings = { disabledProviders: ["codex"], resumeBackground: true, trustedGateways };
  const p = providers(t, before);
  const claude = { id: "claude", label: "Claude" }, codex = { id: "codex", label: "Codex" };
  const off = await saved(p, (shown) => shown.provider(claude, false));
  assert.deepEqual(off, { disabledProviders: ["claude", "codex"], resumeBackground: true, trustedGateways });
  assert.equal(isProviderOn("claude", off), false);
  assert.deepEqual(await saved(p, (shown) => shown.provider(claude, true)), before);
  assert.deepEqual(await saved(p, (shown) => shown.provider(codex, false)), before);
  assert.deepEqual(await saved(p, (shown) => shown.provider(claude, true)), before);
  assert.equal(p.doc.writes.length, 4);
});

test("a provider's gateway list replaces its own entry, on another CLI too, and an empty one forgets the provider", async (t) => {
  const other = { cli: "codex" as const, urls: ["http://127.0.0.1:8080"] };
  const before: ProviderSettings = { disabledProviders: ["codex"], resumeBackground: true, trustedGateways: { other } };
  const p = providers(t, before);
  const onClaude = { ...mine, cli: "claude" as const }, onCodex = { ...mine, cli: "codex" as const };
  const added = { ...before, trustedGateways: { other, mine: { cli: "claude", urls: ["https://gateway.example"] } } };
  assert.deepEqual(await saved(p, (shown) => shown.trustedGateways(onClaude, ["https://gateway.example"], "added")), added);
  assert.deepEqual(await saved(p, (shown) => shown.trustedGateways(onCodex, ["http://localhost:1"], "changed")),
    { ...before, trustedGateways: { other, mine: { cli: "codex", urls: ["http://localhost:1"] } } });
  assert.deepEqual(await saved(p, (shown) => shown.trustedGateways(onCodex, [], "removed")), before);
});
