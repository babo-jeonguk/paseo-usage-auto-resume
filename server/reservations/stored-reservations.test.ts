import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AccountDenied, callerPaseo, type Account } from "../paseo/access";
import { createPaseoBinder } from "../paseo/paseo-adapter";
import { rawPaseo, scriptedPaseo } from "../paseo/test-paseo";
import { canceled, NEW_MESSAGE } from "./decisions";
import { createHistoryStore, type HistoryRecord } from "./history";
import { evidenceAtStop, type Plan, type Stop } from "./reservation";
import type { ResumeJob } from "./reservation-row";
import { createJobStore } from "./store";
import { createStoredReservations } from "./stored-reservations";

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
          return store.update(agentId, change);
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

test("two cancellations of the same checked row remove it once and record it once", async (t) => {
  const f = await fixture(t, job());
  const outcome = {
    ...canceled("model_changed", "model changed"),
    title: "Fix CI",
    trigger: "manual" as const,
  };
  const done = await Promise.all(
    [1, 2].map(() => f.rows.retire("a1", { kind: "checked", checked: job() }, outcome)),
  );
  assert.deepEqual(done, [true, false]);
  assert.equal(await f.row(), null);
  assert.deepEqual(f.order, ["jobs", "history"]);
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

test("a sent record is cleared without a result, by a finished turn or by archiving", async (t) => {
  const sent = job({ state: "sent" });
  const f = await fixture(t, sent);
  await f.rows.clearFinished("a1", job({ state: "sent", id: "B" }));
  assert.deepEqual(f.order, []);
  await f.rows.clearFinished("a1", sent);
  assert.equal(await f.row(), null);
  await f.put(sent);
  assert.equal(
    await f.rows.retire("a1", { kind: "archived" }, canceled("archived", "agent was archived")),
    false,
  );
  assert.equal(await f.row(), null);
  assert.deepEqual(await f.results(), []);
});

test("a guard that no longer holds keeps the row, and one lost after the write keeps the result", async (t) => {
  const f = await fixture(t, job());
  assert.equal(await f.rows.retire("a1", { kind: "archived" }, NEW_MESSAGE, no), false);
  assert.deepEqual(f.order, []);
  let asked = 0;
  assert.equal(
    await f.rows.retire("a1", { kind: "archived" }, NEW_MESSAGE, () => ++asked === 1),
    true,
  );
  assert.equal((await f.results()).length, 1);
});

test("a slow history write does not hold the reservations, and a failed one is only logged", async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await fixture(t, job(), { append: () => held });
  let finished = false;
  const done = f.rows.retire("a1", { kind: "archived" }, NEW_MESSAGE).then((result) => {
    finished = true;
    return result;
  });
  while (await f.row()) {}
  await f.put(job({ id: "B" }));
  assert.equal(finished, false);
  release();
  assert.equal(await done, true);

  const g = await fixture(t, job(), { append: () => Promise.reject(new Error("disk full")) });
  assert.equal(await g.rows.retire("a1", { kind: "archived" }, NEW_MESSAGE), true);
  assert.ok(g.said.some((line) => line.includes("could not record history")));
});

test("a plan is stored before the reservation it ends is recorded", async (t) => {
  const f = await fixture(t, job({ provider: "claude" }));
  const planned = await f.rows.plan(stop(), "limit", { kind: "scan" }, yes, "Fix CI");
  assert.equal(planned?.id, "S");
  assert.deepEqual(present(await f.row()), present(planned));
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

const skipped = (through: string) =>
  ({ outcome: "skipped", detail: "turned off in Auto Resume", through }) as const;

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
      (rows, row) => rows.retire("a1", { kind: "checkedSkip", checked: row }, skipped(covered)),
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
  const off = job({ enabled: false, attempts: 3, note: "go on" });
  const f = await fixture(t, off);
  await f.rows.retire("a1", { kind: "checkedSkip", checked: off }, skipped(NOW.toISOString()));
  const written = await f.rows.plan(
    stop(),
    "limit",
    { kind: "turn", seen: { row: null, initialMarker: T1 } },
    yes,
    null,
  );
  assert.deepEqual(
    [written?.id, written?.enabled, written?.attempts, written?.note],
    ["S", true, 0, undefined],
  );
});

test("a settled stop holds without its history entry and through later endings", async (t) => {
  const off = job({ enabled: false });
  const f = await fixture(t, off, { append: () => Promise.reject(new Error("disk full")) });
  assert.equal(
    await f.rows.retire("a1", { kind: "checkedSkip", checked: off }, skipped(NOW.toISOString())),
    true,
  );
  assert.equal(
    await f.rows.retire("a1", { kind: "archived" }, canceled("archived", "agent was archived")),
    false,
  );
  await f.rows.clearFinished("a1", job({ state: "sent" }));
  assert.equal(
    await f.rows.plan(stop({ baseline: T0 }), "limit", { kind: "scan" }, yes, null),
    null,
  );
  assert.equal(await f.row(), null);
});

test("turning a reservation on before its skip is written keeps it", async (t) => {
  const off = job({ enabled: false });
  const f = await fixture(t, off);
  await f.rows.setEnabled("a1", fullPin(off), true);
  assert.equal(
    await f.rows.retire("a1", { kind: "checkedSkip", checked: off }, skipped(NOW.toISOString())),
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
  assert.equal(planned?.kind, "overload");
  assert.equal(planned?.overloadStep, 1);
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

type Rows = Awaited<ReturnType<typeof fixture>>["rows"];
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
