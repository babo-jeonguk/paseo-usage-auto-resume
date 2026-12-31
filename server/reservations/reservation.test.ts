import assert from "node:assert/strict";
import test from "node:test";
import {
  evidenceAtStop,
  isSameJob,
  pinned,
  planFor,
  postponed,
  replan,
  replanOverload,
  sent,
  verified,
  type Plan,
  type Stop,
} from "./reservation";
import type { SubscriptionCheck } from "../accounts/quota";
import type { ResumeJob } from "./reservation-row";
import { routeFingerprint } from "../session/session-launch";

const BASELINE = "2026-10-06T02:00:00.000Z";
const LATER = "2026-10-06T03:00:00.000Z";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: "2026-10-06T05:02:00.000Z",
  baseline: BASELINE,
  stoppedAt: "2026-10-06T02:30:00.000Z",
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});
const AT = new Date("2026-10-06T03:00:00.000Z");
const RESET = new Date("2026-10-06T05:00:00.000Z");
const check = (fields: Partial<SubscriptionCheck> = {}): SubscriptionCheck => ({
  auth: "subscription",
  status: "ready",
  ...fields,
});
const proves = (
  answer: Partial<SubscriptionCheck> = {},
  {
    observed = true,
    launch,
    model,
  }: { observed?: boolean; launch?: ResumeJob["launch"]; model?: string } = {},
) => ({ evidence: evidenceAtStop(check(answer), { observed }, launch, model) });
const viaGateway = (identity: string) => ({ identity, gateway: identity });
const stop = (plan: Plan, fields: Partial<Stop> = {}): Stop => ({
  id: "r2",
  agentId: "a1",
  provider: "codex",
  plan,
  at: AT,
  baseline: BASELINE,
  stoppedAt: AT.toISOString(),
  choice: "automatic",
  ...proves(),
  ...fields,
});
const reset = stop({ kind: "reset", resetAt: RESET });
const retry = stop({ kind: "retry" });
const written = (result: ReturnType<typeof replan>) => {
  assert.ok(result && "write" in result, JSON.stringify(result));
  return result.write;
};
const ended = (result: ReturnType<typeof replan>) => result?.end?.reason ?? null;
const stored = (value: object) => JSON.parse(JSON.stringify(value)) as unknown;
const full = (id: string, resetAt: string | null) => ({ id, usedPct: 100, resetAt });

test("without a stated reset, a check plans a retry, the renewal, or another check", () => {
  assert.deepEqual(planFor(check(), AT), { kind: "retry" });
  assert.deepEqual(planFor(check({ auth: "api" }), AT), { kind: "check", waiting: "auth" });
  assert.deepEqual(planFor(check({ status: "unknown" }), AT), { kind: "check", waiting: "usage" });
  assert.deepEqual(
    planFor(check({ status: "limited", windows: [full("w", RESET.toISOString())] }), AT),
    { kind: "reset", resetAt: RESET },
  );
  assert.deepEqual(planFor(check({ status: "limited", windows: [full("w", null)] }), AT), {
    kind: "check",
    waiting: "usage",
  });
});

test("a reservation planned again keeps when its stop was seen; a new one, or one saved without it, takes the stop's", () => {
  const earlier = "2026-10-06T02:30:00.000Z";
  assert.equal(written(replan(job({ stoppedAt: earlier }), reset)).stoppedAt, earlier);
  assert.equal(written(replan(job({ stoppedAt: undefined }), reset)).stoppedAt, AT.toISOString());
  for (const state of ["sent", "sending"] as const) {
    assert.equal(
      written(replan(job({ state, stoppedAt: earlier }), reset)).stoppedAt,
      AT.toISOString(),
      state,
    );
  }
  assert.equal(
    written(replan(job({ stoppedAt: earlier }), { ...reset, baseline: LATER })).stoppedAt,
    AT.toISOString(),
    "superseded",
  );
  assert.equal(written(replanOverload(null, reset, () => 0.5)).stoppedAt, AT.toISOString());
});

test("a pending reservation planned again keeps the user's settings, its account and model, and counts nothing", () => {
  const pending = job({
    attempts: 23,
    retries: 2,
    identity: "account-a",
    model: "gpt-a",
    enabled: false,
    note: "x",
    resetAt: "2026-10-06T04:00:00.000Z",
  });
  const next = written(
    replan(pending, { ...retry, ...proves({ identity: "account-a" }, { model: "gpt-b" }) }),
  );
  assert.deepEqual(
    [next.attempts, next.retries, next.identity, next.model, next.enabled, next.note],
    [23, 2, "account-a", "gpt-a", false, "x"],
  );
  assert.equal(next.dueAt, "2026-10-06T03:30:00.000Z", "the retry step it was on: 30 minutes");
});

test("a pending reservation's time follows the new plan, except a later time the user chose", () => {
  assert.equal(
    written(replan(job({ dueAt: "2026-10-06T09:00:00.000Z" }), reset)).dueAt,
    "2026-10-06T05:02:00.000Z",
  );
  const chosen = job({ dueAt: "2026-10-06T09:00:00.000Z", userChosenTime: true });
  assert.deepEqual(
    [written(replan(chosen, reset)).dueAt, written(replan(chosen, reset)).userChosenTime],
    ["2026-10-06T09:00:00.000Z", true],
  );
  const earlier = job({ dueAt: "2026-10-06T04:00:00.000Z", userChosenTime: true });
  assert.deepEqual(
    [written(replan(earlier, reset)).dueAt, written(replan(earlier, reset)).userChosenTime],
    ["2026-10-06T05:02:00.000Z", undefined],
  );
});

test("a pending reservation enters the retry sequence at its first step and leaves it on any other plan", () => {
  const next = written(replan(job({ retries: 0 }), retry));
  assert.deepEqual([next.retries, next.dueAt], [1, "2026-10-06T03:15:00.000Z"]);
  assert.equal(written(replan(job({ retries: 3 }), reset)).retries, 0);
  assert.equal(
    written(replan(job({ retries: 3 }), stop({ kind: "check", waiting: "usage" }))).retries,
    0,
  );
});

test("a pending reservation is checked against its account even when the plan is the same", () => {
  const bound = job({
    identity: "account-a",
    resetAt: RESET.toISOString(),
    dueAt: "2026-10-06T05:02:00.000Z",
  });
  assert.equal(
    replan(bound, { ...reset, ...proves({ identity: "account-a" }) }),
    null,
    "nothing to change",
  );
  assert.equal(replan(bound, reset), null, "an account that cannot be read keeps the bound one");
  assert.equal(
    ended(replan(bound, { ...reset, ...proves({ identity: "account-b" }) })),
    "account_changed",
  );
  const unbound = job({ resetAt: RESET.toISOString(), dueAt: "2026-10-06T05:02:00.000Z" });
  assert.equal(
    written(replan(unbound, { ...reset, ...proves({ identity: "account-a" }) })).identity,
    "account-a",
    "an unbound one is bound",
  );
});

test("a pending reservation whose stop had no verified route never takes a gateway's, but still takes a login's", () => {
  for (const plan of [reset, retry]) {
    assert.equal(
      written(replan(job({ dueAt: LATER }), { ...plan, ...proves(viaGateway("gateway-b")) }))
        .identity,
      undefined,
    );
    assert.equal(
      written(replan(job({ dueAt: LATER }), { ...plan, ...proves({ identity: "account-a" }) }))
        .identity,
      "account-a",
    );
  }
  assert.equal(
    written(replan(null, { ...reset, ...proves(viaGateway("gateway-b")) })).identity,
    "gateway-b",
    "a new reservation has its own stop's",
  );
  assert.equal(
    ended(replan(job({ identity: "gateway-a" }), { ...reset, ...proves(viaGateway("gateway-b")) })),
    "account_changed",
  );
});

const URL = routeFingerprint("https://gateway.example/v1"),
  OLD_URL = routeFingerprint("https://old.example/v1");
const PIN = "a".repeat(64),
  OTHER_PIN = "b".repeat(64);
const LAUNCH = { env: { HOME: "/home/a" }, authEnv: {}, route: URL };

test("a new limit and a new overload save what their own stop proves, and nothing else about it", () => {
  const cases: Array<[string, Pick<Stop, "evidence">, object]> = [
    [
      "a login",
      proves({ identity: "account-a", stopSelection: PIN }, { launch: LAUNCH, model: "m" }),
      { identity: "account-a", stopSelection: PIN, model: "m", launch: LAUNCH },
    ],
    [
      "a gateway seen in its own session",
      proves(viaGateway("route-a"), { launch: LAUNCH, model: "m" }),
      { identity: "route-a", gatewayUrl: URL, model: "m", launch: LAUNCH },
    ],
    [
      "a gateway read only later",
      proves(viaGateway("route-a"), { observed: false, launch: LAUNCH, model: "m" }),
      { model: "m", launch: LAUNCH },
    ],
    [
      "a gateway that is not verified",
      proves({ gateway: null }, { launch: LAUNCH, model: "m" }),
      { model: "m", launch: LAUNCH },
    ],
    [
      "an unreadable selection",
      proves({ auth: "unknown", status: "unknown", stopSelection: "unread-instance" }),
      { stopSelection: "unread-instance" },
    ],
  ];
  const common = {
    id: "r2",
    agentId: "a1",
    provider: "codex",
    baseline: BASELINE,
    stoppedAt: AT.toISOString(),
    attempts: 0,
    state: "pending",
    enabled: true,
  };
  for (const [label, evidence, saved] of cases) {
    assert.deepEqual(
      stored(written(replan(null, { ...reset, ...evidence }))),
      {
        ...common,
        ...saved,
        retries: 0,
        resetAt: RESET.toISOString(),
        dueAt: "2026-10-06T05:02:00.000Z",
      },
      label,
    );
    assert.deepEqual(
      stored(written(replanOverload(null, { ...reset, ...evidence }, () => 0.5))),
      {
        ...common,
        ...saved,
        retries: 0,
        resetAt: null,
        dueAt: "2026-10-06T03:03:00.000Z",
        kind: "overload",
        overloadStep: 1,
      },
      label,
    );
  }
});

test("a stop planned again adds to a pending reservation only what holds for its first stop", () => {
  const cases: Array<
    [string, Partial<ResumeJob>, Partial<SubscriptionCheck>, Partial<ResumeJob> | "account_changed"]
  > = [
    [
      "the URL its gateway was saved without",
      { identity: "route-a" },
      viaGateway("route-a"),
      { identity: "route-a", gatewayUrl: URL },
    ],
    [
      "a URL already saved",
      { identity: "route-a", gatewayUrl: OLD_URL },
      viaGateway("route-a"),
      { identity: "route-a", gatewayUrl: OLD_URL },
    ],
    [
      "no selection for an identity saved without one",
      { identity: "account-a" },
      { identity: "account-a", stopSelection: PIN },
      { identity: "account-a" },
    ],
    [
      "a login and its selection where nothing was known",
      {},
      { identity: "account-a", stopSelection: PIN },
      { identity: "account-a", stopSelection: PIN },
    ],
    ["no slot verified only now", {}, { identity: "slot", noticeSlot: true }, {}],
    [
      "no login where the selection was unreadable",
      { stopSelection: "unread-instance" },
      { identity: "account-a", stopSelection: PIN },
      { stopSelection: "unread-instance" },
    ],
    ["another selection", { stopSelection: PIN }, { stopSelection: OTHER_PIN }, "account_changed"],
  ];
  for (const [label, kept, answer, expected] of cases) {
    const result = replan(job({ ...kept, dueAt: LATER }), {
      ...reset,
      ...proves(answer, { launch: LAUNCH }),
    });
    if (expected === "account_changed") {
      assert.deepEqual(
        [ended(result), result && "write" in result],
        ["account_changed", false],
        label,
      );
      continue;
    }
    const { identity, stopSelection, gatewayUrl, launch } = written(result);
    assert.deepEqual(
      stored({ identity, stopSelection, gatewayUrl, launch }),
      { ...expected, launch: LAUNCH },
      label,
    );
  }
});

test("a pending reservation older than the stop's message, written after the event read it, is replaced", () => {
  const pending = job({
    attempts: 3,
    retries: 2,
    note: "for the old request",
    enabled: false,
    userChosenTime: true,
    dueAt: "2026-10-06T09:00:00.000Z",
  });
  const result = replan(pending, { ...reset, baseline: LATER });
  assert.equal(ended(result), "new_message");
  const next = written(result);
  assert.deepEqual(
    [
      next.attempts,
      next.retries,
      next.note,
      next.enabled,
      next.userChosenTime,
      next.dueAt,
      next.baseline,
    ],
    [0, 0, undefined, true, undefined, "2026-10-06T05:02:00.000Z", LATER],
  );
  assert.equal(
    ended(replan(pending, { ...reset, baseline: "2026-10-06T01:00:00.000Z" })),
    null,
    "an older snapshot is no new message",
  );
});

test("after a sent continue, or one being sent, a stop counts once, takes the new account, and gives up at the limits", () => {
  for (const state of ["sent", "sending"] as const) {
    const previous = job({
      state,
      attempts: 2,
      retries: 1,
      identity: "account-a",
      note: "sent already",
      enabled: false,
    });
    const next = written(replan(previous, { ...retry, ...proves({ identity: "account-b" }) }));
    assert.deepEqual(
      [next.attempts, next.retries, next.dueAt, next.identity, next.note, next.enabled],
      [3, 2, "2026-10-06T03:30:00.000Z", "account-b", undefined, true],
      state,
    );
  }
  assert.deepEqual(
    [written(replan(null, retry)).attempts, written(replan(null, retry)).retries],
    [0, 1],
  );
  assert.equal(
    written(replan(job({ state: "sent", retries: 1 }), reset)).retries,
    0,
    "a reset plan starts the retries over",
  );
  assert.equal(ended(replan(job({ state: "sent", attempts: 23 }), reset)), "attempts");
  assert.equal(ended(replan(job({ state: "sent", retries: 3 }), retry)), "retries");
});

test("a reservation keeps its id when planned again, and a new one gets the stop's", () => {
  assert.equal(written(replan(job(), reset)).id, "r1");
  assert.equal(written(replan(null, reset)).id, "r2");
  assert.equal(written(replan(job({ state: "sent" }), reset)).id, "r2");
  assert.equal(
    written(replan(job(), { ...reset, baseline: LATER })).id,
    "r2",
    "a new message replaces it",
  );
});

test("a pin matches the same reservation, at the same time when it names one, until it is being sent", () => {
  assert.equal(pinned(job(), { id: "r1", dueAt: "2026-10-06T05:02:00.000Z" }), "pending");
  assert.equal(pinned(job(), { id: "r1", dueAt: "2026-10-06T05:12:00.000Z" }), "changed", "moved");
  assert.equal(
    pinned(job(), { id: "r1" }),
    "pending",
    "a pin without a time follows the reservation",
  );
  assert.equal(pinned(job(), { id: "r2" }), "changed", "replaced");
  assert.equal(pinned(null, { id: "r1" }), "changed");
  assert.equal(pinned(job({ state: "sending" }), { id: "r1" }), "sending");
  assert.equal(pinned(job({ state: "sent" }), { id: "r1" }), "changed");
});

test("a postponement makes the time the plan's again, and a renewal starts the retries over", () => {
  const base = job({ userChosenTime: true, retries: 2, identity: undefined, note: "x" });
  const renewed = postponed(base, { renewsAt: RESET, identity: "account-a", at: AT });
  assert.deepEqual(
    [
      renewed.dueAt,
      renewed.resetAt,
      renewed.retries,
      renewed.userChosenTime,
      renewed.identity,
      renewed.note,
      renewed.waiting,
    ],
    ["2026-10-06T05:02:00.000Z", RESET.toISOString(), 0, undefined, "account-a", "x", undefined],
  );
  const check = postponed(base, { renewsAt: null, waiting: "usage", at: AT });
  assert.deepEqual(
    [check.dueAt, check.retries, check.waiting],
    ["2026-10-06T03:15:00.000Z", 2, "usage"],
  );
});

test("a sent continue keeps its id and drops what the user set for it", () => {
  const done = sent(job({ state: "sending", note: "x", userChosenTime: true }));
  assert.deepEqual(
    [done.id, done.state, done.note, done.userChosenTime],
    ["r1", "sent", undefined, undefined],
  );
});

test("verification metadata on a held check binds an unset identity and updates launch without touching schedule fields", () => {
  const base = job({
    enabled: false,
    note: "keep",
    userChosenTime: true,
    waiting: "usage",
    retries: 2,
  });
  const launch = { env: { XDG_DATA_HOME: "/tmp/oc" }, authEnv: {} };
  const bound = verified(base, { identity: "account-a", launch });
  assert.ok(bound);
  assert.deepEqual(bound, { ...base, identity: "account-a", launch });
  assert.equal(
    verified(bound, { identity: "account-b" }),
    undefined,
    "an already bound identity is kept and causes no write",
  );
  assert.equal(verified(base, {}), undefined, "empty verification metadata causes no write");
});

test("a give-up covers its own prompt when that is dated after the stop", () => {
  const spent = job({ state: "sent", attempts: 3, retries: 3 });
  const late = { baseline: LATER, stoppedAt: "2026-10-06T02:59:59.000Z" };
  assert.equal(replan(spent, { ...retry, ...late })?.end?.through, LATER);
  assert.equal(
    replanOverload(
      { ...spent, kind: "overload", overloadStep: 3 },
      { ...reset, ...late },
      () => 0.5,
    )?.end?.through,
    LATER,
  );
});

test("capacity stages keep pending jobs, advance only after sending, and share the total bound", () => {
  const first = written(replanOverload(null, reset, () => 0.5));
  assert.deepEqual(
    [first.kind, first.overloadStep, first.attempts, first.dueAt],
    ["overload", 1, 0, "2026-10-06T03:03:00.000Z"],
  );
  for (const current of [job(), first])
    assert.equal(
      replanOverload(current, reset, () => {
        throw Error("no resampling");
      }),
      null,
    );
  for (const state of ["sent", "sending"] as const) {
    const second = written(replanOverload({ ...first, state }, reset, () => 0.5));
    const third = written(replanOverload({ ...second, state }, reset, () => 0.5));
    assert.deepEqual(
      [second.overloadStep, second.attempts, second.dueAt],
      [2, 1, "2026-10-06T03:10:00.000Z"],
    );
    assert.deepEqual(
      [third.overloadStep, third.attempts, third.dueAt],
      [3, 2, "2026-10-06T03:25:00.000Z"],
    );
    assert.equal(ended(replanOverload({ ...third, state }, reset, () => 0.5)), "overload_retries");
    assert.equal(
      ended(replanOverload({ ...first, state, attempts: 23 }, reset, () => 0.5)),
      "attempts",
    );
    const fromLimit = written(
      replanOverload(job({ state, attempts: 6, retries: 3 }), reset, () => 0.5),
    );
    assert.deepEqual([fromLimit.overloadStep, fromLimit.attempts, fromLimit.retries], [1, 7, 3]);
    assert.equal(ended(replan({ ...fromLimit, state }, retry)), "retries");
    const midLimit = written(
      replanOverload(job({ state, attempts: 1, retries: 1 }), reset, () => 0.5),
    );
    assert.equal(written(replan({ ...midLimit, state }, retry)).retries, 2);
    const toLimit = written(replan({ ...third, state }, retry));
    assert.deepEqual(
      [toLimit.kind, toLimit.overloadStep, toLimit.attempts, toLimit.retries],
      [undefined, undefined, 3, 1],
    );
  }
});

test("each capacity stage waits from its own failure, with a jitter drawn once", () => {
  const stages: Array<[waits: [lowest: number, middle: number, highest: number], at: string]> = [
    [[144_000, 180_000, 216_000], "2026-10-30T00:00:00.000Z"],
    [[480_000, 600_000, 720_000], "2026-10-30T01:00:00.000Z"],
    [[1_200_000, 1_500_000, 1_800_000], "2026-10-30T02:00:00.000Z"],
  ];
  for (const [draw, random] of [0, 0.5, 1].entries()) {
    let previous: ResumeJob | null = null;
    for (const [index, [waits, at]] of stages.entries()) {
      let draws = 0;
      const next: ResumeJob = written(
        replanOverload(previous, { ...reset, at: new Date(at) }, () => {
          draws += 1;
          return random;
        }),
      );
      assert.equal(next.overloadStep, index + 1);
      assert.equal(Date.parse(next.dueAt) - Date.parse(at), waits[draw]);
      assert.equal(draws, 1);
      previous = { ...next, state: "sent" };
    }
  }
});

test("a pending overload becomes a limit without consuming a continue and preserves user choices", () => {
  const pending = {
    ...written(replanOverload(null, reset, () => 0.5)),
    note: "remember",
    enabled: false,
    userChosenTime: true as const,
    dueAt: "2026-10-06T09:00:00.000Z",
  };
  const next = written(replan(pending, reset));
  assert.deepEqual(
    [next.id, next.kind, next.overloadStep, next.attempts, next.note, next.enabled, next.dueAt],
    [pending.id, undefined, undefined, 0, "remember", false, pending.dueAt],
  );
  assert.equal(isSameJob(next, pending), false);
  assert.equal(isSameJob({ ...pending, overloadStep: 2 }, pending), false);
  const replaced = written(replanOverload(pending, { ...reset, baseline: LATER }, () => 0.5));
  assert.deepEqual([replaced.note, replaced.enabled, replaced.overloadStep], [undefined, true, 1]);
});

test("capacity postponement preserves its stage unless usage is confirmed exhausted, even without a reset", () => {
  const pending = written(replanOverload(null, reset, () => 0.5));
  const unknown = postponed(pending, { renewsAt: null, waiting: "auth", at: AT });
  assert.deepEqual([unknown.kind, unknown.overloadStep], ["overload", 1]);
  for (const renewsAt of [null, RESET]) {
    const next = postponed(pending, { renewsAt, waiting: "usage", at: AT, usedUp: true });
    assert.deepEqual(
      [next.kind, next.overloadStep, next.attempts, next.retries],
      [undefined, undefined, 0, 0],
    );
  }
});
