import assert from "node:assert/strict";
import test from "node:test";
import { autoDelay, planFor, unknownCheck, usageHold, type SubscriptionCheck } from "./quota";

// What an account check says about sending, before and after the notice's stated reset.

const AT = new Date("2026-10-06T03:00:00.000Z");
const SOON = "2026-10-06T04:00:00.000Z";
const LATER = "2026-10-06T05:00:00.000Z";
const PAST = "2026-10-06T02:00:00.000Z";

const check = (fields: Partial<SubscriptionCheck> = {}): SubscriptionCheck => ({ auth: "subscription", status: "ready", ...fields });
const full = (id: string, resetAt: string | null) => ({ id, usedPct: 100, resetAt });
const partial = (id: string, resetAt: string | null) => ({ id, usedPct: 99.9, resetAt });

test("an unknown check carries neither identity nor windows, and each call returns a fresh one", () => {
  const first = unknownCheck();
  assert.deepEqual(first, { auth: "unknown", status: "unknown" });
  assert.notEqual(first, unknownCheck());
});

test("unverified auth outranks a ready or limited status", () => {
  for (const auth of ["api", "unknown"] as const) {
    for (const status of ["ready", "limited", "unknown"] as const) {
      assert.deepEqual(usageHold(check({ auth, status, windows: [full("w", LATER)] }), AT), { kind: "unverified", waiting: "auth" });
    }
  }
});

test("the reported status, not incidental windows, selects the hold", () => {
  assert.deepEqual(usageHold(check({ status: "ready", windows: [full("w", LATER)] }), AT), { kind: "ready" });
  assert.deepEqual(usageHold(check({ status: "unknown", windows: [full("w", LATER)] }), AT), { kind: "unverified", waiting: "usage" });
  assert.deepEqual(usageHold(check({ status: "limited", windows: [partial("w", LATER)] }), AT), { kind: "used_up", renews: null });
});

test("only exhausted windows count, and every one of them needs a reset strictly ahead", () => {
  const renews = (windows: SubscriptionCheck["windows"]) => {
    const hold = usageHold(check({ status: "limited", windows }), AT);
    assert.equal(hold.kind, "used_up");
    return hold.kind === "used_up" ? hold.renews?.toISOString() ?? null : undefined;
  };
  assert.equal(renews([full("a", SOON), full("b", LATER)]), LATER);
  assert.equal(renews([full("b", LATER), full("a", SOON)]), LATER);
  assert.equal(renews([full("a", SOON), partial("b", PAST)]), SOON);
  assert.equal(renews([{ id: "over", usedPct: 140, resetAt: SOON }]), SOON);
  assert.equal(renews([full("a", SOON), full("b", null)]), null);
  assert.equal(renews([full("a", SOON), full("b", "")]), null);
  assert.equal(renews([full("a", SOON), full("b", "not a date")]), null);
  assert.equal(renews([full("a", SOON), full("b", PAST)]), null);
  assert.equal(renews([full("a", AT.toISOString())]), null);
  assert.equal(renews([partial("a", SOON)]), null);
  assert.equal(renews(undefined), null);
});

test("without a stated reset, a check plans a retry, the renewal, or another check", () => {
  assert.deepEqual(planFor(check(), AT), { kind: "retry" });
  assert.deepEqual(planFor(check({ auth: "api" }), AT), { kind: "check", waiting: "auth" });
  assert.deepEqual(planFor(check({ status: "unknown" }), AT), { kind: "check", waiting: "usage" });
  assert.deepEqual(planFor(check({ status: "limited", windows: [full("w", LATER)] }), AT), { kind: "reset", resetAt: new Date(LATER) });
  assert.deepEqual(planFor(check({ status: "limited", windows: [full("w", null)] }), AT), { kind: "check", waiting: "usage" });
});

test("an automatic attempt continues only when ready with no stated reset still ahead", () => {
  assert.deepEqual(autoDelay(check(), AT, null), { kind: "continue" });
  assert.deepEqual(autoDelay(check(), AT, undefined), { kind: "continue" });
  assert.deepEqual(autoDelay(check(), AT, PAST), { kind: "continue" });
  assert.deepEqual(autoDelay(check(), AT, AT.toISOString()), { kind: "continue" });
  assert.deepEqual(autoDelay(check(), AT, "not a date"), { kind: "continue" });
  assert.deepEqual(autoDelay(check(), AT, SOON), { kind: "postpone", renewsAt: new Date(SOON), waiting: "usage", usedUp: false });
});

test("an automatic attempt honors a stated reset only once the account is verified", () => {
  assert.deepEqual(autoDelay(check({ auth: "unknown" }), AT, SOON), { kind: "postpone", renewsAt: null, waiting: "auth", usedUp: false });
  assert.deepEqual(autoDelay(check({ status: "unknown" }), AT, SOON), { kind: "postpone", renewsAt: new Date(SOON), waiting: "usage", usedUp: false });
  assert.deepEqual(autoDelay(check({ status: "unknown" }), AT, null), { kind: "postpone", renewsAt: null, waiting: "usage", usedUp: false });
});

test("used-up usage waits for its own renewal, never the notice's", () => {
  assert.deepEqual(autoDelay(check({ status: "limited", windows: [full("w", LATER)] }), AT, SOON), { kind: "postpone", renewsAt: new Date(LATER), waiting: "usage", usedUp: true });
  assert.deepEqual(autoDelay(check({ status: "limited", windows: [full("w", SOON)] }), AT, LATER), { kind: "postpone", renewsAt: new Date(SOON), waiting: "usage", usedUp: true });
  assert.deepEqual(autoDelay(check({ status: "limited", windows: [full("w", "bad")] }), AT, SOON), { kind: "postpone", renewsAt: null, waiting: "usage", usedUp: true });
});
