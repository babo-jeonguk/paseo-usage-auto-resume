import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { continuePrompt } from "./continue-prompt";
import {
  DEFAULT_PROVIDER_SETTINGS,
  DEFAULT_RESUME_SETTINGS,
  type ProviderSettings,
  type ResumeSettings,
  type TrustedGateways,
} from "../../shared/settings";
import { createGatewayTrust } from "../accounts/gateway-trust";
import { createHistoryStore } from "./history";
import type { SendResult } from "../paseo/paseo";
import type { AgentTimelineEntry, PaseoAgent } from "../paseo/paseo-types";
import type { SubscriptionCheck } from "../accounts/quota";
import { createReservationDelivery } from "./reservation-delivery";
import { createSessionFreshness } from "../session/session-freshness";
import type { ResumeJob } from "./reservation-row";
import { createJobStore } from "./store";
import { edited } from "./test-pins";
import { routeFingerprint } from "../session/session-launch";
import { createStoredReservations } from "./stored-reservations";
import { scriptedPaseo, unreadable, type PaseoScript } from "../paseo/test-paseo";

const AT = new Date("2026-10-06T03:00:00.000Z");
const BASE = "2026-10-06T01:00:00.000Z",
  STOPPED = "2026-10-06T01:30:00.000Z",
  NEWER = "2026-10-06T02:00:00.000Z";
const SOON = "2026-10-06T04:00:00.000Z",
  LATER = "2026-10-06T05:00:00.000Z";
const CLOSED = () => new Error("Daemon client closed");

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: AT.toISOString(),
  baseline: BASE,
  stoppedAt: STOPPED,
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});
const agent = (fields: Record<string, unknown> = {}): PaseoAgent =>
  ({
    id: "a1",
    provider: "codex",
    title: "Fix CI",
    status: "idle",
    archivedAt: null,
    lastUserMessageAt: BASE,
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    labels: {},
    ...fields,
  }) as unknown as PaseoAgent;
const session = (sessionId: string, fields: Record<string, unknown> = {}) =>
  agent({ runtimeInfo: { sessionId }, ...fields });
const provider = (fields: Partial<ProviderSettings> = {}): ProviderSettings => ({
  ...DEFAULT_PROVIDER_SETTINGS,
  resumeBackground: true,
  ...fields,
});
const labs = (fields: Partial<ResumeSettings> = {}): ResumeSettings => ({
  ...DEFAULT_RESUME_SETTINGS,
  overloadRetry: true,
  ...fields,
});
const check = (fields: Partial<SubscriptionCheck> = {}): SubscriptionCheck => ({
  auth: "subscription",
  status: "ready",
  ...fields,
});
const usedUp = check({ status: "limited", windows: [{ id: "w", usedPct: 100, resetAt: LATER }] });

type Step<T> = T | (() => T | Promise<T>);
interface World {
  provider?: Step<ProviderSettings | null>;
  resume?: Step<ResumeSettings | null>;
  agents?: PaseoScript["agent"];
  background?: Step<boolean>;
  usage?: Step<SubscriptionCheck>;
  tail?: Step<Array<{ item: AgentTimelineItem; timestamp: string }>>;
  send?: Step<SendResult>;
}
const take = async <T>(step: Step<T>): Promise<T> =>
  typeof step === "function" ? await (step as () => T | Promise<T>)() : step;

async function world(t: TestContext, row: ResumeJob, script: World = {}) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-delivery-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const trace: string[] = [];
  const asked: Array<{ mode: "identity" | "usage"; trustedGateways?: TrustedGateways }> = [];
  const sent: string[] = [];
  const store = createJobStore(join(dir, "jobs.json"), () => {
    trace.push("jobs");
  });
  const history = createHistoryStore({
    path: join(dir, "history.json"),
    now: () => AT,
    onChange: () => {
      trace.push("history");
    },
  });
  await store.update("a1", () => row);
  trace.length = 0;
  const paseo = scriptedPaseo(
    {
      configuration: [
        { config: { providers: { mine: { extends: "codex" }, other: { extends: "acp" } } } },
      ],
      agent: script.agents ?? [agent()],
      isBackground: [script.background ?? false],
      tail: [
        async () =>
          (await take(script.tail ?? [])).map(
            (entry, seqStart) => ({ ...entry, seqStart }) as AgentTimelineEntry,
          ),
      ],
      sendContinue: [
        async (_agentId, text) => {
          const result = await take<SendResult>(script.send ?? { sent: true });
          if (result.sent) sent.push(text);
          return result;
        },
      ],
    },
    (call) => {
      trace.push(call);
    },
  );
  const sessions = createSessionFreshness();
  const rows = createStoredReservations({ store, history, now: () => AT, random: () => 0 });
  const queued: typeof rows = {
    ...rows,
    finish: async (ticket, end) => {
      finishing?.(end);
      return rows.finish(ticket, end);
    },
  };
  let finishing: ((end: Parameters<typeof rows.finish>[1]) => void) | undefined;
  const trust = createGatewayTrust(async () => {
    trace.push("provider");
    const settings = await take(script.provider === undefined ? provider() : script.provider);
    trust.observe(settings);
    return settings;
  });
  const delivery = createReservationDelivery({
    rows: queued,
    sessions,
    trust,
    readChoice: async (provider) => {
      const read = await trust.read(provider);
      return read && { ...read, current: () => true };
    },
    readResumeSettings: async () => {
      trace.push("resume");
      return take(script.resume === undefined ? labs() : script.resume);
    },
    readSubscription: async ({ mode = "usage", trustedGateways }) => {
      trace.push("usage");
      asked.push({ mode, trustedGateways });
      return take(script.usage ?? check());
    },
  });
  return {
    trace,
    sent,
    store,
    sessions,
    rows,
    asked,
    trust,
    onFinish: (run: NonNullable<typeof finishing>) => {
      finishing = run;
    },
    attempt: (mode: "auto" | "manual") =>
      mode === "auto"
        ? delivery.attempt(row, paseo, AT, "auto")
        : delivery.attempt(row, paseo, AT, "manual"),
    row: async () => (await store.list())[0] ?? null,
    titles: async () => (await history.list()).map((entry) => entry.title),
    results: async () =>
      (await history.list()).map(
        (entry) =>
          `${entry.outcome}${entry.reason ? `/${entry.reason}` : ""}${entry.trigger ? ` (${entry.trigger})` : ""}`,
      ),
  };
}
const plain = <T>(value: T) => JSON.parse(JSON.stringify(value)) as T;
const CLAIM = ["jobs", "resume", "send", "jobs", "history"];

test("an attempt reads everything once, checks what can change again after usage, and claims before sending", async (t) => {
  for (const mode of ["auto", "manual"] as const) {
    const overload = await world(t, job({ kind: "overload", overloadStep: 1 }), {
      provider: provider({ resumeBackground: false }),
    });
    assert.deepEqual(await overload.attempt(mode), { result: "sent" });
    assert.deepEqual(overload.trace, [
      "resume",
      "provider",
      "cli",
      "agent",
      "background",
      "usage",
      "tail",
      "agent",
      "provider",
      "background",
      "resume",
      ...CLAIM,
    ]);
    assert.deepEqual(await overload.results(), [
      mode === "manual" ? "continued (manual)" : "continued",
    ]);
    assert.equal((await overload.row())!.state, "sent");
  }
  const limit = await world(t, job({ stoppedAt: undefined }));
  assert.deepEqual(await limit.attempt("auto"), { result: "sent" });
  assert.deepEqual(limit.trace, [
    "provider",
    "cli",
    "agent",
    "usage",
    "agent",
    "provider",
    ...CLAIM,
  ]);
});

test("each check before usage stops the attempt where it is, in the table's order", async (t) => {
  const off = provider({ resumeBackground: false });
  const sub = { labels: { "paseo.parent-agent-id": "p1" } };
  const done = ["jobs", "history"];
  const first = ["provider", "cli", "agent"];
  const cases: Array<
    [name: string, row: Partial<ResumeJob>, script: World, trace: string[], reason: string | null]
  > = [
    ["Labs unreadable", { kind: "overload" }, { resume: null }, ["resume"], null],
    [
      "Labs off",
      { kind: "overload" },
      { resume: labs({ overloadRetry: false }) },
      ["resume", ...done],
      "overload_off",
    ],
    ["settings unreadable", {}, { provider: null }, ["provider"], null],
    [
      "provider off",
      {},
      { provider: provider({ disabledProviders: ["codex"] }) },
      ["provider", ...done],
      "provider_off",
    ],
    ["unsupported CLI", { provider: "other" }, {}, ["provider", "cli", ...done], "unsupported_cli"],
    [
      "subagent before background",
      { background: true },
      { provider: off, agents: [agent({ ...sub, archivedAt: NEWER })] },
      [...first, ...done],
      "subagent",
    ],
    [
      "stored background, agent gone",
      { background: true },
      { provider: off, agents: [null] },
      [...first, ...done],
      "background_off",
    ],
    [
      "live background",
      { background: false },
      { provider: off, background: true },
      [...first, "background", ...done],
      "background_off",
    ],
    [
      "agent gone, no workspace to read",
      {},
      { provider: off, agents: [null] },
      [...first, ...done],
      "agent_missing",
    ],
    [
      "archived",
      {},
      { agents: [agent({ status: "running", archivedAt: NEWER })] },
      [...first, ...done],
      "archived",
    ],
    [
      "other provider",
      {},
      { agents: [agent({ provider: "claude" })] },
      [...first, ...done],
      "provider_changed",
    ],
    [
      "other model",
      { model: "m1" },
      { agents: [agent({ model: "m2" })] },
      [...first, ...done],
      "model_changed",
    ],
    [
      "new message",
      {},
      { agents: [agent({ lastUserMessageAt: NEWER })] },
      [...first, ...done],
      "new_message",
    ],
    [
      "starting",
      {},
      { agents: [agent({ status: "initializing", pendingPermissions: [{}] })] },
      [...first, ...done],
      "agent_busy",
    ],
    [
      "permission",
      {},
      { agents: [agent({ status: "running", pendingPermissions: [{}] })] },
      [...first, ...done],
      "permission",
    ],
  ];
  for (const [name, fields, script, trace, reason] of cases) {
    for (const mode of ["auto", "manual"] as const) {
      const w = await world(t, job(fields), script);
      assert.deepEqual(
        await w.attempt(mode),
        reason ? { result: "canceled", reason } : { result: "unavailable" },
        name,
      );
      assert.deepEqual(w.trace, trace, name);
      assert.equal((await w.row()) === null, reason !== null, name);
      assert.deepEqual(
        await w.results(),
        reason ? [`canceled/${reason}${mode === "manual" ? " (manual)" : ""}`] : [],
        name,
      );
    }
  }
});

test("a running turn holds the continue without reading usage, even for a reservation turned off", async (t) => {
  for (const mode of ["auto", "manual"] as const) {
    const w = await world(t, job({ enabled: false }), { agents: [agent({ status: "running" })] });
    assert.deepEqual(await w.attempt(mode), { result: "busy" });
    assert.deepEqual(w.trace, ["provider", "cli", "agent"]);
  }
});

test("only the tick skips a reservation that is turned off, unless it was turned on again meanwhile", async (t) => {
  const skipped = await world(t, job({ enabled: false }));
  assert.deepEqual(await skipped.attempt("auto"), { result: "skipped" });
  assert.deepEqual(await skipped.results(), ["skipped"]);
  const back = await world(t, job({ enabled: false }), {
    agents: [
      async () => {
        await back.store.update("a1", edited({ enabled: true }));
        return agent();
      },
    ],
  });
  assert.deepEqual(await back.attempt("auto"), { result: "changed" });
  assert.equal((await back.row())!.enabled, true);
  const manual = await world(t, job({ enabled: false }));
  assert.deepEqual(await manual.attempt("manual"), { result: "sent" });
});

test("API billing outranks a changed account, which outranks usage; a continue is held, not judged, otherwise", async (t) => {
  const cases: Array<
    [
      mode: "auto" | "manual",
      row: Partial<ResumeJob>,
      usage: SubscriptionCheck,
      result: object,
      after: Partial<ResumeJob> | null,
    ]
  > = [
    [
      "auto",
      { identity: "A" },
      check({ auth: "api", identity: "B" }),
      { result: "canceled", reason: "api_route" },
      null,
    ],
    [
      "manual",
      { identity: "A" },
      { ...usedUp, identity: "B" },
      { result: "canceled", reason: "account_changed" },
      null,
    ],
    ["manual", { identity: "A" }, check(), { result: "unverified", waiting: "usage" }, {}],
    [
      "auto",
      { identity: "A" },
      check(),
      { result: "postponed" },
      { waiting: "usage", dueAt: "2026-10-06T03:15:00.000Z" },
    ],
    ["manual", { enabled: false }, usedUp, { result: "used_up", until: LATER }, {}],
    ["manual", {}, check({ status: "limited" }), { result: "used_up", until: null }, {}],
    [
      "manual",
      {},
      check({ auth: "unknown", status: "unknown" }),
      { result: "unverified", waiting: "auth" },
      {},
    ],
    [
      "auto",
      {},
      usedUp,
      { result: "postponed" },
      { resetAt: LATER, dueAt: "2026-10-06T05:02:00.000Z" },
    ],
    [
      "auto",
      {},
      check({ auth: "unknown", status: "unknown" }),
      { result: "postponed" },
      { waiting: "auth", dueAt: "2026-10-06T03:15:00.000Z" },
    ],
    [
      "auto",
      { resetAt: SOON },
      check(),
      { result: "postponed" },
      { resetAt: SOON, dueAt: "2026-10-06T04:02:00.000Z" },
    ],
  ];
  for (const [mode, fields, usage, result, after] of cases) {
    const w = await world(t, job(fields), { usage });
    const name = JSON.stringify([mode, fields, usage]);
    assert.deepEqual(await w.attempt(mode), result, name);
    assert.ok(!w.trace.includes("tail") && !w.trace.includes("send"), name);
    assert.deepEqual(plain(await w.row()), after && plain(job({ ...fields, ...after })), name);
  }
  const stated = await world(t, job({ resetAt: SOON }));
  assert.deepEqual(await stated.attempt("manual"), { result: "sent" });
});

test("a held Resume now saves the account it newly verified and nothing else", async (t) => {
  const w = await world(t, job({ enabled: false, note: "go on" }), {
    usage: { ...usedUp, identity: "A" },
  });
  await w.attempt("manual");
  assert.deepEqual(
    plain(await w.row()),
    plain(job({ enabled: false, note: "go on", identity: "A" })),
  );
  assert.deepEqual(await w.results(), []);
});

test("a prompt the timeline recorded after the stop cancels only a continue usage lets go", async (t) => {
  const prompt = (timestamp: string) => [
    {
      item: { type: "user_message", text: "hi", clientMessageId: "c1" } as AgentTimelineItem,
      timestamp,
    },
  ];
  const newer = await world(t, job(), { tail: prompt(NEWER) });
  assert.deepEqual(await newer.attempt("auto"), { result: "canceled", reason: "new_message" });
  assert.deepEqual(newer.trace, ["provider", "cli", "agent", "usage", "tail", "jobs", "history"]);
  for (const at of [BASE, STOPPED]) {
    const older = await world(t, job(), { tail: prompt(at) });
    assert.deepEqual(await older.attempt("auto"), { result: "sent" }, at);
  }
});

test("what changed while usage was read is seen before the claim", async (t) => {
  const cases: Array<[script: World, result: object]> = [
    [{ agents: [agent(), null] }, { result: "canceled", reason: "agent_missing" }],
    [{ agents: [agent(), agent({ status: "running" })] }, { result: "busy" }],
    [
      {
        provider: (() => {
          let reads = 0;
          return () => (++reads === 1 ? provider() : null);
        })(),
      },
      { result: "unavailable" },
    ],
    [
      {
        resume: (() => {
          let reads = 0;
          return () => labs({ overloadRetry: ++reads === 1 });
        })(),
      },
      { result: "canceled", reason: "overload_off" },
    ],
  ];
  for (const [script, result] of cases) {
    const w = await world(t, job({ kind: "overload", overloadStep: 1 }), script);
    assert.deepEqual(await w.attempt("manual"), result);
    assert.deepEqual(w.sent, []);
  }
});

test("an early account result is confirmed against the session it was read for, with one read when that has an ID", async (t) => {
  const api = check({ auth: "api" });
  const unbound = await world(t, job(), { usage: api });
  assert.deepEqual(await unbound.attempt("auto"), { result: "canceled", reason: "api_route" });
  assert.deepEqual(unbound.trace, ["provider", "cli", "agent", "usage", "jobs", "history"]);
  const bound = await world(t, job(), { usage: api, agents: [session("s1")] });
  assert.deepEqual(await bound.attempt("auto"), { result: "canceled", reason: "api_route" });
  assert.deepEqual(bound.trace, ["provider", "cli", "agent", "usage", "agent", "jobs", "history"]);

  const gone: NonNullable<World["agents"]> = [
    session("s2"),
    null,
    session("s1", { archivedAt: NEWER }),
    session("s1", { provider: "claude" }),
    unreadable(),
  ];
  for (const later of gone) {
    for (const [mode, usage] of [
      ["auto", api],
      ["auto", usedUp],
      ["manual", { ...usedUp, identity: "A" }],
    ] as const) {
      const w = await world(t, job(), { usage, agents: [session("s1"), later] });
      assert.deepEqual(await w.attempt(mode), { result: "changed" });
      assert.deepEqual(w.trace, ["provider", "cli", "agent", "usage", "agent"]);
      assert.deepEqual(plain(await w.row()), plain(job()));
    }
  }
});

test("a session opened or closed while usage is read ends the attempt without a change", async (t) => {
  for (const usage of [check(), usedUp, check({ auth: "api" })]) {
    const w = await world(t, job(), {
      usage: () => {
        w.sessions.closed("a1");
        return usage;
      },
    });
    assert.deepEqual(await w.attempt("auto"), { result: "changed" });
    assert.deepEqual(w.trace, ["provider", "cli", "agent", "usage"]);
  }
  const replaced = await world(t, job(), { agents: [session("s1"), session("s2")] });
  assert.deepEqual(await replaced.attempt("auto"), { result: "changed" });
  assert.equal((await replaced.row())!.state, "pending");
});

test("a session replaced after the claim gives the exact row back, and never a newer claim", async (t) => {
  const row = job({ note: "go on", enabled: false, waiting: "usage" });
  const w = await world(t, row, {
    usage: check({ identity: "A" }),
    resume: () => {
      w.sessions.closed("a1");
      return labs();
    },
  });
  assert.deepEqual(await w.attempt("manual"), { result: "changed" });
  assert.deepEqual(plain(await w.row()), plain(row));
  assert.deepEqual([w.sent, await w.results()], [[], []]);

  const other = await world(t, row, {
    resume: async () => {
      other.sessions.closed("a1");
      await other.store.update("a1", edited({ claimId: "someone else" }));
      return labs();
    },
  });
  assert.deepEqual(await other.attempt("manual"), { result: "changed" });
  assert.equal((await other.row())!.claimId, "someone else");
});

test("the continue carries the note and prompt as they are when the claim is won", async (t) => {
  const custom = await world(t, job(), {
    resume: labs({ continuePrompt: "Go." }),
    agents: [
      agent(),
      async () => {
        await custom.store.update("a1", edited({ note: "just saved" }));
        return agent();
      },
    ],
  });
  await custom.attempt("auto");
  assert.deepEqual(custom.sent, [continuePrompt({ custom: "Go.", note: "just saved" })]);
  const builtin = await world(t, job(), { resume: null });
  assert.deepEqual(await builtin.attempt("auto"), { result: "sent" });
  assert.equal(builtin.sent[0], continuePrompt({ custom: null }));
});

test("a send that fails removes the row and is recorded; one cut by the daemon closing keeps its claim", async (t) => {
  const failed = await world(t, job(), { send: { sent: false, cause: new Error("no route") } });
  assert.deepEqual(await failed.attempt("manual"), { result: "send_failed" });
  assert.equal(await failed.row(), null);
  assert.deepEqual(await failed.results(), ["send_failed (manual)"]);
  const cut = await world(t, job(), { send: () => Promise.reject(CLOSED()) });
  await assert.rejects(cut.attempt("auto"), /Daemon client closed/);
  assert.equal((await cut.row())!.state, "sending");
  assert.deepEqual(await cut.results(), []);
});

test("a continue that went out is never taken for a failed one, whatever becomes of recording it", async (t) => {
  const w = await world(t, job());
  const ends: string[] = [];
  w.onFinish((end) => {
    ends.push(end.kind);
    throw new Error("disk full");
  });
  await assert.rejects(w.attempt("auto"), /disk full/);
  assert.deepEqual([w.sent.length, ends], [1, ["sent"]]);
  assert.equal(
    (await w.row())!.state,
    "sending",
    "the next start drops it instead of sending again",
  );
  assert.deepEqual(await w.results(), []);
});

test("two attempts at one reservation send one continue", async (t) => {
  const w = await world(t, job());
  const results = await Promise.all([w.attempt("auto"), w.attempt("manual")]);
  assert.equal(w.sent.length, 1);
  assert.equal(results.filter((entry) => entry.result === "sent").length, 1);
  assert.equal((await w.results()).length, 1);
});

test("an unreadable agent and a closed connection reach the caller as they are, and change nothing", async (t) => {
  const cause = new Error("agent file is busy");
  for (const [script, error] of [
    [{ agents: [unreadable(cause)] }, cause],
    [{ agents: [agent(), unreadable(cause)] }, cause],
    [{ agents: [() => Promise.reject(CLOSED())] }, /Daemon client closed/],
    [{ tail: () => Promise.reject(CLOSED()) }, /Daemon client closed/],
    [{ usage: () => Promise.reject(CLOSED()) }, /Daemon client closed/],
    [
      { usage: usedUp, agents: [session("s1"), () => Promise.reject(CLOSED())] },
      /Daemon client closed/,
    ],
  ] as Array<[World, Error | RegExp]>) {
    const w = await world(t, job(), script);
    await assert.rejects(
      w.attempt("auto"),
      error instanceof RegExp ? error : (thrown) => thrown === error,
    );
    assert.deepEqual(plain(await w.row()), plain(job()));
  }
});

const trustedGateways: TrustedGateways = {
  codex: { cli: "codex", urls: ["https://gateway.example"] },
};
const gateway = (route: string, fields: Partial<SubscriptionCheck> = {}) =>
  check({ identity: route, gateway: route, ...fields });
const unproven = (route: string): SubscriptionCheck => ({
  auth: "unknown",
  status: "unknown",
  gateway: route,
});

test("a trusted gateway's route is checked again just before the claim", async (t) => {
  const cases: Array<[string, SubscriptionCheck, object, object]> = [
    [
      "the same route",
      gateway("route-a", { status: "unknown" }),
      { result: "sent" },
      { result: "sent" },
    ],
    [
      "trust removed, or an untrusted route",
      { auth: "api", status: "unknown" },
      { result: "canceled", reason: "api_route" },
      { result: "canceled", reason: "api_route" },
    ],
    [
      "another trusted route",
      gateway("route-b"),
      { result: "canceled", reason: "account_changed" },
      { result: "canceled", reason: "account_changed" },
    ],
    [
      "another trusted route configured under an open session",
      unproven("route-b"),
      { result: "canceled", reason: "account_changed" },
      { result: "canceled", reason: "account_changed" },
    ],
    [
      "a login",
      check({ identity: "account-a", status: "unknown" }),
      { result: "canceled", reason: "account_changed" },
      { result: "canceled", reason: "account_changed" },
    ],
    [
      "a session that no longer proves it",
      unproven("route-a"),
      { result: "postponed" },
      { result: "unverified", waiting: "auth" },
    ],
    [
      "an unreadable configuration",
      { auth: "unknown", status: "unknown" },
      { result: "postponed" },
      { result: "unverified", waiting: "auth" },
    ],
  ];
  for (const [label, second, auto, manual] of cases)
    for (const mode of ["auto", "manual"] as const) {
      let checks = 0;
      const row = job({ identity: "route-a" });
      const w = await world(t, row, {
        provider: provider({ trustedGateways }),
        usage: () => (++checks === 1 ? gateway("route-a") : second),
      });
      const outcome = await w.attempt(mode);
      assert.deepEqual(outcome, mode === "auto" ? auto : manual, `${label} (${mode})`);
      assert.equal(w.sent.length, outcome.result === "sent" ? 1 : 0, label);
      assert.deepEqual(
        w.asked,
        [
          { mode: "usage", trustedGateways },
          { mode: "identity", trustedGateways },
        ],
        label,
      );
      if (outcome.result === "unverified")
        assert.deepEqual(plain(await w.row()), plain(row), "nothing is decided");
      if (outcome.result === "postponed")
        assert.deepEqual(
          plain(await w.row()),
          plain({ ...row, dueAt: "2026-10-06T03:15:00.000Z", waiting: "auth" }),
          "only the next check is stored",
        );
    }
});

test("an unavailable final identity postpones a staged overload without spending its limit retries", async (t) => {
  const row = job({
    identity: "route-a",
    kind: "overload",
    overloadStep: 2,
    attempts: 4,
    retries: 2,
    userChosenTime: true,
    note: "keep",
  });
  let calls = 0;
  const w = await world(t, row, {
    provider: provider({ trustedGateways }),
    usage: () => (++calls === 1 ? gateway("route-a") : { auth: "unknown", status: "unknown" }),
  });
  assert.deepEqual(await w.attempt("auto"), { result: "postponed" });
  assert.deepEqual(
    w.asked.map((c) => c.mode),
    ["usage", "identity"],
  );
  assert.deepEqual(w.sent, []);
  assert.deepEqual(await w.results(), []);
  assert.deepEqual(
    plain(await w.row()),
    plain({
      ...row,
      userChosenTime: undefined,
      waiting: "auth",
      dueAt: "2026-10-06T03:15:00.000Z",
    }),
  );
});

test("a provider turned off during the identity check before the claim cancels as that, whatever the check found", async (t) => {
  for (const second of [gateway("route-a"), gateway("route-b"), unproven("route-a")])
    for (const mode of ["auto", "manual"] as const) {
      let calls = 0,
        settings = provider({ trustedGateways });
      const w = await world(t, job({ identity: "route-a" }), {
        provider: () => settings,
        usage: () => {
          if (++calls === 1) return gateway("route-a");
          settings = { ...settings, disabledProviders: ["codex"] };
          return second;
        },
      });
      assert.deepEqual(await w.attempt(mode), { result: "canceled", reason: "provider_off" });
      assert.deepEqual([calls, w.sent, await w.row()], [2, [], null]);
      assert.deepEqual(await w.results(), [
        mode === "manual" ? "canceled/provider_off (manual)" : "canceled/provider_off",
      ]);
    }
});

test("a provider that is off cancels without a title before the agent is read, and with its title after", async (t) => {
  for (const mode of ["auto", "manual"] as const)
    for (const [offAt, title] of [
      [1, null],
      [2, "Fix CI"],
    ] as const) {
      let reads = 0;
      const w = await world(t, job(), {
        agents: [agent({ title: "Fix CI" })],
        provider: () => provider({ disabledProviders: ++reads >= offAt ? ["codex"] : [] }),
      });
      assert.deepEqual(await w.attempt(mode), { result: "canceled", reason: "provider_off" });
      assert.deepEqual([reads, await w.titles()], [offAt, [title]]);
    }
});

test("a connection that closes during the identity check before the claim ends the attempt and decides nothing", async (t) => {
  for (const mode of ["auto", "manual"] as const) {
    let calls = 0;
    const row = job({ identity: "route-a" });
    const w = await world(t, row, {
      provider: provider({ trustedGateways }),
      usage: () => (++calls === 1 ? gateway("route-a") : Promise.reject(CLOSED())),
    });
    await assert.rejects(w.attempt(mode), /Daemon client closed/);
    assert.deepEqual(
      [calls, w.sent, plain(await w.row()), await w.results()],
      [2, [], plain(row), []],
    );
  }
});

test("a gateway route its stop never verified is held, and never learned from a later check", async (t) => {
  for (const usage of [
    gateway("route-b"),
    gateway("route-b", { status: "limited", windows: [{ id: "w", usedPct: 100, resetAt: LATER }] }),
    unproven("route-b"),
  ])
    for (const mode of ["auto", "manual"] as const) {
      const w = await world(t, job(), { provider: provider({ trustedGateways }), usage });
      w.sessions.opened({
        agentId: "a1",
        provider: "codex",
        purpose: "interactive",
        env: { CODEX_HOME: "/later" },
      });
      assert.deepEqual(
        await w.attempt(mode),
        mode === "auto" ? { result: "postponed" } : { result: "unverified", waiting: "auth" },
      );
      const row = await w.row();
      assert.deepEqual(
        [row?.state, row?.identity, row?.launch],
        ["pending", undefined, undefined],
        JSON.stringify(usage),
      );
      assert.deepEqual(w.sent, []);
    }
});

test("a reservation bound to an account or a gateway is canceled once the other would be used", async (t) => {
  const cases: Array<[string, SubscriptionCheck]> = [
    ["account-a", gateway("route-a")],
    ["account-a", unproven("route-a")],
    ["route-a", check({ identity: "account-a" })],
  ];
  for (const [identity, usage] of cases) {
    const w = await world(t, job({ identity }), { provider: provider({ trustedGateways }), usage });
    assert.deepEqual(
      await w.attempt("auto"),
      { result: "canceled", reason: "account_changed" },
      identity,
    );
  }
});

test("a normal login still binds a reservation whose stop could not verify it", async (t) => {
  const w = await world(t, job(), { usage: check({ identity: "account-a" }) });
  assert.deepEqual(await w.attempt("auto"), { result: "sent" });
  assert.equal((await w.row())!.identity, "account-a");
});

test("settings that fail to read after a gateway claim stop the send and give the row back", async (t) => {
  let claimed = false;
  const row = job({ identity: "route-a" });
  const w = await world(t, row, {
    provider: () => {
      if (claimed) throw new Error("settings are busy");
      return provider({ trustedGateways });
    },
    usage: gateway("route-a"),
    resume: () => {
      claimed = true;
      return labs();
    },
  });
  assert.deepEqual(await w.attempt("auto"), { result: "changed" });
  assert.deepEqual([w.sent, plain(await w.row())], [[], plain(row)]);
});

test("a continue given up after the claim cancels its reservation only if it knows its gateway's address and trust is gone", async (t) => {
  const bound = {
    cli: "codex" as const,
    identity: "route-a",
    gatewayUrl: routeFingerprint("https://gateway.example"),
  };
  const cases: Array<
    [label: string, row: Partial<ResumeJob>, final: ProviderSettings | null, result: object]
  > = [
    ["unreadable, no address", { identity: "route-a" }, null, { result: "changed" }],
    ["unreadable", bound, null, { result: "changed" }],
    ["removed, no address", { identity: "route-a" }, provider(), { result: "changed" }],
    ["removed", bound, provider(), { result: "canceled", reason: "api_route" }],
  ];
  for (const [name, fields, final, result] of cases)
    for (const mode of ["auto", "manual"] as const) {
      const label = `${name} (${mode})`;
      let settings: ProviderSettings | null = provider({ trustedGateways });
      const w = await world(t, job(fields), {
        provider: () => settings,
        usage: gateway("route-a"),
        resume: () => {
          settings = final;
          return labs();
        },
      });
      assert.deepEqual(await w.attempt(mode), result, label);
      assert.deepEqual(w.sent, [], label);
      assert.deepEqual(plain(await w.row()), "reason" in result ? null : plain(job(fields)), label);
    }
});

test("a gateway's reservation goes when its trust does, also when the check meanwhile found no gateway", async (t) => {
  const bound = {
    cli: "codex" as const,
    identity: "route-a",
    gatewayUrl: routeFingerprint("https://gateway.example"),
  };
  const found = {
    nothing: check({ auth: "unknown", status: "unknown" }),
    "a used-up login": { ...usedUp, identity: "route-a" },
  };
  for (const [name, usage] of Object.entries(found))
    for (const mode of ["auto", "manual"] as const) {
      let settings = provider({ trustedGateways });
      const w = await world(t, job(bound), {
        provider: () => settings,
        usage: () => {
          settings = provider();
          w.trust.observe(settings);
          return usage;
        },
      });
      assert.deepEqual(
        await w.attempt(mode),
        { result: "canceled", reason: "api_route" },
        `${name} (${mode})`,
      );
      assert.deepEqual([w.sent, await w.row()], [[], null], `${name} (${mode})`);
    }
});
