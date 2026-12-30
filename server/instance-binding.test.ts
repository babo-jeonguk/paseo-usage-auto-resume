import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createResumer } from "./resumer";
import { createSubscriptionReader } from "./accounts/subscription";
import type { SubscriptionReader } from "./accounts/account-request";
import { rawPaseo, scriptedPaseo } from "./paseo/test-paseo";
import { callerPaseo, type CallerPaseo } from "./paseo/access";
import { createPaseoBinder } from "./paseo/paseo-adapter";
import { discoverGateway, discoverProviders } from "./accounts/providers";
import type { PaseoAgent } from "./paseo/paseo-types";
import { createJobStore } from "./reservations/store";
import { DEFAULT_PROVIDER_SETTINGS } from "../shared/settings";

const start = new Date("2026-12-28T10:00:00Z");
const gateway = "https://gateway.example/v1";
const hour = 3_600_000;
const privateLabel = "Private work";
const hash = (...parts: (string | null)[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

async function fixture(t: TestContext, cli: "claude" | "codex" = "claude", source = "oauth_token") {
  const root = await mkdtemp(join(tmpdir(), "uar-opening-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "jobs.json"),
    a = join(root, "A"),
    b = join(root, "B");
  for (const [name, dir] of [
    ["A", a],
    ["B", b],
  ] as const) {
    await mkdir(dir);
    await writeFile(
      join(dir, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { account_id: "seat-" + name, access_token: "test-" + name },
      }),
    );
  }
  const state = {
    folder: a,
    source,
    added: true,
    exists: true,
    url: "",
    env: {} as Record<string, string>,
    clock: start,
    scanning: false,
    afterTail: undefined as (() => void | Promise<void>) | undefined,
    sameSeat: false,
    signedIn: undefined as "B" | undefined,
    afterFinal: undefined as (() => void | Promise<void>) | undefined,
    used: 10,
    reset: new Date(+start + 3 * hour).toISOString(),
    failNative: false,
    failConfiguration: false,
    codexGateway: false,
  };
  const probed: string[] = [],
    sent: string[] = [],
    checked: Array<{
      at: string;
      mode: "identity" | "usage";
      identity?: string;
      auth: string;
      stopSelection?: string;
      launchUser?: string;
    }> = [];
  const agent = {
    id: "agent",
    provider: "work",
    cwd: root,
    status: "idle",
    model: "test-model",
    title: "Fixture",
    updatedAt: start.toISOString(),
    lastUserMessageAt: new Date(+start - 60_000).toISOString(),
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    archivedAt: null,
    labels: {},
  } as unknown as PaseoAgent;
  const field = cli === "claude" ? "configDir" : "codexHome";
  const homeKey = cli === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const settings = () => ({
    credentialSource: state.source,
    [field]: { mode: "custom", path: state.folder },
    baseUrl: state.url,
  });
  const entry = () => ({
    extends: cli,
    env: { ...(state.added ? {} : { [homeKey]: state.folder }), ...state.env },
    ...(state.added ? { instanceSettings: settings() } : {}),
  });
  const message = (hours: number) =>
    "Usage limit reached. Retry in " + hours + (hours === 1 ? " hour." : " hours.");
  const serviceAsked: string[] = [];
  const paseo = scriptedPaseo(
    {
      configuration: [
        () => {
          if (state.failConfiguration) throw Error("configuration unavailable");
          return { config: { providers: { work: entry() } } };
        },
      ],
      providers: [
        () => ({
          entries: [
            {
              provider: "work",
              label: privateLabel,
              instanceSettings: {
                values: settings(),
                secretStatus: { oauthToken: state.exists, apiKey: state.exists },
              },
            },
          ],
        }),
      ],
      scanCandidates: [
        () => ({
          entries: state.scanning
            ? [{ agent: { ...agent, status: "closed" as const, lastError: message(1) } }]
            : [],
        }),
      ],
      agent: [agent],
      isBackground: [false],
      labels: [new Map([["work", privateLabel]])],
      tail: [
        async () => {
          const f = state.afterTail;
          state.afterTail = undefined;
          await f?.();
          return [];
        },
      ],
      sendContinue: [
        (id) => {
          sent.push(id);
          return { sent: true };
        },
      ],
    },
    (call) => {
      serviceAsked.push(call);
    },
  );
  const seat = (env: NodeJS.ProcessEnv) => {
    const dir = env[homeKey];
    if (dir !== a && dir !== b) throw Error("wrong home");
    probed.push(dir);
    if (state.failNative) throw Error("native authentication unavailable");
    return state.signedIn ?? (dir === a || state.sameSeat ? "A" : "B");
  };
  const codexConfig = () =>
    state.codexGateway
      ? {
          model_provider: "pool",
          model_providers: { pool: { base_url: gateway } },
        }
      : {};
  const native = createSubscriptionReader({
    run: async (_cmd, _args, { env }) => {
      const name = seat(env);
      return JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        orgId: "org-" + name,
        email: name + "@example.invalid",
      });
    },
    readClaudeCredentials: async (env) => ({
      accessToken: "test-" + seat(env),
      expiresAt: +start + 10 * hour,
    }),
    codex: async (_cmd, _args, { env }) => {
      const name = seat(env);
      return {
        home: env.CODEX_HOME,
        config: { config: codexConfig() },
        account: { account: { type: "chatgpt", email: name + "@example.invalid" } },
        authStatus: { authMethod: "chatgpt" },
      };
    },
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers),
        bearer = headers.get("authorization");
      if (bearer !== "Bearer test-A" && bearer !== "Bearer test-B") throw Error("wrong credential");
      const name = bearer.slice(-1);
      const body = String(url).endsWith("/profile")
        ? {
            account: { uuid: "acct-" + name, email: name + "@example.invalid" },
            organization: { uuid: "org-" + name },
          }
        : cli === "claude"
          ? { five_hour: { utilization: state.used, resets_at: state.reset } }
          : {
              account_id: "seat-" + name,
              rate_limit: { primary_window: { used_percent: state.used, reset_at: state.reset } },
            };
      return new Response(JSON.stringify(body), { status: 200 });
    },
  });
  const read: SubscriptionReader = async (req) => {
    const result = await native(req);
    if (req.gatewayContext)
      checked.push({
        at: req.gatewayContext.for,
        mode: req.mode ?? "usage",
        identity: result.identity,
        auth: result.auth,
        stopSelection: result.stopSelection,
        launchUser: req.session?.launch?.env.USER,
      });
    if (req.gatewayContext?.for === "delivery" && req.mode === "identity") {
      const action = state.afterFinal;
      state.afterFinal = undefined;
      await action?.();
    }
    return result;
  };
  const build = () =>
    createResumer({
      store: createJobStore(path),
      readSubscription: read,
      now: () => state.clock,
      readSettings: async () => ({
        ...DEFAULT_PROVIDER_SETTINGS,
        trustedGateways: { work: { cli, urls: [gateway] } },
      }),
      readCodexConfig: async () => ({ config: codexConfig() }),
    });
  let app = build();
  const rows = () => createJobStore(path).list();
  const row = async () => {
    const found = (await rows()).find((r) => r.agentId === agent.id);
    assert.ok(found);
    return found;
  };
  const open = (env: Record<string, string> = {}, refresh = false) =>
    app.rememberSession(
      {
        agentId: agent.id,
        provider: agent.provider,
        cwd: agent.cwd,
        purpose: "interactive",
        env,
        ...(refresh ? { reason: "refresh" as const } : {}),
      },
      paseo,
    );
  const stop = (hours = 1) => {
    const event = {
      agent,
      turnId: "turn-1",
      outcome: { kind: "failed" as const, error: { code: "rate_limit", message: message(hours) } },
    };
    return app.onTurnEnded(event as unknown as Parameters<typeof app.onTurnEnded>[0], paseo);
  };
  const manual = async (as: CallerPaseo = paseo) => {
    const j = await row();
    return app.resumeNow(as, agent.id, { id: j.id, dueAt: j.dueAt });
  };
  return {
    state,
    path,
    root,
    a,
    b,
    sent,
    probed,
    checked,
    rows,
    row,
    open,
    stop,
    manual,
    paseo,
    agent,
    serviceAsked,
    restart: async () => {
      app = build();
      await app.attach(paseo);
    },
    scan: async (origin: "startup" | "background" | "direct" = "direct") => {
      if (origin === "background") await app.attach(paseo);
      state.scanning = true;
      try {
        if (origin === "startup") {
          app = build();
          await app.attach(paseo);
        } else if (origin === "background") {
          await app.scanIfAttached();
        } else {
          await app.scan(paseo);
        }
      } finally {
        state.scanning = false;
      }
    },
    due: async () => {
      state.clock = new Date(Date.parse((await row()).dueAt) + 1);
      await app.tick();
    },
    tick: () => app.tick(),
  };
}

test("a live stop uses the added account's actual opening, not another direct folder on the same provider", async (t) => {
  for (const [cli, source] of [
    ["claude", "cli_login"],
    ["codex", "cli_login"],
    ["claude", "oauth_token"],
  ] as const) {
    for (const mode of ["manual", "auto"]) {
      const f = await fixture(t, cli, source);
      await f.open();
      f.state.folder = f.b;
      await f.stop();
      const job = await f.row();
      assert.equal(job.identity, undefined);
      assert.equal(job.dueAt, "2026-12-28T11:02:00.000Z");
      assert.deepEqual(f.probed, [], "do not identify or ask B about A's stop");
      await f.restart();
      if (mode === "manual")
        assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
      else await f.due();
      assert.deepEqual(f.sent, []);
      assert.deepEqual(f.probed, []);
    }
    const control = await fixture(t, cli, source);
    await control.open();
    await control.stop();
    const bound = await control.row();
    if (source === "oauth_token") assert.match(bound.identity!, /^[a-f0-9]{64}$/);
    else
      assert.equal(
        bound.identity,
        cli === "codex"
          ? hash("codex", "seat-A", "test-model")
          : hash("claude", "acct-A", "org-A", "test-model"),
      );
    assert.deepEqual(await control.manual(), { result: "sent" });
    assert.deepEqual(control.sent, ["agent"]);
  }
});

test("a refresh to B cannot replace opening A; its conflict survives a restart and a switch back", async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.stop();
  const id = (await f.row()).id;
  f.state.folder = f.b;
  await f.open({}, true);
  f.state.folder = f.a;
  await f.restart();
  assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
  assert.equal((await f.row()).id, id);
  await f.open();
  assert.deepEqual(await f.manual(), { result: "sent" });
});

test("reopening on the same trusted URL cannot replace the stop's selected account", async (t) => {
  const f = await fixture(t, "claude", "api_key");
  f.state.url = gateway;
  await f.open();
  await f.stop();
  assert.ok((await f.row()).identity);
  f.state.folder = f.b;
  await f.open();
  await f.restart();
  assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.probed, []);
});

const nativeIdentity = (cli: "claude" | "codex", folder: "A" | "B") =>
  cli === "codex"
    ? hash("codex", "seat-" + folder, "test-model")
    : hash("claude", "acct-" + folder, "org-" + folder, "test-model");

test("an unseen login stop binds the selected account and both delivery modes wait for its usage", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const origin of ["startup", "background", "live"] as const)
      for (const mode of ["manual", "auto"] as const) {
        const f = await fixture(t, cli, "cli_login");
        // No session-open hook has been delivered. The current selection is B.
        f.state.folder = f.b;
        f.state.used = 100;
        if (origin === "live") await f.stop();
        else await f.scan(origin);
        const initial = await f.row();
        assert.equal(initial.identity, nativeIdentity(cli, "B"));
        assert.match(initial.stopSelection!, /^[a-f0-9]{64}$/);
        assert.equal(initial.launch?.selection, undefined, "a check did not invent an opening");
        assert.equal(initial.dueAt, "2026-12-28T11:02:00.000Z");
        assert.ok(f.probed.length > 0);
        assert.ok(
          f.probed.every((dir) => dir === f.b),
          "the current login is the only account queried",
        );
        const disk = JSON.parse(await readFile(f.path, "utf8")).jobs.find(
          (j: { id: string }) => j.id === initial.id,
        );
        assert.equal(disk.stopSelection, initial.stopSelection);

        await f.restart();
        assert.deepEqual(f.sent, []);
        if (mode === "manual") {
          assert.deepEqual(await f.manual(), { result: "used_up", until: f.state.reset });
        } else {
          await f.due();
          assert.equal((await f.row()).resetAt, f.state.reset);
          assert.equal((await f.row()).dueAt, "2026-12-28T13:02:00.000Z");
        }
        const held = await f.row();
        assert.equal(held.id, initial.id);
        assert.equal(held.identity, initial.identity);
        assert.equal(held.stopSelection, initial.stopSelection);
        assert.deepEqual(f.sent, []);
        f.state.used = 10;
        if (mode === "manual") assert.deepEqual(await f.manual(), { result: "sent" });
        else await f.due();
        assert.deepEqual(f.sent, ["agent"]);
        assert.ok(f.probed.every((dir) => dir === f.b));
      }
});

test("both delivery modes refuse a changed selection after a recovered login stop was bound", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const origin of ["startup", "live"] as const)
      for (const mode of ["manual", "auto"] as const) {
        const f = await fixture(t, cli, "cli_login");
        if (origin === "live") await f.stop();
        else await f.scan(origin);
        const initial = await f.row();
        assert.equal(initial.identity, nativeIdentity(cli, "A"));
        assert.match(initial.stopSelection!, /^[a-f0-9]{64}$/);
        await f.restart();

        f.state.folder = f.b;
        // A genuine new opening can change the launch evidence, not the stop pin.
        // Restart again to prove that rerouting and persistence still keep both facts.
        await f.open();
        await f.restart();
        const reopened = await f.row();
        assert.equal(reopened.stopSelection, initial.stopSelection);
        assert.notEqual(reopened.launch?.selection, initial.stopSelection);
        assert.equal(reopened.identity, initial.identity);
        if (mode === "manual")
          assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
        else await f.due();
        assert.deepEqual(await f.rows(), []);
        assert.deepEqual(f.sent, []);
        assert.ok(
          f.probed.every((dir) => dir === f.a),
          "the replacement folder must not verify the old stop",
        );
      }
});

test("a failed native identity read leaves a recoverable selection, not another account's authority", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const mode of ["manual", "auto"] as const) {
      const f = await fixture(t, cli, "cli_login");
      f.state.failNative = true;
      await f.stop();
      const first = await f.row();
      assert.match(first.stopSelection!, /^[a-f0-9]{64}$/);
      assert.equal(first.identity, undefined);
      assert.equal(first.launch?.selection, undefined);
      f.state.failNative = false;
      f.state.used = 100;
      // Repeat through the real planner without an open; this may now establish the same native account.
      await f.stop(2);
      const repeated = await f.row();
      assert.equal(repeated.id, first.id);
      assert.equal(repeated.stopSelection, first.stopSelection);
      assert.equal(repeated.identity, nativeIdentity(cli, "A"));
      assert.equal(repeated.dueAt, "2026-12-28T12:02:00.000Z");
      await f.restart();
      if (mode === "manual")
        assert.deepEqual(await f.manual(), { result: "used_up", until: f.state.reset });
      else await f.due();
      f.state.used = 10;
      f.state.folder = f.b;
      if (mode === "manual")
        assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
      else await f.due();
      assert.deepEqual(f.sent, []);
      assert.deepEqual(await f.rows(), []);
      assert.ok(f.probed.every((dir) => dir === f.a));

      // The first successful check need not be another stop. A delivery can verify the
      // original pin, persist its native identity while usage is exhausted, then resume.
      const later = await fixture(t, cli, "cli_login");
      later.state.failNative = true;
      await later.scan("startup");
      const withoutIdentity = await later.row();
      assert.match(withoutIdentity.stopSelection!, /^[a-f0-9]{64}$/);
      assert.equal(withoutIdentity.identity, undefined);
      later.state.failNative = false;
      later.state.used = 100;
      await later.restart();
      if (mode === "manual")
        assert.deepEqual(await later.manual(), { result: "used_up", until: later.state.reset });
      else await later.due();
      const held = await later.row();
      assert.equal(held.identity, nativeIdentity(cli, "A"));
      assert.equal(held.stopSelection, withoutIdentity.stopSelection);
      later.state.used = 10;
      await later.restart();
      if (mode === "manual") assert.deepEqual(await later.manual(), { result: "sent" });
      else await later.due();
      assert.deepEqual(later.sent, ["agent"]);
    }
});

test("a scan uses an opening that was seen, rather than treating every scan as a missed opening", async (t) => {
  for (const cli of ["claude", "codex"] as const) {
    const same = await fixture(t, cli, "cli_login");
    await same.open();
    await same.scan("background");
    const job = await same.row();
    assert.equal(job.identity, nativeIdentity(cli, "A"));
    assert.equal(job.stopSelection, job.launch?.selection);
    assert.deepEqual(await same.manual(), { result: "sent" });

    const changed = await fixture(t, cli, "cli_login");
    await changed.open();
    changed.state.folder = changed.b;
    await changed.scan("background");
    const unbound = await changed.row();
    assert.match(unbound.stopSelection!, /^[a-f0-9]{64}$/);
    assert.equal(unbound.stopSelection, unbound.launch?.selection);
    assert.equal(unbound.identity, undefined);
    assert.deepEqual(changed.probed, []);
    await changed.restart();
    assert.deepEqual(await changed.manual(), { result: "canceled", reason: "account_changed" });
    assert.deepEqual(changed.sent, []);
  }
});

test("an opening that failed before the provider kind was read does not become a missed login opening", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const origin of ["background", "live"] as const) {
      const f = await fixture(t, cli, "cli_login");
      f.state.failConfiguration = true;
      await f.open();
      f.state.failConfiguration = false;
      if (origin === "live") await f.stop();
      else await f.scan(origin);
      const job = await f.row();
      assert.equal(job.identity, undefined);
      assert.equal(job.launch?.selection, "unclassified-opening");
      assert.equal(job.stopSelection, "unread-instance");
      assert.deepEqual(f.probed, []);
      await f.restart();
      assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
      await f.due();
      assert.equal((await f.row()).waiting, "auth");
      assert.deepEqual(f.sent, []);
      assert.deepEqual(f.probed, []);
    }
});

test("an unseen typed-token stop stays unbound after a reopen, repeat and restart", async (t) => {
  for (const origin of ["startup", "background", "live"] as const) {
    const f = await fixture(t);
    if (origin === "live") await f.stop();
    else await f.scan(origin);
    const first = await f.row();
    assert.equal(first.identity, undefined);
    assert.equal(first.stopSelection, "unseen-instance");
    assert.equal(first.launch?.selection, undefined);
    await f.restart();

    await f.open();
    await f.stop(2);
    const again = await f.row();
    assert.equal(again.id, first.id);
    assert.equal(
      again.dueAt,
      "2026-12-28T12:02:00.000Z",
      "the repeat reached the production planner",
    );
    assert.ok(
      f.checked.some((c) => c.at === "planning" && !!c.identity),
      "the later opening now knows a slot",
    );
    assert.equal(again.identity, undefined);
    assert.equal(again.stopSelection, "unseen-instance");
    assert.match(again.launch?.selection ?? "", /^[a-f0-9]{64}$/);
    await f.restart();
    assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
    await f.due();
    assert.equal((await f.row()).waiting, "auth");
    assert.deepEqual(f.probed, []);
    assert.deepEqual(f.sent, []);
  }
});

test("a stop whose own account is unknown takes no login that a later stop verifies", async (t) => {
  for (const [cli, source, pin] of [
    ["claude", "cli_login", "unread-instance"],
    ["codex", "cli_login", "unread-instance"],
    ["claude", "oauth_token", "unseen-instance"],
  ] as const) {
    const f = await fixture(t, cli, source);
    if (pin === "unread-instance") {
      f.state.failConfiguration = true;
      await f.open();
      f.state.failConfiguration = false;
    }
    await f.stop();
    const first = await f.row();
    assert.deepEqual([first.identity, first.stopSelection], [undefined, pin]);
    f.state.source = "cli_login";
    await f.open();
    await f.stop(2);
    const again = await f.row();
    assert.equal(again.id, first.id);
    assert.equal(again.dueAt, "2026-12-28T12:02:00.000Z");
    assert.ok(
      f.checked.some((c) => c.at === "planning" && c.identity === nativeIdentity(cli, "A")),
      "the second stop verified a login",
    );
    assert.deepEqual([again.identity, again.stopSelection], [undefined, pin]);
    assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
    assert.deepEqual(f.sent, []);
  }
});

test("the login recovery exception does not bind an unobserved trusted gateway", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const origin of ["startup", "live"] as const) {
      const f = await fixture(t, cli, "cli_login");
      if (cli === "claude") f.state.url = gateway;
      else f.state.codexGateway = true;
      if (origin === "live") await f.stop();
      else await f.scan(origin);
      const first = await f.row();
      assert.equal(first.identity, undefined);
      assert.equal(first.gatewayUrl, undefined);
      await f.open();
      await f.stop(2);
      const again = await f.row();
      assert.equal(again.id, first.id);
      assert.equal(again.dueAt, "2026-12-28T12:02:00.000Z");
      assert.ok(
        f.checked.some((c) => c.at === "planning" && !!c.identity),
        "the later stop has gateway evidence",
      );
      assert.equal(again.identity, undefined);
      assert.equal(again.gatewayUrl, undefined);
      await f.restart();
      assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
      await f.due();
      assert.deepEqual(f.sent, []);
    }
});

test("an unseen direct API-key stop is still excluded", async (t) => {
  for (const cli of ["claude", "codex"] as const) {
    const f = await fixture(t, cli, "api_key");
    await f.stop();
    assert.deepEqual(await f.rows(), []);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.probed, []);
  }
});

test("replanning a bound recovered login cannot substitute the next stop's different selection", async (t) => {
  for (const cli of ["claude", "codex"] as const) {
    const f = await fixture(t, cli, "cli_login");
    await f.stop();
    assert.equal((await f.row()).identity, nativeIdentity(cli, "A"));
    f.state.folder = f.b;
    await f.stop(2);
    assert.ok(
      f.checked.some((c) => c.at === "planning" && c.identity === nativeIdentity(cli, "B")),
      "the independent second stop was checked, but it must not reinterpret the kept row",
    );
    assert.deepEqual(await f.rows(), []);
    assert.deepEqual(f.sent, []);
  }
});

test("a missing opening and temporarily invalid current configuration can recover a native identity", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const mode of ["manual", "auto"] as const) {
      const f = await fixture(t, cli, "typo");
      await f.stop();
      const first = await f.row();
      assert.equal(first.identity, undefined);
      assert.equal(
        first.stopSelection,
        undefined,
        "nothing has read a selection and no opening was seen",
      );
      f.state.source = "cli_login";
      f.state.used = 100;
      await f.restart();
      if (mode === "manual")
        assert.deepEqual(await f.manual(), { result: "used_up", until: f.state.reset });
      else await f.due();
      assert.equal((await f.row()).identity, nativeIdentity(cli, "A"));
      f.state.folder = f.b;
      f.state.used = 10;
      await f.restart();
      if (mode === "manual")
        assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
      else await f.due();
      assert.deepEqual(await f.rows(), []);
      assert.deepEqual(f.sent, []);
    }
});

test("a failed opening-kind read does not change the no-account-settings recovery rule", async (t) => {
  for (const cli of ["claude", "codex"] as const) {
    const f = await fixture(t, cli, "cli_login");
    f.state.added = false;
    f.state.failConfiguration = true;
    await f.open();
    f.state.failConfiguration = false;
    f.state.folder = f.b;
    await f.stop();
    const job = await f.row();
    assert.equal(job.identity, nativeIdentity(cli, "B"));
    assert.equal(job.stopSelection, undefined);
    await f.restart();
    assert.deepEqual(await f.manual(), { result: "sent" });
  }
});

test("the real repeat carries noticeSlot: a verified slot at the second stop cannot bind the first", async (t) => {
  const f = await fixture(t);
  await f.open();
  f.state.exists = false;
  await f.stop(1);
  const first = await f.row();
  assert.equal(first.identity, undefined);
  assert.equal(first.dueAt, "2026-12-28T11:02:00.000Z");
  f.state.exists = true;
  await f.stop(2);
  const again = await f.row();
  assert.equal(again.id, first.id);
  assert.equal(again.dueAt, "2026-12-28T12:02:00.000Z", "the repeat reached the real planner");
  assert.ok(
    f.checked.some((c) => c.at === "planning" && !!c.identity),
    "the second check supplied a bindable slot",
  );
  assert.equal(again.identity, undefined);
  await f.restart();
  assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
  assert.deepEqual(f.sent, []);
});

function decoded(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([name, child]) => [name, ...decoded(child)]);
}

test("opaque direct slots follow the notice across restart without native probes or raw account data", async (t) => {
  for (const mode of ["manual", "auto"])
    for (const change of ["none", "folder", "source", "url", "missing"]) {
      const f = await fixture(t);
      await f.open();
      await f.stop();
      const planned = await f.row();
      assert.equal(planned.dueAt, "2026-12-28T11:02:00.000Z");
      assert.match(planned.identity!, /^[a-f0-9]{64}$/);
      const strings = decoded(JSON.parse(await readFile(f.path, "utf8")));
      for (const forbidden of [
        f.root,
        "oauthToken",
        "secretStatus",
        "<present>",
        "test-A",
        "test-B",
      ])
        assert.ok(
          strings.every((s) => !s.includes(forbidden)),
          "decoded reservation contains private account data",
        );
      await f.restart();
      assert.deepEqual(f.sent, []);
      if (change === "folder") f.state.folder = f.b;
      if (change === "source") f.state.source = "api_key";
      if (change === "url") f.state.url = "https://untrusted.example/v1";
      if (change === "missing") f.state.exists = false;
      if (mode === "manual") {
        const result = await f.manual();
        assert.deepEqual(
          result,
          change === "none"
            ? { result: "sent" }
            : change === "missing"
              ? { result: "unverified", waiting: "auth" }
              : { result: "canceled", reason: "account_changed" },
        );
      } else {
        await f.due();
        if (change === "missing") assert.equal((await f.row()).waiting, "auth");
        else if (change !== "none") assert.deepEqual(await f.rows(), []);
      }
      assert.deepEqual(f.sent, change === "none" ? ["agent"] : []);
      assert.deepEqual(f.probed, []);
    }
});

test("each additional session switch can turn cloud billing on or off over the provider through restart", async (t) => {
  for (const name of [
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  ]) {
    for (const gatewayRoute of [false, true]) {
      const on = await fixture(t);
      on.state.url = gatewayRoute ? gateway : "";
      on.state.env[name] = "0";
      await on.open({ [name]: "yes" });
      await on.stop();
      assert.deepEqual(await on.rows(), [], name + " on excludes the stop");
      assert.deepEqual(on.probed, []);
      const off = await fixture(t);
      off.state.url = gatewayRoute ? gateway : "";
      off.state.env[name] = "1";
      await off.open({ [name]: "FaLsE" });
      await off.stop();
      assert.ok((await off.row()).identity);
      await off.restart();
      assert.deepEqual(await off.manual(), { result: "sent" });
      assert.deepEqual(off.sent, ["agent"]);
      assert.deepEqual(off.probed, []);
    }
  }
});

test("changing an instance after the first delivery read is caught before the claim", async (t) => {
  const f = await fixture(t);
  await f.open();
  await f.stop();
  await f.restart();
  f.state.afterTail = () => {
    f.state.folder = f.b;
  };
  assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
  assert.deepEqual(f.sent, []);
});

test("ordinary env folders retain the pre-instance limit and the existing native identity", async (t) => {
  for (const cli of ["claude", "codex"] as const) {
    const f = await fixture(t, cli, "cli_login");
    f.state.added = false;
    await f.open();
    f.state.folder = f.b;
    await f.stop();
    const j = await f.row();
    assert.equal(j.stopSelection, undefined);
    assert.equal(
      j.identity,
      cli === "codex"
        ? hash("codex", "seat-B", "test-model")
        : hash("claude", "acct-B", "org-B", "test-model"),
    );
    assert.ok(f.probed.includes(f.b));
  }
});

async function legacyRow(
  f: Awaited<ReturnType<typeof fixture>>,
  cli: "claude" | "codex",
  identity?: string,
  savedGateway?: { urlHash: string; route: string },
) {
  await createJobStore(f.path).update("agent", () => ({
    id: "pre-selection-reservation",
    agentId: "agent",
    provider: "work",
    cli,
    model: "test-model",
    state: "pending",
    enabled: true,
    attempts: 0,
    retries: 0,
    baseline: new Date(+start - 60_000).toISOString(),
    stoppedAt: start.toISOString(),
    resetAt: "2026-12-28T11:00:00.000Z",
    dueAt: "2026-12-28T11:02:00.000Z",
    ...(identity ? { identity } : {}),
    ...(savedGateway ? { gatewayUrl: savedGateway.urlHash } : {}),
    launch: { env: {}, authEnv: {}, cli, ...(savedGateway ? { route: savedGateway.route } : {}) },
  }));
}

test("a pinless added login still compares the first and final selection before either kind of continue", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const origin of ["old-bound", "old-blank", "unread-at-stop"] as const)
      for (const mode of ["manual", "auto"] as const)
        for (const change of ["none", "different-seat", "same-seat", "ordinary"] as const) {
          const f = await fixture(t, cli, origin === "unread-at-stop" ? "typo" : "cli_login");
          if (origin === "unread-at-stop") {
            await f.stop();
            f.state.source = "cli_login";
          } else
            await legacyRow(f, cli, origin === "old-bound" ? nativeIdentity(cli, "A") : undefined);
          const old = await f.row();
          assert.equal(old.stopSelection, undefined);
          assert.equal(old.launch?.selection, undefined);
          assert.equal(old.identity, origin === "old-bound" ? nativeIdentity(cli, "A") : undefined);
          await f.restart();
          assert.deepEqual(f.sent, []);
          if (change === "same-seat") {
            f.state.sameSeat = true;
            await writeFile(join(f.b, "auth.json"), await readFile(join(f.a, "auth.json")));
          }
          f.state.afterTail = () => {
            if (change === "ordinary") f.state.added = false;
            else if (change !== "none") f.state.folder = f.b;
          };

          if (mode === "manual")
            assert.deepEqual(
              await f.manual(),
              change === "none"
                ? { result: "sent" }
                : { result: "canceled", reason: "account_changed" },
            );
          else await f.due();

          const reads = f.checked.filter((c) => c.at === "delivery");
          assert.deepEqual(
            reads.map((c) => c.mode),
            ["usage", "identity"],
            "a final read, not just the old proof read",
          );
          assert.equal(reads[0]!.identity, nativeIdentity(cli, "A"));
          assert.deepEqual(f.sent, change === "none" ? ["agent"] : []);
          if (change !== "none") {
            assert.equal(reads[1]!.identity, undefined);
            assert.deepEqual(await f.rows(), []);
          } else assert.equal(reads[1]!.identity, nativeIdentity(cli, "A"));
          assert.ok(f.probed.length > 0);
          assert.ok(
            f.probed.every((dir) => dir === f.a),
            "B cannot verify the earlier response, even if it has the same seat",
          );
        }
});

test("an ordinary direct login still performs one read even if its ordinary env folder changes during the timeline", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const mode of ["manual", "auto"] as const) {
      const f = await fixture(t, cli, "cli_login");
      f.state.added = false;
      await legacyRow(f, cli, nativeIdentity(cli, "A"));
      await f.restart();
      f.state.afterTail = () => {
        f.state.folder = f.b;
      };
      if (mode === "manual") assert.deepEqual(await f.manual(), { result: "sent" });
      else await f.due();
      const reads = f.checked.filter((c) => c.at === "delivery");
      assert.deepEqual(
        reads.map((c) => c.mode),
        ["usage"],
      );
      assert.deepEqual(f.sent, ["agent"]);
      assert.ok(f.probed.every((dir) => dir === f.a));
    }
});

test("an already bound pinless direct OAuth slot also needs the last selection comparison", async (t) => {
  for (const mode of ["manual", "auto"] as const) {
    const f = await fixture(t);
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          "paseo/claude/oauth-slot/v1",
          "work",
          "test-model",
          f.a,
          f.a,
          null,
          f.a,
          f.a,
          null,
          null,
        ]),
      )
      .digest("hex");
    await legacyRow(f, "claude", id);
    await f.restart();
    assert.equal((await f.row()).stopSelection, undefined);
    f.state.afterTail = () => {
      f.state.folder = f.b;
    };
    if (mode === "manual")
      assert.deepEqual(await f.manual(), { result: "canceled", reason: "account_changed" });
    else await f.due();
    const reads = f.checked.filter((c) => c.at === "delivery");
    assert.deepEqual(
      reads.map((c) => c.mode),
      ["usage", "identity"],
    );
    assert.equal(reads[0]!.identity, id);
    assert.equal(reads[1]!.identity, undefined);
    assert.deepEqual(await f.rows(), []);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.probed, []);
  }
});

test("conclusive Claude API billing precedes the missing-opening binding restriction", async (t) => {
  for (const source of ["api_key", "oauth_token"] as const)
    for (const origin of [
      "live-unseen",
      "startup",
      "background",
      "scan-seen",
      "live-seen",
    ] as const)
      for (const billing of ["untrusted", "trusted", "cloud"] as const) {
        const f = await fixture(t, "claude", source);
        f.state.url = billing === "untrusted" ? "https://other.example/v1" : gateway;
        if (billing === "cloud") f.state.env.CLAUDE_CODE_USE_MANTLE = "1";
        if (origin === "scan-seen" || origin === "live-seen") await f.open();
        if (origin === "startup" || origin === "background") await f.scan(origin);
        else if (origin === "scan-seen") await f.scan("direct");
        else await f.stop();
        const reads = f.checked.filter((c) => c.at === "planning");
        assert.ok(
          reads.length,
          "an exclusion must be the account decision, not a missing stop event",
        );
        if (billing !== "trusted") {
          assert.equal(reads[reads.length - 1]!.auth, "api", [source, origin, billing].join("/"));
          assert.deepEqual(await f.rows(), []);
        } else {
          const job = await f.row();
          assert.equal(job.dueAt, "2026-12-28T11:02:00.000Z");
          if (origin === "live-seen") {
            assert.ok(job.identity);
            assert.ok(job.gatewayUrl);
          } else {
            assert.equal(job.identity, undefined);
            assert.equal(job.gatewayUrl, undefined);
            assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
          }
        }
        assert.deepEqual(f.sent, []);
        assert.deepEqual(
          f.probed,
          [],
          "billing decisions and hidden slots do not read a saved native login",
        );
      }
});

test("a failed final identity read stores the normal auth verification delay only for automatic attempts", async (t) => {
  for (const route of ["direct-slot", "typed-gateway", "key-gateway", "ordinary-gateway"] as const)
    for (const mode of ["manual", "auto"] as const) {
      const f = await fixture(
        t,
        "claude",
        route === "key-gateway"
          ? "api_key"
          : route === "ordinary-gateway"
            ? "cli_login"
            : "oauth_token",
      );
      if (route === "ordinary-gateway") {
        f.state.added = false;
        f.state.env.ANTHROPIC_BASE_URL = gateway;
        f.state.env.ANTHROPIC_AUTH_TOKEN = "fixture-gateway";
      } else if (route !== "direct-slot") f.state.url = gateway;
      await f.open();
      await f.stop();
      await createJobStore(f.path).update("agent", (row) =>
        row && row.state === "pending"
          ? { ...row, note: "unchanged note", userChosenTime: true }
          : undefined,
      );
      const before = await f.row();
      assert.ok(before.identity);
      assert.equal(before.waiting, undefined);
      assert.equal(before.userChosenTime, true);
      await f.restart();

      const settingsFile = join(f.a, "settings.json");
      f.state.afterTail = async () => {
        if (route === "ordinary-gateway") await mkdir(settingsFile);
        else f.state.exists = false;
      };
      if (mode === "manual")
        assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
      else await f.due();
      const reads = f.checked.filter((c) => c.at === "delivery");
      assert.deepEqual(
        reads.map((c) => c.mode),
        ["usage", "identity"],
      );
      assert.equal(reads[0]!.identity, before.identity);
      assert.equal(reads[1]!.identity, undefined);
      assert.deepEqual(f.sent, []);
      const after = await f.row();
      assert.equal(after.state, "pending");
      assert.equal(after.id, before.id);
      for (const field of [
        "identity",
        "stopSelection",
        "resetAt",
        "attempts",
        "retries",
        "kind",
        "overloadStep",
        "launch",
        "enabled",
        "note",
        "gatewayUrl",
      ] as const)
        assert.deepEqual(after[field], before[field], field);

      if (mode === "manual") {
        assert.equal(after.dueAt, before.dueAt);
        assert.equal(after.waiting, before.waiting);
        assert.equal(after.userChosenTime, true);
      } else {
        assert.equal(after.dueAt, new Date(+f.state.clock + 15 * 60_000).toISOString());
        assert.equal(after.waiting, "auth");
        assert.equal(after.userChosenTime, undefined);
        const count = f.checked.length;
        f.state.clock = new Date(+f.state.clock + 30_000);
        await f.tick();
        assert.equal(
          f.checked.length,
          count,
          "the next tick must not run the same due check again",
        );
        assert.equal((await f.row()).dueAt, after.dueAt);
      }

      if (route === "ordinary-gateway") await rm(settingsFile, { recursive: true });
      else f.state.exists = true;
      await f.restart();
      if (mode === "manual") assert.deepEqual(await f.manual(), { result: "sent" });
      else await f.due();
      assert.deepEqual(f.sent, ["agent"], "the ordinary retry can eventually recover");
      assert.deepEqual(f.probed, []);
    }
});

test("a final auth failure cannot postpone an edited or disabled reservation", async (t) => {
  for (const route of ["direct", "gateway"] as const)
    for (const edit of ["move", "disable"] as const) {
      const f = await fixture(t);
      if (route === "gateway") f.state.url = gateway;
      await f.open();
      await f.stop();
      await f.restart();
      const before = await f.row();
      const moved = "2026-12-28T15:00:00.000Z";
      f.state.afterTail = () => {
        f.state.exists = false;
      };
      f.state.afterFinal = async () => {
        await createJobStore(f.path).update("agent", (row) => {
          if (!row || row.state !== "pending") return undefined;
          return edit === "move"
            ? { ...row, dueAt: moved, userChosenTime: true }
            : { ...row, enabled: false };
        });
      };
      await f.due();
      const after = await f.row();
      assert.equal(after.id, before.id);
      assert.equal(after.dueAt, edit === "move" ? moved : before.dueAt);
      assert.equal(after.enabled, edit === "move");
      assert.equal(after.waiting, before.waiting);
      if (edit === "move") assert.equal(after.userChosenTime, true);
      assert.deepEqual(f.sent, []);
    }
});

test("a repeated live stop cannot attach its folder to a saved endpoint-only gateway identity", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const mode of ["manual", "auto"] as const)
      for (const reload of [false, true]) {
        const f = await fixture(t, cli, cli === "claude" ? "api_key" : "cli_login");
        if (cli === "claude") f.state.url = gateway;
        else f.state.codexGateway = true;
        const urlHash = hash("usage-auto-resume/token", "ANTHROPIC_BASE_URL", gateway);
        const oldRoute =
          cli === "claude"
            ? urlHash
            : urlHash + ":" + hash("usage-auto-resume/token", "CODEX_PROVIDER", "pool");
        const endpoint = hash(
          "trusted-gateway",
          cli,
          gateway,
          "test-model",
          cli === "claude" ? null : "pool",
        );
        await legacyRow(f, cli, endpoint, { urlHash, route: oldRoute });
        const old = await f.row();
        assert.equal(old.launch?.selection, undefined);
        assert.equal(old.stopSelection, undefined);
        await f.restart();
        await f.open();
        const a = (await f.row()).launch?.selection;
        assert.match(a ?? "", /^[a-f0-9]{64}$/);
        assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });

        f.state.folder = f.b;
        await f.open();
        const reopened = await f.row();
        const b = reopened.launch?.selection;
        assert.match(b ?? "", /^[a-f0-9]{64}$/);
        assert.notEqual(b, a);
        assert.equal(reopened.launch?.route, oldRoute);
        assert.equal(reopened.id, old.id);
        assert.equal(reopened.stopSelection, undefined);
        const mark = f.checked.length;
        await f.stop(2);
        assert.ok(
          f.checked
            .slice(mark)
            .some(
              (c) =>
                c.at === "planning" &&
                c.mode === "identity" &&
                c.identity === endpoint &&
                c.stopSelection === b,
            ),
          "the observed repeat independently identified B's gateway",
        );
        const repeat = await f.row();
        assert.equal(repeat.id, old.id);
        assert.equal(repeat.dueAt, "2026-12-28T12:02:00.000Z");
        assert.equal(repeat.identity, endpoint);
        assert.equal(repeat.launch?.selection, b);
        assert.equal(repeat.gatewayUrl, urlHash);
        if (reload) await f.restart();

        const from = f.checked.length;
        if (mode === "manual")
          assert.deepEqual(await f.manual(), { result: "unverified", waiting: "auth" });
        else await f.due();
        assert.ok(
          f.checked.slice(from).some((c) => c.at === "delivery"),
          "the due row was actually tried",
        );
        assert.deepEqual(f.sent, []);
        const held = await f.row();
        assert.equal(held.id, old.id);
        assert.equal(held.state, "pending");
        assert.equal(held.identity, endpoint);
        assert.equal(held.gatewayUrl, urlHash);
        assert.equal(repeat.stopSelection, undefined);
        assert.equal(held.stopSelection, undefined);
        if (mode === "manual") assert.deepEqual(held, repeat);
        else {
          assert.equal(held.waiting, "auth");
          assert.equal(held.dueAt, new Date(+f.state.clock + 15 * 60_000).toISOString());
        }
      }
});

test("a repeated stop keeps the historical native proof and can establish a previously missing native binding", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const mode of ["manual", "auto"] as const)
      for (const bound of [true, false]) {
        const f = await fixture(t, cli, "cli_login");
        const id = nativeIdentity(cli, "A");
        await legacyRow(f, cli, bound ? id : undefined);
        await f.restart();
        await f.open();
        const before = await f.row();
        assert.equal(before.stopSelection, undefined);
        await f.stop(2);
        const repeat = await f.row();
        assert.equal(repeat.id, before.id);
        assert.equal(repeat.dueAt, "2026-12-28T12:02:00.000Z");
        assert.equal(repeat.identity, id);
        assert.match(repeat.launch?.selection ?? "", /^[a-f0-9]{64}$/);
        assert.equal(repeat.stopSelection, bound ? undefined : repeat.launch?.selection);
        await f.restart();
        if (mode === "manual") assert.deepEqual(await f.manual(), { result: "sent" });
        else await f.due();
        assert.deepEqual(f.sent, ["agent"]);
        assert.equal((await f.row()).id, before.id);
        assert.equal((await f.row()).state, "sent");
      }
});

test("a failed last native read delays a pinless added login without saving the first read's identity or launch", async (t) => {
  for (const cli of ["claude", "codex"] as const) {
    const f = await fixture(t, cli, "cli_login");
    await legacyRow(f, cli);
    await f.restart();
    const currentUser = "first-read-only";
    await f.open({ USER: currentUser });
    const before = await f.row();
    assert.equal(before.identity, undefined);
    assert.equal(before.stopSelection, undefined);
    assert.equal(before.launch?.env.USER, undefined);
    f.state.afterTail = () => {
      f.state.failNative = true;
    };
    const mark = f.checked.length;
    await f.due();
    const reads = f.checked.slice(mark).filter((c) => c.at === "delivery");
    assert.deepEqual(
      reads.map((c) => c.mode),
      ["usage", "identity"],
    );
    assert.equal(reads[0]!.identity, nativeIdentity(cli, "A"));
    assert.equal(reads[0]!.launchUser, currentUser);
    assert.equal(reads[1]!.identity, undefined);
    assert.equal(reads[1]!.auth, "unknown");
    assert.deepEqual(f.sent, []);
    const after = await f.row();
    assert.deepEqual(after, {
      ...before,
      waiting: "auth",
      dueAt: new Date(+f.state.clock + 15 * 60_000).toISOString(),
    });
  }
});

test("another login in the same folder during the last checks cancels only what the stop had identified", async (t) => {
  for (const cli of ["claude", "codex"] as const)
    for (const bound of [true, false])
      for (const mode of ["manual", "auto"] as const) {
        const f = await fixture(t, cli, "cli_login");
        await legacyRow(f, cli, bound ? nativeIdentity(cli, "A") : undefined);
        await f.restart();
        const before = await f.row();
        f.state.afterTail = async () => {
          f.state.signedIn = "B";
          await writeFile(join(f.a, "auth.json"), await readFile(join(f.b, "auth.json")));
        };
        const canceled = { result: "canceled", reason: "account_changed" };
        if (mode === "manual")
          assert.deepEqual(
            await f.manual(),
            bound ? canceled : { result: "unverified", waiting: "auth" },
          );
        else await f.due();
        assert.deepEqual(
          f.checked.filter((c) => c.at === "delivery").map((c) => [c.mode, c.identity]),
          [
            ["usage", nativeIdentity(cli, "A")],
            ["identity", nativeIdentity(cli, "B")],
          ],
        );
        assert.deepEqual(f.sent, []);
        const held =
          mode === "manual"
            ? before
            : {
                ...before,
                waiting: "auth",
                dueAt: new Date(+f.state.clock + 15 * 60_000).toISOString(),
              };
        assert.deepEqual(await f.rows(), bound ? [] : [held]);
      }
});

for (const [source, closed] of [
  ["oauth_token", false],
  ["api_key", false],
  ["oauth_token", true],
] as const) {
  test(`a workspace writer resumes a verified Claude ${source} without snapshot access${closed ? " after its session reopens" : ""}`, async (t) => {
    const f = await fixture(t, "claude", source);
    if (source === "api_key") f.state.url = gateway;
    await f.open();
    await f.stop();
    assert.ok((await f.row()).identity);
    const permissions = ["workspace.read", "workspace.write"];
    const refused = Object.assign(new Error("refused"), {
      code: "access_denied",
      requestId: "req",
      userMessage: "refused",
    });
    const asked: string[] = [],
      delivered: unknown[] = [];
    const raw = rawPaseo(
      {
        agent: (id) =>
          id === f.agent.id ? { agent: { ...f.agent, workspaceId: "w1" }, project: null } : null,
        access: () => ({ currentAccount: { permissions } }),
        config: () => {
          throw refused;
        },
        providers: () => {
          throw refused;
        },
        workspace: () => ({ background: false }),
        tail: async () => {
          if (f.agent.status === "closed") {
            f.agent.status = "idle";
            await f.open();
          }
          return { entries: [], error: null };
        },
        send: (id) => {
          delivered.push(id);
        },
      },
      (request) => {
        asked.push(request);
      },
    );
    const caller = callerPaseo(
      createPaseoBinder(),
      { paseo: raw, account: { permissions } },
      f.paseo,
    );
    const serviceFrom = f.serviceAsked.length;
    f.state.exists = false;
    assert.deepEqual(await f.manual(caller), { result: "unverified", waiting: "auth" });
    assert.deepEqual(delivered, []);
    assert.ok(asked.includes("access") && asked.includes("agent agent"));
    assert.ok(f.serviceAsked.slice(serviceFrom).includes("providers"));
    f.state.exists = true;
    if (closed) f.agent.status = "closed";
    const from = f.checked.length,
      callerFrom = asked.length,
      positiveServiceFrom = f.serviceAsked.length;
    assert.deepEqual(await f.manual(caller), { result: "sent" });
    assert.deepEqual(
      f.checked.slice(from).map((r) => r.mode),
      closed ? ["usage", "usage", "identity"] : ["usage", "identity"],
    );
    assert.deepEqual(delivered, [f.agent.id]);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.probed, []);
    const positive = asked.slice(callerFrom);
    for (const op of ["access", "agent agent", "workspace w1", "tail agent", "send agent"]) {
      assert.ok(positive.includes(op), op);
    }
    assert.ok(f.serviceAsked.slice(positiveServiceFrom).includes("providers"));
    assert.ok(!asked.includes("providers") && !asked.includes("config"));
    assert.deepEqual(
      f.serviceAsked
        .slice(serviceFrom)
        .filter((op) => ["agent", "background", "tail", "send", "labels"].includes(op)),
      [],
    );

    assert.equal(
      (await f.paseo.providers()).entries.find((e) => e.provider === "work")?.label,
      privateLabel,
    );
    assert.deepEqual(await f.paseo.labels(), new Map([["work", privateLabel]]));
    await assert.rejects(discoverProviders(caller), (e) => e === refused);
    if (source === "api_key") {
      const selection = { id: "work", cli: "claude" } as const;
      assert.deepEqual(await discoverGateway(f.paseo, selection), { url: gateway });
      const before = asked.length;
      assert.deepEqual(await discoverGateway(caller, selection), { url: null });
      assert.deepEqual(asked.slice(before), ["providers"]);
    }
    const before = asked.length;
    assert.deepEqual(await caller.labels(), new Map());
    assert.deepEqual(asked.slice(before), ["providers"]);
  });
}
