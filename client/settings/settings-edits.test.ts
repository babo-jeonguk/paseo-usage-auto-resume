import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  DEFAULT_PROVIDER_SETTINGS,
  DEFAULT_RESUME_SETTINGS,
  isProviderOn,
  providerChoice,
  type ProviderSettings,
  type ResumeSettings,
  type TrustedGateways,
} from "../../shared/settings";
import { createSettingsEdits, OVERLOAD_RETRY_LABEL, type SaveNote } from "./settings-edits";

const CONFLICT = "Settings changed on another client. Reload before saving again.";
type Write<V> = { op: "save"; values: V; revision: string } | { op: "reset" } | { op: "reload" };

function document<V>(values: V) {
  let state = {
    status: "ready",
    values,
    revision: "r1",
    saveError: null as string | null,
    saving: false,
    error: undefined as string | undefined,
  };
  const writes: Write<V>[] = [];
  const settle: Array<(ok: boolean) => void> = [];
  const pending = () =>
    new Promise<boolean>((resolve) => {
      settle.push(resolve);
    });
  // Like Paseo's hook, these never reject, and starting any of them clears the last save's error.
  const saving = async () => {
    state = { ...state, saving: true, saveError: null };
    const ok = await pending();
    state = { ...state, saving: false };
    return ok;
  };
  const actions = {
    save: (next: V, revision: string) => {
      writes.push({ op: "save", values: next, revision });
      return saving();
    },
    reset: () => {
      writes.push({ op: "reset" });
      return saving();
    },
    reload: async () => {
      writes.push({ op: "reload" });
      state = { ...state, saveError: null };
      await pending();
    },
  };
  return {
    writes,
    render: () => ({ ...state, ...actions }),
    publish: (next: Partial<typeof state>) => {
      state = { ...state, ...next };
    },
    answer: async (ok: boolean) => {
      settle.shift()!(ok);
      await new Promise((done) => setImmediate(done));
    },
  };
}

function screen() {
  const said: string[] = [];
  const effects = {
    success: (message: string) => {
      said.push(`success: ${message}`);
    },
    error: (message: string) => {
      said.push(`error: ${message}`);
    },
    warn: (message: string) => {
      said.push(`warn: ${message}`);
    },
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
  const ready = () => {
    const shown = render();
    assert.ok(shown.status === "ready");
    return shown;
  };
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
  const ready = () => {
    const shown = render();
    assert.ok(shown.status === "ready");
    return shown;
  };
  return { doc, edits, said, render, ready };
}
const mine = { id: "mine", label: "My Codex" };
const told = (note: SaveNote) => note?.message ?? null;
const press = (note: SaveNote) => {
  assert.ok(note?.reload);
  return note.reload.press();
};

test("a switch saves the whole document it was shown with, at that revision", async (t) => {
  const p = providers(t, { disabledProviders: ["zeta"], resumeBackground: true });
  const held = p.doc.render().values,
    before = structuredClone(held);
  const shown = p.ready();
  p.doc.publish({
    values: {
      disabledProviders: [],
      manualProviders: [],
      resumeBackground: false,
      trustedGateways: {},
    },
    revision: "r2",
  });
  const off = shown.provider(mine).save("off");
  assert.deepEqual(p.doc.writes, [
    {
      op: "save",
      values: {
        disabledProviders: ["mine", "zeta"],
        manualProviders: [],
        resumeBackground: true,
        trustedGateways: {},
      },
      revision: "r1",
    },
  ]);
  assert.deepEqual(held, before, "the values the switch was shown with are not edited in place");
  await p.doc.answer(true);
  assert.equal(await off, true);
  void p.ready().background.save(true);
  assert.deepEqual(p.doc.writes[1], {
    op: "save",
    values: {
      disabledProviders: [],
      manualProviders: [],
      resumeBackground: true,
      trustedGateways: {},
    },
    revision: "r2",
  });
  await p.doc.answer(true);
  assert.deepEqual(p.said, [
    "success: My Codex set to Off",
    "success: Background agents turned on",
  ]);

  const r = resume(t, { continuePrompt: "Go." });
  void r.ready().labs.save(true);
  await r.doc.answer(true);
  r.doc.publish({ values: { overloadRetry: true, continuePrompt: "Go." }, revision: "r9" });
  void r.ready().prompt.save("  Next.  ", () => {});
  assert.deepEqual(r.doc.writes, [
    { op: "save", values: { overloadRetry: true, continuePrompt: "Go." }, revision: "r1" },
    { op: "save", values: { overloadRetry: true, continuePrompt: "Next." }, revision: "r9" },
  ]);
  assert.deepEqual(r.said, [], "the Labs switch says nothing when it is saved");
});

test("a failed save is told once, beside its own control, when its error arrives", async (t) => {
  const p = providers(t);
  let repaints = 0;
  t.after(
    p.edits.subscribe(() => {
      repaints += 1;
    }),
  );
  const tick = p.edits.snapshot();
  const saved = p.ready().provider(mine).save("off");
  await p.doc.answer(false);
  assert.equal(await saved, false);
  assert.ok(repaints > 0 && p.edits.snapshot() !== tick);
  assert.equal(
    p.ready().provider(mine).note,
    null,
    "the hook may publish the error a render later",
  );
  assert.deepEqual(p.said, []);

  p.doc.publish({ saveError: "EACCES /secret/path" });
  for (let i = 0; i < 3; i++) {
    const shown = p.ready();
    assert.deepEqual(shown.provider({ ...mine }).note, {
      message: "Couldn’t set My Codex to Off. Try again.",
      reload: null,
    });
    assert.deepEqual(
      [shown.provider({ id: "other", label: "My Codex" }).note, shown.background.note],
      [null, null],
    );
  }
  assert.deepEqual(p.said, [
    "warn: [usage-auto-resume] settings save failed: EACCES /secret/path",
    "error: Couldn’t set My Codex to Off. Try again.",
  ]);

  void p.ready().background.save(true);
  p.doc.publish({ saveError: "EBUSY" });
  assert.deepEqual(
    [p.ready().provider(mine).note, p.ready().background.note],
    [null, null],
    "the hook may also publish the new error before the save resolves",
  );
  assert.equal(p.said.length, 2);
  await p.doc.answer(false);
  assert.equal(
    told(p.ready().background.note),
    "Couldn’t turn on Resume background agents. Try again.",
  );
  assert.equal(p.ready().provider(mine).note, null);
  assert.equal(p.said.length, 4, "the same text is told again for a new attempt");
  void p.ready().background.save(true);
  await p.doc.answer(true);
  assert.equal(p.ready().background.note, null);
  assert.equal(p.said.at(-1), "success: Background agents turned on");
});

test("a render keeps its own failure and error when another save fails before its effects run", async (t) => {
  const p = providers(t);
  void p.ready().provider(mine).save("off");
  await p.doc.answer(false);
  p.doc.publish({ saveError: CONFLICT });
  const late = p.bind();
  void p.ready().background.save(true);
  p.said.length = 0;
  await p.doc.answer(false);
  assert.ok(late.edits.status === "ready");
  assert.equal(late.edits.background.note, null);
  assert.ok(
    late.edits.provider(mine).note?.reload,
    "a control asked for only now shows what its render saw",
  );

  p.doc.publish({ saveError: "EACCES" });
  const next = p.bind();
  late.afterCommit();
  assert.ok(
    !p.said.some((line) => line.includes("Resume background agents")),
    "the conflict is not told as the newer save's",
  );
  p.said.length = 0;
  next.afterCommit();
  assert.deepEqual(p.said, [
    "warn: [usage-auto-resume] settings save failed: EACCES",
    "error: Couldn’t turn on Resume background agents. Try again.",
  ]);
});

test("a conflict offers Reload, which clears the note and resends nothing", async (t) => {
  const r = resume(t);
  void r.ready().labs.save(true);
  await r.doc.answer(false);
  r.doc.publish({ saveError: CONFLICT });
  const shown = r.ready().labs.note;
  assert.equal(told(shown), "Settings changed elsewhere. Reload and try again.");
  assert.equal(shown!.reload!.disabled, false);
  const reloaded = press(r.ready().labs.note);
  await r.doc.answer(true);
  await reloaded;
  r.doc.publish({ saveError: CONFLICT });
  assert.equal(r.ready().labs.note, null, "a later error is not told beside the reloaded control");
  assert.deepEqual(
    r.doc.writes.map((write) => write.op),
    ["save", "reload"],
  );
});

test("one document's failure never shows for the other", async (t) => {
  const p = providers(t),
    r = resume(t);
  void p.ready().provider({ id: "prompt", label: "Prompt" }).save("off");
  void r.ready().prompt.save("x", () => {});
  await r.doc.answer(true);
  await p.doc.answer(false);
  p.doc.publish({ saveError: CONFLICT });
  const { note } = p.ready().provider({ id: "prompt", label: "Prompt" });
  assert.equal(r.ready().prompt.note, null);
  const reloaded = press(note);
  await p.doc.answer(true);
  await reloaded;
  assert.equal(p.ready().provider({ id: "prompt", label: "Prompt" }).note, null);
  assert.deepEqual(
    [p.doc.writes.at(-1)!.op, r.doc.writes.length],
    ["reload", 1],
    "Reload reads the document that failed",
  );
});

test("a typed prompt is let go only once it is saved", async (t) => {
  const r = resume(t);
  let draft: string | null = "Typed";
  const clear = () => {
    draft = null;
    r.said.push("cleared");
  };
  void r.ready().prompt.save(draft, clear);
  await r.doc.answer(false);
  r.doc.publish({ saveError: CONFLICT });
  const reloading = press(r.ready().prompt.note);
  await r.doc.answer(true);
  await reloading;
  r.doc.publish({
    values: { overloadRetry: true, continuePrompt: "Elsewhere" },
    revision: "r2",
    saveError: null,
  });
  assert.equal(draft, "Typed");
  r.said.length = 0;
  void r.ready().prompt.save(draft, clear);
  assert.deepEqual(r.doc.writes.at(-1), {
    op: "save",
    values: { overloadRetry: true, continuePrompt: "Typed" },
    revision: "r2",
  });
  await r.doc.answer(true);
  assert.deepEqual(r.said, ["cleared", "success: Continue prompt saved"]);
});

test("a blank prompt and a reset both save the default; a reset with nothing saved only drops the draft", async (t) => {
  const r = resume(t, { continuePrompt: "Go.", overloadRetry: true });
  let cleared = 0;
  const clear = () => {
    cleared += 1;
  };
  void r.ready().prompt.save("   ", clear);
  await r.doc.answer(true);
  void r.ready().prompt.resetToDefault(clear);
  await r.doc.answer(true);
  const saved = {
    op: "save",
    values: { overloadRetry: true, continuePrompt: null },
    revision: "r1",
  };
  assert.deepEqual(r.doc.writes, [saved, saved]);
  assert.deepEqual(r.said, [
    "success: Continue prompt reset to default",
    "success: Continue prompt reset to default",
  ]);
  assert.equal(cleared, 2);

  const none = resume(t);
  void none.ready().labs.save(true);
  await none.doc.answer(false);
  none.doc.publish({ saveError: "no" });
  none.render();
  await none.ready().prompt.resetToDefault(clear);
  assert.equal(cleared, 3);
  assert.equal(none.doc.writes.length, 1);
  assert.ok(none.ready().labs.note, "dropping a draft is not a save");
});

test("only a damaged document can be reset, quietly, and only a readable one edited", async (t) => {
  for (const [make, name] of [
    [providers, "provider settings"],
    [resume, "resume settings"],
  ] as const) {
    const d = make(t);
    for (const status of ["loading", "error"]) {
      d.doc.publish({ status });
      const shown = d.render();
      assert.equal(shown.status, status);
      assert.deepEqual(Object.keys(shown.documentReset), ["note"]);
      for (const control of ["provider", "background", "labs", "prompt", "trustedGateways"])
        assert.ok(!(control in shown), control);
    }
    d.doc.publish({ status: "invalid" });
    const reset = async (ok: boolean) => {
      const shown = d.render();
      assert.ok(shown.status === "invalid");
      const done = shown.documentReset.save();
      await d.doc.answer(ok);
      assert.equal(await done, ok);
    };
    await reset(false);
    d.doc.publish({ saveError: "no" });
    assert.deepEqual(d.render().documentReset.note, {
      message: `Couldn’t save the ${name}. Try again.`,
      reload: null,
    });
    d.said.length = 0;
    await reset(true);
    assert.equal(d.render().documentReset.note, null);
    assert.deepEqual([d.said, d.doc.writes], [[], [{ op: "reset" }, { op: "reset" }]]);
  }
});

test("a failed reset stays readable once the settings cannot be read at all", async (t) => {
  for (const make of [providers, resume]) {
    const d = make(t);
    d.doc.publish({ status: "invalid" });
    const damaged = d.render();
    assert.ok(damaged.status === "invalid");
    void damaged.documentReset.save();
    await d.doc.answer(false);
    d.doc.publish({ status: "error", saveError: CONFLICT });
    assert.equal(
      told(d.render().documentReset.note),
      "Settings changed elsewhere. Reload and try again.",
    );
    void d.render().retryRead();
    assert.deepEqual(
      d.doc.writes.map((write) => write.op),
      ["reset", "reload"],
    );
  }
});

test("a provider named like another control of the screen shares no failure with it", async (t) => {
  const named = (id: string) => ({ id, label: `My ${id}` });
  const off = (id: string) => `Couldn’t set My ${id} to Off. Try again.`;
  const failing = async (p: ReturnType<typeof providers>, save: Promise<boolean>) => {
    await p.doc.answer(false);
    assert.equal(await save, false);
    p.doc.publish({ saveError: "no" });
  };

  await t.test("the background card fails", async (t) => {
    const p = providers(t);
    await failing(p, p.ready().background.save(true));
    const shown = p.ready();
    assert.deepEqual(
      [told(shown.provider(named("background")).note), told(shown.background.note)],
      [null, "Couldn’t turn on Resume background agents. Try again."],
    );
  });
  await t.test("the provider beside the background card fails", async (t) => {
    const p = providers(t);
    await failing(p, p.ready().provider(named("background")).save("off"));
    const shown = p.ready();
    assert.deepEqual(
      [told(shown.provider(named("background")).note), told(shown.background.note)],
      [off("background"), null],
    );
  });
  await t.test("a reset fails and another client repairs the settings", async (t) => {
    const p = providers(t);
    p.doc.publish({ status: "invalid" });
    const damaged = p.render();
    assert.ok(damaged.status === "invalid");
    await failing(p, damaged.documentReset.save());
    p.doc.publish({ status: "ready" });
    const shown = p.ready();
    assert.deepEqual(
      [told(shown.provider(named("reset")).note), told(shown.documentReset.note)],
      [null, "Couldn’t save the provider settings. Try again."],
    );
  });
  await t.test("the provider fails and the settings are damaged afterwards", async (t) => {
    const p = providers(t);
    await failing(p, p.ready().provider(named("reset")).save("off"));
    p.doc.publish({ status: "invalid" });
    assert.equal(p.render().documentReset.note, null);
    p.doc.publish({ status: "ready" });
    assert.equal(told(p.ready().provider(named("reset")).note), off("reset"));
  });
});

test("the Labs failure names the switch as the screen does", async (t) => {
  const r = resume(t);
  void r.ready().labs.save(true);
  await r.doc.answer(false);
  r.doc.publish({ saveError: "no" });
  assert.equal(told(r.ready().labs.note), `Couldn’t turn on ${OVERLOAD_RETRY_LABEL}. Try again.`);
});

test("a trusted gateway save changes only that provider, and its failure shows beside it", async (t) => {
  const sub = { cli: "codex" as const, urls: ["http://127.0.0.1:8080"] };
  const p = providers(t, {
    disabledProviders: ["zeta"],
    resumeBackground: true,
    trustedGateways: { "codex-sub": sub },
  });
  const work = { id: "claude-work", label: "Claude Work", cli: "claude" as const };
  const saving = p
    .ready()
    .trustedGateways(work)
    .save(["https://gateway.example"], "Trusted gateway added for Claude Work");
  assert.deepEqual(p.doc.writes, [
    {
      op: "save",
      values: {
        disabledProviders: ["zeta"],
        manualProviders: [],
        resumeBackground: true,
        trustedGateways: {
          "codex-sub": sub,
          "claude-work": { cli: "claude", urls: ["https://gateway.example"] },
        },
      },
      revision: "r1",
    },
  ]);
  await p.doc.answer(true);
  assert.equal(await saving, true);
  assert.deepEqual(p.said, ["success: Trusted gateway added for Claude Work"]);

  void p.ready().trustedGateways(work).save([], "Trusted gateway removed for Claude Work");
  await p.doc.answer(false);
  p.doc.publish({ saveError: CONFLICT });
  const shown = p.ready();
  assert.ok(shown.trustedGateways(work).note?.reload);
  assert.equal(
    shown.trustedGateways({ ...work, cli: "codex" }).note,
    null,
    "the same ID on another CLI has no gateway error",
  );
  assert.equal(
    shown.trustedGateways({ ...work, id: "claude-home" }).note,
    null,
    "nor has another provider of the same CLI",
  );
  assert.ok(
    p.ready().trustedGateways({ ...work }).note?.reload,
    "a later render keeps the failure",
  );
  assert.equal(shown.provider(work).note, null, "the provider's own switch did not fail");
  assert.equal(shown.trustedGateways({ id: "codex-sub", label: "Codex", cli: "codex" }).note, null);
});

async function saved(
  p: ReturnType<typeof providers>,
  edit: (shown: ReturnType<typeof p.ready>) => Promise<boolean>,
): Promise<ProviderSettings> {
  const shown = p.doc.render(),
    before = structuredClone(shown.values);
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
  const trustedGateways: TrustedGateways = {
    claude: { cli: "claude", urls: ["https://gateway.example"] },
    "codex-sub": { cli: "codex", urls: ["http://127.0.0.1:8080"] },
  };
  const before: ProviderSettings = {
    disabledProviders: ["codex"],
    manualProviders: [],
    resumeBackground: true,
    trustedGateways,
  };
  const p = providers(t, before);
  const claude = { id: "claude", label: "Claude" },
    codex = { id: "codex", label: "Codex" };
  const off = await saved(p, (shown) => shown.provider(claude).save("off"));
  assert.deepEqual(off, {
    disabledProviders: ["claude", "codex"],
    manualProviders: [],
    resumeBackground: true,
    trustedGateways,
  });
  assert.equal(isProviderOn("claude", off), false);
  assert.deepEqual(await saved(p, (shown) => shown.provider(claude).save("automatic")), before);
  assert.deepEqual(await saved(p, (shown) => shown.provider(codex).save("off")), before);
  assert.deepEqual(await saved(p, (shown) => shown.provider(claude).save("automatic")), before);
  assert.equal(p.doc.writes.length, 4);
});

test("a provider's gateway list replaces its own entry, on another CLI too, and an empty one forgets the provider", async (t) => {
  const other = { cli: "codex" as const, urls: ["http://127.0.0.1:8080"] };
  const before: ProviderSettings = {
    disabledProviders: ["codex"],
    manualProviders: [],
    resumeBackground: true,
    trustedGateways: { other },
  };
  const p = providers(t, before);
  const onClaude = { ...mine, cli: "claude" as const },
    onCodex = { ...mine, cli: "codex" as const };
  const added = {
    ...before,
    trustedGateways: { other, mine: { cli: "claude", urls: ["https://gateway.example"] } },
  };
  assert.deepEqual(
    await saved(p, (shown) =>
      shown.trustedGateways(onClaude).save(["https://gateway.example"], "added"),
    ),
    added,
  );
  assert.deepEqual(
    await saved(p, (shown) =>
      shown.trustedGateways(onCodex).save(["http://localhost:1"], "changed"),
    ),
    { ...before, trustedGateways: { other, mine: { cli: "codex", urls: ["http://localhost:1"] } } },
  );
  assert.deepEqual(
    await saved(p, (shown) => shown.trustedGateways(onCodex).save([], "removed")),
    before,
  );
});

test("each choice is saved in its own list, keeps the other providers and says which was saved", async (t) => {
  const before: ProviderSettings = {
    disabledProviders: ["zeta"],
    manualProviders: ["alpha"],
    resumeBackground: true,
    trustedGateways: { other: { cli: "codex", urls: ["http://127.0.0.1:8080"] } },
  };
  const p = providers(t, before);
  const choose = (choice: "automatic" | "manual" | "off") =>
    saved(p, (shown) => shown.provider(mine).save(choice));
  assert.deepEqual(await choose("manual"), { ...before, manualProviders: ["alpha", "mine"] });
  assert.deepEqual(await choose("off"), { ...before, disabledProviders: ["mine", "zeta"] });
  assert.deepEqual(await choose("manual"), { ...before, manualProviders: ["alpha", "mine"] });
  assert.deepEqual(await choose("automatic"), before);
  assert.deepEqual(p.said, [
    "success: My Codex set to Manual",
    "success: My Codex set to Off",
    "success: My Codex set to Manual",
    "success: My Codex set to Automatic",
  ]);
});

test("a choice that could not be saved says so and leaves the saved choice", async (t) => {
  const p = providers(t, { manualProviders: ["mine"] });
  const saving = p.ready().provider(mine).save("automatic");
  await p.doc.answer(false);
  assert.equal(await saving, false);
  p.doc.publish({ saveError: "no" });
  assert.equal(
    told(p.ready().provider(mine).note),
    "Couldn’t set My Codex to Automatic. Try again.",
  );
  assert.equal(providerChoice("mine", p.doc.render().values), "manual");
});
