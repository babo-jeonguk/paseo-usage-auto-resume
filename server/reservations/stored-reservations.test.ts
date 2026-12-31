import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AccountDenied, callerPaseo, type Account } from "../paseo/access";
import { createPaseoBinder } from "../paseo/paseo-adapter";
import { rawPaseo, scriptedPaseo } from "../paseo/test-paseo";
import { canceled } from "./decisions";
import { createHistoryStore, type HistoryRecord } from "./history";
import { evidenceAtStop, type Plan, type Stop } from "./reservation";
import type { ResumeJob, StoredRow } from "./reservation-row";
import { createJobStore } from "./store";
import { createStoredReservations } from "./stored-reservations";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../../shared/settings";

const NOW = new Date("2026-10-06T00:00:00.000Z");
const T0 = "2026-10-05T23:00:00.000Z",
  T1 = "2026-10-06T01:00:00.000Z",
  T2 = "2026-10-06T02:00:00.000Z";
const DUE = "2026-10-06T05:02:00.000Z",
  LATER = "2026-10-06T09:00:00.000Z";
const yes = () => true,
  no = () => false;

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "A",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: DUE,
  baseline: T1,
  stoppedAt: "2026-10-06T01:30:00.000Z",
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});
const stop = (fields: Partial<Stop> = {}): Stop => ({
  id: "S",
  agentId: "a1",
  provider: "codex",
  plan: { kind: "reset", resetAt: new Date(DUE) } as Plan,
  at: NOW,
  baseline: T1,
  stoppedAt: NOW.toISOString(),
  choice: "automatic",
  evidence: evidenceAtStop(
    { auth: "unknown", status: "unknown" },
    { observed: false },
    undefined,
    undefined,
  ),
  ...fields,
});
const fullPin = ({ id, dueAt }: ResumeJob) => ({ id, dueAt });

async function fixture(
  t: TestContext,
  seed?: ResumeJob,
  options: {
    append?: (record: HistoryRecord) => Promise<void>;
    now?: () => Date;
    queued?: () => void;
    /** Fails a write once its change is decided, before anything is stored. */
    unwritable?: Error;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-rows-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const order: string[] = [];
  const said: string[] = [];
  t.mock.method(console, "log", (message: string) => {
    said.push(message);
  });
  t.mock.method(console, "error", (...message: unknown[]) => {
    said.push(message.join(" "));
  });
  const store = createJobStore(join(dir, "jobs.json"), () => {
    order.push("jobs");
  });
  const kept = createHistoryStore({ path: join(dir, "history.json"), now: () => NOW });
  const history = {
    list: kept.list,
    append: async (record: HistoryRecord) => {
      await options.append?.(record);
      await kept.append(record);
      order.push("history");
    },
  };
  const put = (row: ResumeJob | null) => store.update("a1", () => row);
  if (seed) await put(seed);
  order.length = 0;
  return {
    store,
    put,
    order,
    said,
    rows: createStoredReservations({
      // `queued` runs while a write of these reservations waits, before it may look at the row.
      store: {
        ...store,
        update: (agentId, change) => {
          options.queued?.();
          return store.update(agentId, (row) => {
            const next = change(row);
            if (options.unwritable && next !== undefined) throw options.unwritable;
            return next;
          });
        },
      },
      history,
      now: options.now ?? (() => NOW),
      random: () => 0,
    }),
    row: async () => (await store.list()).find((entry) => entry.agentId === "a1") ?? null,
    results: async () =>
      (await kept.list()).reverse().map(({ id: _id, at: _at, ...entry }) => entry),
  };
}
const present = <T extends object>(value: T | null) =>
  value && (JSON.parse(JSON.stringify(value)) as T);

const T1_TEXT = "2026-10-06T01:00:00Z";
const SETTLED: StoredRow = { state: "settled", agentId: "a1", provider: "codex", through: T0 };
const CHECKED = canceled("model_changed", "model changed");
/** A plan's receipt. The reservation is new when it has the ID the plan proposed. */
const plannedAs = (row: ResumeJob, proposedId = row.id) => ({ row, proposedId });
const off = (...providers: string[]): ProviderSettings => ({
  ...DEFAULT_PROVIDER_SETTINGS,
  disabledProviders: providers,
});
const MANUAL: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, manualProviders: ["codex"] };
const background = (resumeBackground: boolean): ProviderSettings => ({
  ...DEFAULT_PROVIDER_SETTINGS,
  resumeBackground,
});

type Rows = Awaited<ReturnType<typeof fixture>>["rows"];
type Retire = Parameters<Rows["retire"]>[1];
type Act = Retire | ((rows: Rows) => Promise<boolean | void>);
/**
 * What an act that can end a reservation did to the row: "kept" left it as it was, "cleared" removed it without a word.
 * An ending gives its history entry, its log line and the row it left.
 */
async function became(t: TestContext, current: StoredRow | null, act: Act) {
  const f = await fixture(t);
  await f.store.update("a1", () => current);
  f.order.length = 0;
  const before = await f.store.row("a1");
  const answer = await (typeof act === "function" ? act(f.rows) : f.rows.retire("a1", act));
  const left = await f.store.row("a1");
  const results = await f.results();
  if (answer !== undefined) assert.equal(answer, results.length > 0);
  if (results.length) {
    assert.deepEqual(f.order, ["jobs", "history"]);
    assert.equal(results.length, 1);
    return { result: results[0], said: f.said, left };
  }
  assert.deepEqual([results, f.said], [[], []]);
  if (before && !left) return "cleared";
  assert.deepEqual([left, f.order], [before, []]);
  return "kept";
}
const ending = (reason: string, detail: string, fields: object = {}) => ({
  result: {
    agentId: "a1",
    provider: "codex",
    outcome: "canceled",
    reason,
    title: null,
    ...fields,
  },
  said: [`[usage-auto-resume] canceled a1: ${detail}`],
  left: null,
});
type Case = [name: string, current: StoredRow | null, act: Act, becomes: unknown];
async function check(t: TestContext, cases: Case[]) {
  for (const [name, current, act, becomes] of cases)
    assert.deepEqual(await became(t, current, act), becomes, name);
}

test("nothing ends in an empty slot or after a settled stop", async (t) => {
  const requests: Retire[] = [
    { kind: "turnPending", seen: job() },
    { kind: "turnSent", seen: job({ state: "sent" }) },
    { kind: "newer", seen: job(), marker: T2 },
    { kind: "api", provider: "codex", title: null, current: yes },
    { kind: "checked", checked: job(), cancellation: CHECKED },
    { kind: "checkedSkip", checked: job({ enabled: false }), startedAt: T2 },
    { kind: "archived" },
    { kind: "interrupted", id: "A", claimId: undefined },
    { kind: "backgroundOff", id: "A", current: yes },
    { kind: "overloadOff" },
  ];
  const read = { settings: off("codex"), current: yes };
  await check(
    t,
    [null, SETTLED].flatMap((slot): Case[] => [
      ...requests.map((request): Case => [request.kind, slot, request, "kept"]),
      ["listed", slot, (rows) => rows.applyListedChoices([job()], read), "kept"],
      ["planned", slot, (rows) => rows.applyPlannedSettings(plannedAs(job()), read), "kept"],
    ]),
  );
});

test("a finished turn ends the pending reservation it saw, only with its prompt and state", async (t) => {
  const request: Retire = { kind: "turnPending", seen: job() };
  await check(t, [
    [
      "moved meanwhile",
      job({ dueAt: LATER }),
      request,
      ending("turn_finished", "a turn finished before the scheduled continue"),
    ],
    ["an earlier prompt", job({ baseline: T0 }), request, "kept"],
    ["a later prompt", job({ baseline: T2 }), request, "kept"],
    ["another reservation", job({ id: "B" }), request, "kept"],
    ["sent meanwhile", job({ state: "sent" }), request, "kept"],
    ["being sent", job({ state: "sending" }), request, "kept"],
    ["none was seen", job(), { kind: "turnPending", seen: null }, "kept"],
  ]);
});

test("a finished turn clears the sent record it saw without a result, and nothing else", async (t) => {
  const seen = job({ state: "sent" });
  const request: Retire = { kind: "turnSent", seen };
  await check(t, [
    ["the seen record", seen, request, "cleared"],
    ["pending", job(), request, "kept"],
    ["being sent", job({ state: "sending" }), request, "kept"],
    ["another record", job({ state: "sent", id: "B" }), request, "kept"],
    ["another prompt", job({ state: "sent", baseline: T2 }), request, "kept"],
  ]);
});

test("a newer message is compared with the prompt stored now, not with the one it was seen with", async (t) => {
  const request: Retire = { kind: "newer", seen: job(), marker: T2 };
  const ends = ending("new_message", "a newer message reached the agent");
  await check(t, [
    [
      "a later prompt before the message",
      job({ baseline: "2026-10-06T01:30:00.000Z" }),
      request,
      ends,
    ],
    ["no prompt time", job({ baseline: null }), request, ends],
    ["planned for that message", job({ baseline: T2 }), request, "kept"],
    ["planned for a later one", job({ baseline: "2026-10-06T03:00:00.000Z" }), request, "kept"],
    ["another reservation", job({ id: "B", baseline: T0 }), request, "kept"],
    ["being sent", job({ state: "sending", baseline: T0 }), request, "kept"],
    ["sent", job({ state: "sent", baseline: T0 }), request, "kept"],
  ]);
});

test("an API billing stop from a turn ends its seen pending reservation and clears its seen sent record, on its provider only", async (t) => {
  const request: Retire = {
    kind: "api",
    provider: "codex",
    seen: { row: job(), initialMarker: T1 },
    title: "Fix CI",
    current: yes,
  };
  const ends = ending("api_route", "authentication uses API billing", { title: "Fix CI" });
  await check(t, [
    ["the seen row", job(), request, ends],
    ["an earlier prompt", job({ baseline: T0 }), request, ends],
    ["the same prompt time in another spelling", job({ baseline: T1_TEXT }), request, ends],
    ["a later prompt", job({ baseline: T2 }), request, "kept"],
    ["another reservation", job({ id: "B" }), request, "kept"],
    ["sent", job({ state: "sent" }), request, "cleared"],
    ["another sent record", job({ state: "sent", id: "B" }), request, "kept"],
    ["being sent", job({ state: "sending" }), request, "kept"],
    ["another provider", job({ provider: "claude" }), request, "kept"],
    ["another provider, sent", job({ provider: "claude", state: "sent" }), request, "kept"],
    [
      "none was seen",
      job(),
      { ...request, seen: { row: null, initialMarker: null } } as Retire,
      "kept",
    ],
  ]);
});

test("an API billing stop found by the startup scan acts on its provider's row whatever its id", async (t) => {
  const request: Retire = { kind: "api", provider: "codex", title: null, current: yes };
  await check(t, [
    [
      "pending",
      job({ id: "B", baseline: T2 }),
      request,
      ending("api_route", "authentication uses API billing"),
    ],
    ["sent", job({ state: "sent", id: "B" }), request, "cleared"],
    ["being sent", job({ state: "sending" }), request, "kept"],
    ["another provider", job({ provider: "claude" }), request, "kept"],
  ]);
});

test("a due-time cancellation ends only the row it checked, whatever its switch and instructions", async (t) => {
  const request: Retire = { kind: "checked", checked: job(), cancellation: CHECKED };
  const changes: Partial<ResumeJob>[] = [
    { id: "B" },
    { state: "sending" },
    { dueAt: LATER },
    { resetAt: T2 },
    { identity: "x" },
    { stopSelection: "a".repeat(64) },
    { model: "m" },
    { kind: "overload" },
    { overloadStep: 1 },
    { retries: 1 },
    { waiting: "usage" },
    { baseline: T2 },
    { stoppedAt: T2 },
  ];
  await check(t, [
    [
      "only the switch and the instructions changed",
      job({ enabled: false, note: "keep going" }),
      request,
      ending("model_changed", "model changed"),
    ],
    ...changes.map((change): Case => [JSON.stringify(change), job(change), request, "kept"]),
    [
      "another selection",
      job({ stopSelection: "b".repeat(64) }),
      { ...request, checked: job({ stopSelection: "a".repeat(64) }) },
      "kept",
    ],
  ]);
});

test("a skip covers its stop up to the attempt or a later prompt, and needs the row still off", async (t) => {
  const late = "2026-10-06T00:04:00.000Z";
  const skip = (baseline: string): Retire => ({
    kind: "checkedSkip",
    checked: job({ enabled: false, baseline }),
    startedAt: NOW.toISOString(),
  });
  const through = (time: string) => ({
    result: { agentId: "a1", provider: "codex", outcome: "skipped", title: null },
    said: ["[usage-auto-resume] skipped a1: turned off in Auto Resume"],
    left: { state: "settled", agentId: "a1", provider: "codex", through: time },
  });
  const row = (fields: Partial<ResumeJob> = {}) => job({ enabled: false, baseline: T0, ...fields });
  await check(t, [
    ["an earlier prompt", row(), skip(T0), through("2026-10-06T00:00:00.000Z")],
    ["a later prompt", row({ baseline: late }), skip(late), through(late)],
    ["turned on", row({ enabled: true }), skip(T0), "kept"],
    ["waiting for the user", row({ waitingForYou: true }), skip(T0), "kept"],
    ["moved", row({ dueAt: LATER }), skip(T0), "kept"],
    ["replaced", row({ id: "B" }), skip(T0), "kept"],
    ["another prompt", row({ baseline: late }), skip(T0), "kept"],
  ]);
});

test("archiving ends any pending reservation, clears a sent record quietly, and lets a send finish", async (t) => {
  const request: Retire = { kind: "archived" };
  await check(t, [
    ["pending", job({ id: "B" }), request, ending("archived", "agent was archived")],
    ["sent", job({ state: "sent" }), request, "cleared"],
    ["being sent", job({ state: "sending" }), request, "kept"],
  ]);
});

test("recovery ends the send it found, not one that replaced it since", async (t) => {
  const found: Retire = { kind: "interrupted", id: "A", claimId: "c1" };
  const legacy: Retire = { kind: "interrupted", id: "A", claimId: undefined };
  const dropped = {
    result: { agentId: "a1", provider: "codex", outcome: "interrupted", title: null },
    said: ["[usage-auto-resume] dropped interrupted continue for a1"],
    left: null,
  };
  await check(t, [
    ["the found claim", job({ state: "sending", claimId: "c1" }), found, dropped],
    ["another claim", job({ state: "sending", claimId: "c2" }), found, "kept"],
    ["another reservation", job({ state: "sending", claimId: "c1", id: "B" }), found, "kept"],
    ["pending", job(), found, "kept"],
    ["sent", job({ state: "sent" }), found, "kept"],
    ["a claim without an id", job({ state: "sending" }), legacy, dropped],
    ["a claim that has one by now", job({ state: "sending", claimId: "c2" }), legacy, "kept"],
  ]);
});

test("a clean-up ends whatever pending reservation a disabled provider has by then; the check after a plan only its own", async (t) => {
  const ends = ending("provider_off", "automatic resume is turned off for codex");
  const listed =
    (settings: ProviderSettings, seen = job()): Act =>
    (rows) =>
      rows.applyListedChoices([seen], { settings, current: yes });
  const planned: Act = (rows) =>
    rows.applyPlannedSettings(plannedAs(job()), { settings: off("codex"), current: yes });
  await check(t, [
    ["listed", job(), listed(off("codex")), ends],
    ["listed, replaced since", job({ id: "B" }), listed(off("codex")), ends],
    ["listed, switched off by the user", job({ enabled: false }), listed(off("codex")), ends],
    ["listed, sent since", job({ state: "sent" }), listed(off("codex")), "kept"],
    ["listed, being sent by now", job({ state: "sending" }), listed(off("codex")), "kept"],
    [
      "listed, replaced for a provider that is on",
      job({ id: "B", provider: "claude" }),
      listed(off("codex")),
      "kept",
    ],
    [
      "listed, replaced for another provider that is off",
      job({ id: "B", provider: "claude" }),
      listed(off("codex", "claude")),
      ending("provider_off", "automatic resume is turned off for codex", { provider: "claude" }),
    ],
    ["listed as sent", job(), listed(off("codex"), job({ state: "sent" })), "kept"],
    ["another provider is off", job(), listed(off("claude")), "kept"],
    ["Off wins over Manual", job(), listed({ ...off("codex"), manualProviders: ["codex"] }), ends],
    ["planned", job(), planned, ends],
    ["planned, moved since", job({ dueAt: LATER }), planned, ends],
    ["planned, replaced since", job({ id: "B" }), planned, "kept"],
    ["planned, being sent by now", job({ state: "sending" }), planned, "kept"],
  ]);
});

const switches = (row: ResumeJob | null) =>
  row && [row.enabled, !!row.waitingForYou, !!row.underManual];

test("a new reservation is stored under its provider's choice at once, and one planned again keeps its switch", async (t) => {
  const seen = { row: null, initialMarker: T1 };
  for (const [kind, choice, expected] of [
    ["limit", "automatic", [true, false, false]],
    ["limit", "manual", [false, true, true]],
    ["overload", "automatic", [true, false, false]],
    ["overload", "manual", [true, false, true]],
  ] as const) {
    const f = await fixture(t);
    const written = await f.rows.plan(stop({ choice }), kind, { kind: "turn", seen }, yes, null);
    assert.equal(written?.proposedId, "S");
    assert.deepEqual(switches(await f.row()), expected, `${kind}, ${choice}`);
    assert.deepEqual(f.order, ["jobs"]);
  }
  const later: Partial<Stop> = { plan: { kind: "reset", resetAt: new Date(LATER) } };
  for (const [name, row, expected] of [
    ["turned off by the user", job({ enabled: false }), [false, false, false]],
    [
      "an overload retry that becomes a limit resume",
      job({ kind: "overload", overloadStep: 1, underManual: true }),
      [true, false, true],
    ],
  ] as const) {
    const f = await fixture(t, row);
    const written = await f.rows.plan(
      stop({ ...later, choice: "manual" }),
      "limit",
      { kind: "turn", seen: { row, initialMarker: T1 } },
      yes,
      null,
    );
    assert.deepEqual([written?.proposedId, written?.row.id], ["S", "A"], name);
    assert.deepEqual(switches(await f.row()), expected, name);
  }
});

test("a clean-up applies Manual to a listed reservation once, and Automatic turns none on", async (t) => {
  for (const [name, row, manual, line, automatic] of [
    ["on", job(), [false, true, true], ["waiting for you"], [false, true, false]],
    ["off", job({ enabled: false }), [false, false, true], [], [false, false, false]],
    ["overload", job({ kind: "overload" }), [true, false, true], [], [true, false, false]],
    ["turned on since", job({ underManual: true }), [true, false, true], [], [true, false, false]],
  ] as const) {
    const f = await fixture(t, row);
    const apply = async (settings: ProviderSettings) =>
      f.rows.applyListedChoices(await f.store.list(), { settings, current: yes });
    await apply(MANUAL);
    assert.deepEqual(switches(await f.row()), manual, name);
    f.order.length = 0;
    await apply(MANUAL);
    assert.deepEqual(f.order, [], `${name}: applied once`);
    await apply(DEFAULT_PROVIDER_SETTINGS);
    assert.deepEqual(switches(await f.row()), automatic, name);
    assert.deepEqual(
      f.said,
      line.map((said) => `[usage-auto-resume] ${said} a1`),
      name,
    );
    assert.deepEqual(await f.results(), []);
  }
});

test("a clean-up changes the reservation stored when it writes, and queues no write for one it leaves alone", async (t) => {
  let queued = 0;
  const f = await fixture(t, job({ dueAt: LATER, note: "go on" }), { queued: () => queued++ });
  const manual = { settings: MANUAL, current: yes };
  await f.rows.applyListedChoices(
    [job({ underManual: true }), job({ provider: "claude" }), job({ state: "sending" })],
    manual,
  );
  assert.equal(queued, 0);
  await f.rows.applyListedChoices([job()], { ...manual, current: no });
  await f.rows.applyListedChoices([job({ id: "B" })], manual);
  assert.equal(queued, 2);
  assert.deepEqual(switches(await f.row()), [true, false, false]);
  await f.rows.applyListedChoices([job()], manual);
  const stored = (await f.row())!;
  assert.deepEqual([stored.dueAt, stored.note], [LATER, "go on"]);
  assert.deepEqual(switches(stored), [false, true, true]);
});

test("the check after a plan ends it for the first switch that is off, or applies the choice there is now", async (t) => {
  const waiting = job({ enabled: false, waitingForYou: true, underManual: true });
  const cases: [
    string,
    ReturnType<typeof plannedAs>,
    ProviderSettings,
    string | null,
    boolean[] | null,
  ][] = [
    ["both off", plannedAs(job({ background: true })), off("codex"), "provider_off", null],
    [
      "the background switch",
      plannedAs(job({ background: true })),
      background(false),
      "background_off",
      null,
    ],
    ["a foreground agent", plannedAs(job()), background(false), null, [true, false, false]],
    ["to Manual", plannedAs(job()), MANUAL, null, [false, true, true]],
    ["to Automatic, new", plannedAs(waiting), background(true), null, [true, false, false]],
    ["to Automatic, listed", plannedAs(waiting, "S"), background(true), null, [false, true, false]],
    [
      "turned on by the user since",
      plannedAs(job({ underManual: true })),
      MANUAL,
      null,
      [true, false, true],
    ],
  ];
  for (const [name, plan, settings, reason, expected] of cases) {
    const f = await fixture(t, plan.row);
    const ended = await f.rows.applyPlannedSettings(plan, { settings, current: yes });
    assert.equal(ended, reason !== null, name);
    assert.deepEqual(
      (await f.results()).map((entry) => entry.reason),
      reason ? [reason] : [],
      name,
    );
    assert.deepEqual(switches(await f.row()), expected, name);
  }
});

test("a due check goes on unless its provider is off or Manual has yet to hold the resume", async (t) => {
  let queued = 0;
  const f = await fixture(t, job(), { queued: () => queued++ });
  for (const [name, row, settings, trigger] of [
    ["Automatic", job(), DEFAULT_PROVIDER_SETTINGS, undefined],
    ["Resume now under Manual", job(), MANUAL, "manual"],
    ["an overload retry", job({ kind: "overload" }), MANUAL, undefined],
    ["turned on under Manual", job({ underManual: true }), MANUAL, undefined],
    ["turned off by the user", job({ enabled: false }), MANUAL, undefined],
  ] as const)
    assert.equal(f.rows.stopForChoice(row, { settings, current: yes }, trigger, null), null, name);
  assert.equal(queued, 0);

  for (const trigger of ["manual", undefined] as const) {
    const ended = await fixture(t, job());
    assert.deepEqual(
      await ended.rows.stopForChoice(
        job(),
        { settings: off("codex"), current: yes },
        trigger,
        "Fix CI",
      ),
      { result: "canceled", reason: "provider_off" },
    );
    assert.deepEqual(await ended.results(), [
      {
        agentId: "a1",
        provider: "codex",
        outcome: "canceled",
        reason: "provider_off",
        title: "Fix CI",
        ...(trigger && { trigger }),
      },
    ]);
  }
  const moved = job({ dueAt: LATER });
  const g = await fixture(t, moved);
  assert.deepEqual(
    await g.rows.stopForChoice(job(), { settings: off("codex"), current: yes }, "manual", null),
    { result: "changed" },
  );
  assert.deepEqual([present(await g.row()), await g.results()], [present(moved), []]);
});

test("a due check that Manual holds sends nothing, even when its write finds the resume changed", async (t) => {
  const waits = { enabled: false, waitingForYou: true, underManual: true } as const;
  for (const [name, row, current, left] of [
    ["as checked", job(), yes, job(waits)],
    ["moved", job({ dueAt: LATER }), yes, job({ dueAt: LATER, ...waits })],
    ["replaced", job({ id: "B" }), yes, job({ id: "B" })],
    ["the choice changed again", job(), no, job()],
  ] as const) {
    const f = await fixture(t, row);
    assert.deepEqual(
      await f.rows.stopForChoice(job(), { settings: MANUAL, current }, undefined, null),
      { result: "held" },
      name,
    );
    assert.deepEqual([present(await f.row()), await f.results()], [present(left), []], name);
  }
});

test("background resumes turned off end only the named background reservation, unless the latest settings turn them on", async (t) => {
  const planned: Retire = { kind: "backgroundOff", id: "A", current: yes };
  const swept: Retire = { ...planned, settings: background(false) };
  const ends = ending("background_off", "automatic resume is turned off for background agents");
  const cases = [planned, swept].flatMap((request): Case[] => [
    ["the named one", job({ background: true }), request, ends],
    ["another one", job({ background: true, id: "B" }), request, "kept"],
    ["not a background agent", job({ background: false }), request, "kept"],
    ["not known to be one", job(), request, "kept"],
    ["being sent", job({ background: true, state: "sending" }), request, "kept"],
  ]);
  const on: Retire = { ...planned, settings: background(true) };
  await check(t, [...cases, ["turned on again", job({ background: true }), on, "kept"]]);
});

test("turning Labs off ends pending overload retries, even turned-off ones; with an id, only that one", async (t) => {
  const sweep: Retire = { kind: "overloadOff" };
  const named: Retire = { kind: "overloadOff", id: "A" };
  const ends = ending("overload_off", "overload retry turned off", { kind: "overload" });
  const overload = (fields: Partial<ResumeJob> = {}) => job({ kind: "overload", ...fields });
  await check(t, [
    ["a turned-off replacement", overload({ id: "B", enabled: false }), sweep, ends],
    ["a limit", job(), sweep, "kept"],
    ["being sent", overload({ state: "sending" }), sweep, "kept"],
    ["the named one", overload(), named, ends],
    ["not the named one", overload({ id: "B" }), named, "kept"],
  ]);
});

test("two cancellations of the same checked row remove it once and record it once", async (t) => {
  const f = await fixture(t, job());
  const cancellation = {
    ...canceled("model_changed", "model changed"),
    title: "Fix CI",
    trigger: "manual" as const,
  };
  const done = await Promise.all(
    [1, 2].map(() => f.rows.retire("a1", { kind: "checked", checked: job(), cancellation })),
  );
  assert.deepEqual(done, [true, false]);
  assert.equal(await f.row(), null);
  assert.deepEqual(f.order, ["jobs", "history"]);
  assert.deepEqual(f.said, ["[usage-auto-resume] canceled a1: model changed"]);
  assert.deepEqual(await f.results(), [
    {
      agentId: "a1",
      provider: "codex",
      outcome: "canceled",
      reason: "model_changed",
      title: "Fix CI",
      trigger: "manual",
    },
  ]);
});

test("a guard that no longer holds keeps the row, and one lost after the write keeps the result", async (t) => {
  const guarded: [string, (rows: Rows, current: () => boolean) => Promise<boolean>][] = [
    [
      "model_changed",
      (rows, current) =>
        rows.retire("a1", { kind: "checked", checked: job(), cancellation: CHECKED, current }),
    ],
    [
      "api_route",
      (rows, current) =>
        rows.retire("a1", { kind: "api", provider: "codex", title: null, current }),
    ],
    [
      "provider_off",
      (rows, current) =>
        rows.applyPlannedSettings(plannedAs(job()), { settings: off("codex"), current }),
    ],
  ];
  for (const [reason, act] of guarded) {
    const f = await fixture(t, job());
    assert.equal(await act(f.rows, no), false, reason);
    assert.deepEqual([present(await f.row()), f.order, f.said], [present(job()), [], []]);
    const g = await fixture(t, job());
    let asked = 0;
    assert.equal(await act(g.rows, () => ++asked === 1), true, reason);
    assert.deepEqual(
      [await g.row(), (await g.results()).map((entry) => entry.reason)],
      [null, [reason]],
    );
  }
});

test("a slow history write does not hold the reservations, and a failed one is only logged", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, job(), { append: () => held });
  let finished = false;
  const done = f.rows.retire("a1", { kind: "archived" }).then((result) => {
    finished = true;
    return result;
  });
  await t.waitFor(async () => assert.equal(await f.row(), null));
  const next = job({ id: "B", provider: "claude" });
  await f.put(next);
  assert.equal(finished, false);
  release();
  assert.equal(await done, true);
  assert.deepEqual(present(await f.row()), present(next));
  assert.deepEqual(
    (await f.results()).map((entry) => [entry.provider, entry.reason]),
    [["codex", "archived"]],
  );

  const g = await fixture(t, job(), { append: () => Promise.reject(new Error("disk full")) });
  assert.equal(await g.rows.retire("a1", { kind: "archived" }), true);
  assert.equal(await g.row(), null);
  assert.deepEqual(g.said, [
    "[usage-auto-resume] canceled a1: agent was archived",
    "[usage-auto-resume] could not record history Error: disk full",
  ]);
});

test("an ending whose row cannot be written is neither recorded nor logged", async (t) => {
  const busy = new Error("busy");
  const f = await fixture(t, job(), { unwritable: busy });
  await assert.rejects(f.rows.retire("a1", { kind: "archived" }), (error) => error === busy);
  assert.deepEqual([present(await f.row()), await f.results(), f.said], [present(job()), [], []]);
});

test("a plan is stored before the reservation it ends is recorded", async (t) => {
  const f = await fixture(t, job({ provider: "claude" }));
  const planned = await f.rows.plan(stop(), "limit", { kind: "scan" }, yes, "Fix CI");
  assert.equal(planned?.row.id, "S");
  assert.deepEqual(present(await f.row()), present(planned?.row ?? null));
  assert.deepEqual(f.order, ["jobs", "history"]);
  assert.deepEqual(await f.results(), [
    {
      agentId: "a1",
      provider: "claude",
      outcome: "canceled",
      reason: "provider_changed",
      title: "Fix CI",
    },
  ]);
});

test("a plan that gives up removes the row, records why and reports nothing planned", async (t) => {
  const f = await fixture(t, job({ state: "sent", attempts: 99 }));
  assert.equal(await f.rows.plan(stop(), "limit", { kind: "scan" }, yes, null), null);
  assert.equal(await f.row(), null);
  assert.deepEqual(
    (await f.results()).map((entry) => entry.reason),
    ["attempts"],
  );
});

test("a plan that changes nothing, waits, lost its turn or lost its session writes nothing", async (t) => {
  const f = await fixture(t);
  await f.rows.plan(stop(), "limit", { kind: "scan" }, yes, null);
  const first = (await f.row())!;
  f.order.length = 0;
  const seen = { row: first, initialMarker: T1 };
  assert.equal(await f.rows.plan(stop(), "limit", { kind: "turn", seen }, yes, null), null);
  assert.equal(await f.rows.plan(stop(), "overload", { kind: "turn", seen }, yes, null), null);
  assert.equal(
    await f.rows.plan(stop({ baseline: T2 }), "limit", { kind: "scan" }, yes, null),
    null,
  );
  assert.equal(
    await f.rows.plan(
      stop({ baseline: T2 }),
      "limit",
      { kind: "turn", seen: { row: null, initialMarker: T1 } },
      yes,
      null,
    ),
    null,
  );
  assert.equal(
    await f.rows.plan(stop({ baseline: T2 }), "limit", { kind: "turn", seen }, no, null),
    null,
  );
  assert.deepEqual(await f.row(), first);
  assert.deepEqual(f.order, []);
  assert.deepEqual(await f.results(), []);
});

test("a scan plans over a settled stop only for a prompt after the time it covers or for another provider", async (t) => {
  const covered = "2026-10-05T23:50:00.000Z";
  type Rows = ReturnType<typeof createStoredReservations>;
  const giveUp = (kind: "limit" | "overload", plan: Plan) => async (rows: Rows, row: ResumeJob) =>
    (await rows.plan(
      stop({ plan, baseline: T0, stoppedAt: covered }),
      kind,
      { kind: "turn", seen: { row, initialMarker: T0 } },
      yes,
      null,
    )) === null;
  const endings: Array<
    [string, Partial<ResumeJob>, (rows: Rows, row: ResumeJob) => Promise<boolean>]
  > = [
    [
      "skipped",
      { enabled: false },
      (rows, row) => rows.retire("a1", { kind: "checkedSkip", checked: row, startedAt: covered }),
    ],
    ["attempts", { state: "sent", attempts: 23 }, giveUp("limit", { kind: "retry" })],
    ["retries", { state: "sent", attempts: 2, retries: 3 }, giveUp("limit", { kind: "retry" })],
    [
      "overload_retries",
      { state: "sent", attempts: 2, kind: "overload", overloadStep: 3 },
      giveUp("overload", { kind: "retry" }),
    ],
  ];
  const stops: Array<[string, Partial<Stop>, boolean]> = [
    ["the same prompt", { baseline: T0 }, false],
    [
      "a prompt from before that time that shows only later",
      { baseline: "2026-10-05T23:40:00.000Z" },
      false,
    ],
    ["a prompt at that time", { baseline: covered }, false],
    ["no prompt time", { baseline: null }, false],
    ["an unreadable prompt time", { baseline: "yesterday" }, false],
    ["the same prompt on another CLI", { baseline: T0, cli: "claude" }, false],
    ["a prompt between that time and the write", { baseline: "2026-10-05T23:55:00.000Z" }, true],
    ["a prompt after the write", { baseline: T1 }, true],
    ["another provider", { baseline: T0, provider: "claude" }, true],
  ];
  for (const [ending, fields, settle] of endings) {
    for (const [prompt, found, planned] of stops) {
      const name = `${ending}: ${prompt}`;
      const row = job({ baseline: T0, stoppedAt: "2026-10-05T23:30:00.000Z", ...fields });
      const f = await fixture(t, row);
      assert.equal(await settle(f.rows, row), true, name);
      assert.deepEqual(
        (await f.results()).map((entry) => entry.reason ?? entry.outcome),
        [ending],
        name,
      );
      assert.equal(await f.row(), null, name);
      let asked = false;
      const plan = () => {
        asked = true;
        return { kind: "retry" } as const;
      };
      const written = await f.rows.plan(
        { ...stop(found), plan },
        "limit",
        { kind: "scan" },
        yes,
        null,
      );
      assert.equal(written !== null, planned, name);
      assert.equal(asked, planned, name);
      assert.equal((await f.row()) !== null, planned, name);
    }
  }
});

test("a live stop after a settled one starts a new reservation", async (t) => {
  const skipped = job({ enabled: false, attempts: 3, note: "go on" });
  const f = await fixture(t, skipped);
  await f.rows.retire("a1", {
    kind: "checkedSkip",
    checked: skipped,
    startedAt: NOW.toISOString(),
  });
  const written = await f.rows.plan(
    stop(),
    "limit",
    { kind: "turn", seen: { row: null, initialMarker: T1 } },
    yes,
    null,
  );
  assert.deepEqual(
    [written?.row.id, written?.row.enabled, written?.row.attempts, written?.row.note],
    ["S", true, 0, undefined],
  );
});

test("a settled stop holds without its history entry and through later endings", async (t) => {
  const skipped = job({ enabled: false });
  const f = await fixture(t, skipped, { append: () => Promise.reject(new Error("disk full")) });
  assert.equal(
    await f.rows.retire("a1", {
      kind: "checkedSkip",
      checked: skipped,
      startedAt: NOW.toISOString(),
    }),
    true,
  );
  assert.equal(await f.rows.retire("a1", { kind: "archived" }), false);
  assert.equal(
    await f.rows.retire("a1", { kind: "turnSent", seen: job({ state: "sent" }) }),
    false,
  );
  assert.equal(
    await f.rows.plan(stop({ baseline: T0 }), "limit", { kind: "scan" }, yes, null),
    null,
  );
  assert.equal(await f.row(), null);
});

test("turning a reservation on before its skip is written keeps it", async (t) => {
  const skipped = job({ enabled: false });
  const f = await fixture(t, skipped);
  await f.rows.setEnabled("a1", fullPin(skipped), true);
  assert.equal(
    await f.rows.retire("a1", {
      kind: "checkedSkip",
      checked: skipped,
      startedAt: NOW.toISOString(),
    }),
    false,
  );
  assert.equal((await f.row())?.enabled, true);
});

test("an overload is planned as its own bounded retry", async (t) => {
  const f = await fixture(t);
  const planned = await f.rows.plan(
    stop(),
    "overload",
    { kind: "turn", seen: { row: null, initialMarker: T1 } },
    yes,
    null,
  );
  assert.equal(planned?.row.kind, "overload");
  assert.equal(planned?.row.overloadStep, 1);
});

test("a held check saves only what it newly verified, and says when its session was replaced", async (t) => {
  const f = await fixture(t, job({ note: "go on" }));
  assert.equal(await f.rows.verifyHeld(job(), {}, yes), "kept");
  assert.deepEqual(f.order, []);
  assert.equal(await f.rows.verifyHeld(job(), { identity: "me" }, no), "stale");
  assert.deepEqual(f.order, []);
  assert.equal(await f.rows.verifyHeld(job(), { identity: "me" }, yes), "kept");
  assert.deepEqual(present(await f.row()), present(job({ note: "go on", identity: "me" })));
  await f.put(job({ dueAt: LATER }));
  assert.equal(await f.rows.verifyHeld(job(), { identity: "me" }, yes), "kept");
  assert.equal((await f.row())!.identity, undefined);
});

test("a hold moves only the checked row while it is on, and a replaced session is told apart", async (t) => {
  const hold = { renewsAt: new Date(LATER), waiting: "usage" as const, usedUp: true, at: NOW };
  const f = await fixture(t, job());
  assert.equal(await f.rows.postpone(job(), hold, no), "stale");
  let calls = 0;
  assert.equal(await f.rows.postpone(job(), hold, () => ++calls < 2), "stale");
  assert.deepEqual(f.order, []);
  for (const other of [job({ enabled: false }), job({ id: "B" })]) {
    await f.put(other);
    f.order.length = 0;
    assert.equal(await f.rows.postpone(job(), hold, yes), "postponed");
    assert.deepEqual(present(await f.row()), present(other));
    assert.deepEqual(f.order, []);
  }
  await f.put(job());
  assert.equal(await f.rows.postpone(job(), hold, yes), "postponed");
  assert.equal((await f.row())!.resetAt, LATER);
  assert.deepEqual(await f.results(), []);
});

test("only one attempt claims a row, with the note stored at that moment", async (t) => {
  const f = await fixture(t, job({ note: "saved meanwhile", enabled: false }));
  assert.deepEqual(await f.rows.claim(job(), "auto", {}, yes), { result: "changed" });
  assert.deepEqual(await f.rows.claim(job(), "manual", {}, no), { result: "changed" });
  assert.deepEqual(f.order, []);
  const [won, lost] = await Promise.all([
    f.rows.claim(job(), "manual", { identity: "me" }, yes),
    f.rows.claim(job(), "manual", {}, yes),
  ]);
  assert.ok(won.result === "claimed");
  assert.equal(won.ticket.prior.note, "saved meanwhile");
  assert.deepEqual(lost, { result: "sending" });
  const stored = (await f.row())!;
  assert.equal(stored.state, "sending");
  assert.equal(stored.identity, "me");
  assert.deepEqual(f.order, ["jobs"]);
});

test("a claim given back restores the exact row and records nothing", async (t) => {
  const before = job({ note: "go on", userChosenTime: true, waiting: "usage", enabled: false });
  const f = await fixture(t, before);
  const claim = await f.rows.claim(before, "manual", { identity: "me" }, yes);
  assert.ok(claim.result === "claimed");
  await f.rows.finish(claim.ticket, { kind: "restore" });
  assert.deepEqual(present(await f.row()), present(before));
  assert.deepEqual(await f.results(), []);
});

test("a finished send records its own result and leaves a newer reservation or claim alone", async (t) => {
  const quiet = new Error("no route");
  for (const end of [
    { kind: "sent", title: "Fix CI", trigger: "manual" },
    { kind: "failed", title: "Fix CI", cause: quiet },
    { kind: "restore" },
  ] as const) {
    for (const other of [job({ id: "B" }), job({ state: "sending", claimId: "someone else" })]) {
      const f = await fixture(t, job());
      const claim = await f.rows.claim(job(), "auto", {}, yes);
      assert.ok(claim.result === "claimed");
      await f.put(other);
      f.order.length = 0;
      await f.rows.finish(claim.ticket, end);
      assert.deepEqual(present(await f.row()), present(other));
      const base = { agentId: "a1", provider: "codex", title: "Fix CI" };
      assert.deepEqual(
        await f.results(),
        end.kind === "sent"
          ? [{ ...base, outcome: "continued", trigger: "manual" }]
          : end.kind === "failed"
            ? [{ ...base, outcome: "send_failed" }]
            : [],
      );
    }
  }
});

test("a sent continue keeps its record without the note, and a failed one leaves no row", async (t) => {
  const f = await fixture(t, job({ note: "go on", kind: "overload", overloadStep: 1 }));
  const claim = await f.rows.claim(job({ kind: "overload", overloadStep: 1 }), "auto", {}, yes);
  assert.ok(claim.result === "claimed");
  await f.rows.finish(claim.ticket, { kind: "sent", title: null });
  const stored = (await f.row())!;
  assert.deepEqual([stored.state, stored.note, stored.claimId], ["sent", undefined, undefined]);
  assert.deepEqual(f.order, ["jobs", "jobs", "history"]);
  assert.deepEqual(await f.results(), [
    { kind: "overload", agentId: "a1", provider: "codex", outcome: "continued", title: null },
  ]);

  const g = await fixture(t, job());
  const failing = await g.rows.claim(job(), "auto", {}, yes);
  assert.ok(failing.result === "claimed");
  await g.rows.finish(failing.ticket, { kind: "failed", title: null, cause: new Error("offline") });
  assert.equal(await g.row(), null);
});

test("a switch and a time need the shown time; a note needs only the reservation", async (t) => {
  const shown = job(),
    moved = job({ dueAt: LATER });
  const f = await fixture(t, moved);
  assert.deepEqual(await f.rows.setEnabled("a1", fullPin(shown), false), { changed: false });
  assert.deepEqual(await f.rows.reschedule("a1", fullPin(shown), LATER), {
    changed: false,
    reason: "changed",
  });
  assert.deepEqual(f.order, []);
  assert.deepEqual(await f.rows.setNote("a1", { id: "A" }, "  secret words "), { changed: true });
  assert.equal((await f.row())!.note, "secret words");
  assert.ok(!f.said.join("\n").includes("secret words"));
  assert.deepEqual(await f.rows.setNote("a1", { id: "A" }, "  "), { changed: true });
  assert.equal((await f.row())!.note, undefined);
  assert.deepEqual(await f.rows.setNote("a1", { id: "B" }, "x"), {
    changed: false,
    reason: "changed",
  });
  await f.put(job({ state: "sending" }));
  assert.deepEqual(await f.rows.setNote("a1", { id: "A" }, "x"), {
    changed: false,
    reason: "sending",
  });
  assert.deepEqual(await f.rows.reschedule("a1", fullPin(shown), LATER), {
    changed: false,
    reason: "sending",
  });
  assert.deepEqual(await f.rows.setEnabled("a1", fullPin(shown), false), { changed: false });
});

test("one switch answers for its reservation even when it already had that value; a bulk switch counts flips", async (t) => {
  const f = await fixture(t, job());
  assert.deepEqual(await f.rows.setEnabled("a1", fullPin(job()), true), { changed: true });
  assert.deepEqual(f.order, ["jobs"]);
  assert.equal(await f.rows.setAllEnabled(true, [{ agentId: "a1", ...fullPin(job()) }]), 0);
  assert.deepEqual(f.order, ["jobs"]);
  const pins = [
    { agentId: "a1", ...fullPin(job()) },
    { agentId: "a1", ...fullPin(job()) },
    { agentId: "gone", id: "x", dueAt: DUE },
  ];
  assert.equal(await f.rows.setAllEnabled(false, pins), 1);
  assert.equal((await f.row())!.enabled, false);
});

test("a new time turns the reservation on and stays inside its window", async (t) => {
  const f = await fixture(t, job({ enabled: false, resetAt: T2 }));
  assert.deepEqual(await f.rows.reschedule("a1", fullPin(job()), "2026-10-06T01:00:30.000Z"), {
    changed: false,
    reason: "too-early",
    earliest: "2026-10-06T02:02:00.000Z",
  });
  assert.deepEqual(await f.rows.reschedule("a1", fullPin(job()), "2026-11-06T00:00:00.000Z"), {
    changed: false,
    reason: "too-late",
  });
  assert.deepEqual(f.order, []);
  assert.deepEqual(await f.rows.reschedule("a1", fullPin(job()), "2026-10-06T09:00:00Z"), {
    changed: true,
    dueAt: LATER,
  });
  const stored = (await f.row())!;
  assert.deepEqual([stored.dueAt, stored.enabled, stored.userChosenTime], [LATER, true, true]);
});

const CHANGES: Record<
  string,
  {
    make(rows: Rows, account: Account): Promise<unknown>;
    answers: unknown;
    replaced: unknown;
    refused?: unknown;
    stores: Partial<ResumeJob>;
  }
> = {
  "a switch": {
    make: (rows, account) => rows.setEnabled("a1", fullPin(job()), false, account),
    answers: { changed: true },
    replaced: { changed: false },
    stores: { enabled: false },
  },
  "a time": {
    make: (rows, account) => rows.reschedule("a1", fullPin(job()), LATER, account),
    answers: { changed: true, dueAt: LATER },
    replaced: { changed: false, reason: "changed" },
    stores: { dueAt: LATER, userChosenTime: true },
  },
  "extra instructions": {
    make: (rows, account) => rows.setNote("a1", { id: "A" }, "go on", account),
    answers: { changed: true },
    replaced: { changed: false, reason: "changed" },
    stores: { note: "go on" },
  },
  "a bulk switch": {
    make: (rows, account) =>
      rows.setAllEnabled(false, [{ agentId: "a1", ...fullPin(job()) }], account),
    answers: 1,
    replaced: 0,
    refused: 0,
    stores: { enabled: false },
  },
};
const neighbour = job({ id: "B", agentId: "a2" });
async function withNeighbour(t: TestContext, queued?: () => void) {
  const f = await fixture(t, job(), { queued });
  await f.store.update("a2", () => neighbour);
  f.order.length = 0;
  return f;
}
const storedRows = async (f: Awaited<ReturnType<typeof fixture>>) =>
  present((await f.store.list()).sort((a, b) => a.id.localeCompare(b.id)));
/** An account that may change conversations. `reached` runs while Paseo is asked for one, and refuses it by throwing. */
function accountOf(
  reached: (agentId: string) => Promise<void>,
  elapsed: () => number = () => 0,
): Account {
  const permissions = ["workspace.read", "workspace.write"];
  const raw = rawPaseo({
    agent: async (id) => {
      await reached(id as string);
      return { agent: { id }, project: null };
    },
    access: () => ({ currentAccount: { permissions } }),
  });
  return callerPaseo(
    createPaseoBinder(),
    { paseo: raw, account: { permissions } },
    scriptedPaseo({}),
    elapsed,
  ).account!;
}

test(
  "an account's change is stored on access that still counts then, and is confirmed again when it waited too long",
  { timeout: 5000 },
  async (t) => {
    for (const [name, { make, answers, stores }] of Object.entries(CHANGES)) {
      let confirmed = 0,
        clock = 0;
      const f = await withNeighbour(t, () => {
        if (confirmed < 3) clock += 1_001;
      });
      const account = accountOf(
        async () => {
          // Other changes must go on while Paseo is asked: this read waits for the same queue.
          await f.store.row("a1");
          confirmed += 1;
        },
        () => clock,
      );
      assert.deepEqual(await make(f.rows, account), answers, name);
      assert.equal(confirmed, 3, name);
      assert.deepEqual(f.order, ["jobs"], name);
      assert.equal(f.said.length, 1, `${name}: only the accepted change is logged`);
      assert.deepEqual(await storedRows(f), present([job(stores), neighbour]), name);
    }
  },
);

test("a refused change leaves the reservation as it is, also when access ends while it waits", async (t) => {
  for (const [name, { make, refused = new AccountDenied() }] of Object.entries(CHANGES)) {
    for (const allowed of [0, 1]) {
      let confirmed = 0,
        clock = 0;
      const f = await withNeighbour(t, () => {
        clock += 1_001;
      });
      const account = accountOf(
        async () => {
          if (confirmed++ >= allowed) throw new AccountDenied();
        },
        () => clock,
      );
      assert.deepEqual(await make(f.rows, account).catch((error: unknown) => error), refused, name);
      assert.equal(confirmed, allowed + 1, name);
      assert.deepEqual(
        [await storedRows(f), f.order, f.said, await f.results()],
        [present([job(), neighbour]), [], [], []],
        name,
      );
    }
  }
});

test("a change that waited too long is judged again, and leaves a reservation that replaced its own meanwhile", async (t) => {
  for (const [name, { make, replaced }] of Object.entries(CHANGES)) {
    let confirmed = 0,
      clock = 0;
    const f = await withNeighbour(t, () => {
      if (confirmed === 1) clock += 1_001;
    });
    const successor = job({ id: "C" });
    const account = accountOf(
      async () => {
        if (++confirmed === 2) await f.put(successor);
      },
      () => clock,
    );
    assert.deepEqual(await make(f.rows, account), replaced, name);
    assert.deepEqual(
      [confirmed, await storedRows(f), f.said, await f.results()],
      [2, present([neighbour, successor]), [], []],
      name,
    );
  }
});

test("a new time is judged when it is stored, not when the account asked for it", async (t) => {
  let at = NOW;
  const f = await fixture(t, job(), { now: () => at });
  const account = accountOf(async () => {
    at = new Date("2026-10-06T00:01:00.000Z");
  });
  assert.deepEqual(
    await f.rows.reschedule("a1", fullPin(job()), "2026-10-06T00:01:30.000Z", account),
    { changed: false, reason: "too-early", earliest: "2026-10-06T00:02:00.000Z" },
  );
  assert.deepEqual(present(await f.row()), present(job()));
});

test("a bulk switch passes over refused conversations, counts the rest and stops at a failed check", async (t) => {
  const f = await fixture(t, job());
  await f.store.update("a2", () => job({ id: "B", agentId: "a2" }));
  const pins = [
    { agentId: "a1", ...fullPin(job()) },
    { agentId: "a2", id: "B", dueAt: DUE },
  ];
  const enabled = async () =>
    Object.fromEntries((await f.store.list()).map((row) => [row.agentId, row.enabled]));
  const busy = new Error("busy");
  await assert.rejects(
    f.rows.setAllEnabled(
      false,
      pins,
      accountOf(async () => {
        throw busy;
      }),
    ),
    (error) => error === busy,
  );
  assert.deepEqual(await enabled(), { a1: true, a2: true });
  const account = accountOf(async (agentId) => {
    if (agentId === "a1") throw new AccountDenied();
  });
  assert.equal(await f.rows.setAllEnabled(false, pins, account), 1);
  assert.deepEqual(await enabled(), { a1: true, a2: false });
});
