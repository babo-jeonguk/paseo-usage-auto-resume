import { replanOverload } from "./reservation";
import assert from "node:assert/strict";
import test from "node:test";
import { isSameJob, noted, pinned, postponed, replan, rescheduled, sent, switched, verified, type Plan, type Stop } from "./reservation";
import type { ResumeJob } from "./store";

// The row transitions behind the table in docs/behavior.md.

const BASELINE = "2026-10-06T02:00:00.000Z";
const LATER = "2026-10-06T03:00:00.000Z";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1", agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: BASELINE,
  attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const AT = new Date("2026-10-06T03:00:00.000Z");
const RESET = new Date("2026-10-06T05:00:00.000Z");
const stop = (plan: Plan, fields: Partial<Stop> = {}): Stop => ({ id: "r2", agentId: "a1", provider: "codex", plan, at: AT, baseline: BASELINE, ...fields });
const reset = stop({ kind: "reset", resetAt: RESET });
const retry = stop({ kind: "retry" });
const written = (result: ReturnType<typeof replan>) => {
  assert.ok(result?.write, JSON.stringify(result));
  return result.write;
};
const ended = (result: ReturnType<typeof replan>) => result?.end?.reason ?? null;

test("a pending reservation planned again keeps the user's settings, its account and model, and counts nothing", () => {
  const pending = job({ attempts: 23, retries: 2, identity: "account-a", model: "gpt-a", enabled: false, note: "x", resetAt: "2026-10-06T04:00:00.000Z" });
  const next = written(replan(pending, { ...retry, identity: "account-a", model: "gpt-b" }));
  assert.deepEqual([next.attempts, next.retries, next.identity, next.model, next.enabled, next.note], [23, 2, "account-a", "gpt-a", false, "x"]);
  assert.equal(next.dueAt, "2026-10-06T03:30:00.000Z", "the retry step it was on: 30 minutes");
});

test("a pending reservation's time follows the new plan, except a later time the user chose", () => {
  assert.equal(written(replan(job({ dueAt: "2026-10-06T09:00:00.000Z" }), reset)).dueAt, "2026-10-06T05:02:00.000Z");
  const chosen = job({ dueAt: "2026-10-06T09:00:00.000Z", userChosenTime: true });
  assert.deepEqual([written(replan(chosen, reset)).dueAt, written(replan(chosen, reset)).userChosenTime], ["2026-10-06T09:00:00.000Z", true]);
  const earlier = job({ dueAt: "2026-10-06T04:00:00.000Z", userChosenTime: true });
  assert.deepEqual([written(replan(earlier, reset)).dueAt, written(replan(earlier, reset)).userChosenTime], ["2026-10-06T05:02:00.000Z", undefined]);
});

test("a pending reservation enters the retry sequence at its first step and leaves it on any other plan", () => {
  const next = written(replan(job({ retries: 0 }), retry));
  assert.deepEqual([next.retries, next.dueAt], [1, "2026-10-06T03:15:00.000Z"]);
  assert.equal(written(replan(job({ retries: 3 }), reset)).retries, 0);
  assert.equal(written(replan(job({ retries: 3 }), stop({ kind: "check", waiting: "usage" }))).retries, 0);
});

test("a pending reservation is checked against its account even when the plan is the same", () => {
  const bound = job({ identity: "account-a", resetAt: RESET.toISOString(), dueAt: "2026-10-06T05:02:00.000Z" });
  assert.equal(replan(bound, { ...reset, identity: "account-a" }), null, "nothing to change");
  assert.equal(replan(bound, reset), null, "an account that cannot be read keeps the bound one");
  assert.equal(ended(replan(bound, { ...reset, identity: "account-b" })), "account_changed");
  const unbound = job({ resetAt: RESET.toISOString(), dueAt: "2026-10-06T05:02:00.000Z" });
  assert.equal(written(replan(unbound, { ...reset, identity: "account-a" })).identity, "account-a", "an unbound one is bound");
});

test("a pending reservation older than the stop's message, written after the event read it, is replaced", () => {
  const pending = job({ attempts: 3, retries: 2, note: "for the old request", enabled: false, userChosenTime: true, dueAt: "2026-10-06T09:00:00.000Z" });
  const result = replan(pending, { ...reset, baseline: LATER });
  assert.equal(ended(result), "new_message");
  const next = written(result);
  assert.deepEqual([next.attempts, next.retries, next.note, next.enabled, next.userChosenTime, next.dueAt, next.baseline],
    [0, 0, undefined, true, undefined, "2026-10-06T05:02:00.000Z", LATER]);
  const olderResult = replan(pending, { ...reset, baseline: "2026-10-06T01:00:00.000Z" });
  assert.equal(ended(olderResult), null, "an older snapshot is no new message");
  assert.equal(written(olderResult).baseline, BASELINE, "replanning never moves a known baseline backward");
  assert.equal(replan(written(olderResult), { ...reset, baseline: "2026-10-06T01:00:00.000Z" }), null, "an older baseline alone causes no write");
  assert.equal(written(replan(job({ state: "sent" }), { ...reset, baseline: "2026-10-06T01:00:00.000Z" })).baseline, BASELINE, "post-sent replan keeps known baseline");
  assert.equal(written(replanOverload(job({ state: "sent" }), { ...reset, baseline: "2026-10-06T01:00:00.000Z" }, () => 0.5)).baseline, BASELINE, "post-sent overload keeps known baseline");
});

test("replan with seenRowId leaves a replacement pending row untouched unless the stop has a newer baseline", () => {
  const replacement = job({ id: "r2", resetAt: "2026-10-06T05:00:00.000Z", dueAt: "2026-10-06T05:02:00.000Z" });
  const laterReset = stop({ kind: "reset", resetAt: new Date("2026-10-06T07:00:00.000Z") });
  // Delayed stop that saw null or an earlier row r1 must not rewrite replacement r2.
  assert.equal(replan(replacement, laterReset, { seenRowId: null }), null);
  assert.equal(replan(replacement, laterReset, { seenRowId: "r1" }), null);
  // Stop targeting r2 itself replans normally.
  assert.equal(written(replan(replacement, laterReset, { seenRowId: "r2" })).resetAt, "2026-10-06T07:00:00.000Z");
  // Stop with a strictly later user message supersedes r2 even with a different seenRowId.
  const newer = replan(replacement, { ...laterReset, baseline: LATER }, { seenRowId: "r1" });
  assert.equal(ended(newer), "new_message");
  assert.equal(written(newer).baseline, LATER);
});

test("a plan that changes any field is written, and one that changes none is not", () => {
  const stored = written(replan(null, reset));
  assert.equal(replan(stored, reset), null);
  assert.ok(replan(stored, { ...reset, background: true })?.write, "even only the background flag");
});

test("a stop for one provider never replans, replaces, or counts attempts against another provider's row", () => {
  for (const state of ["pending", "sent", "sending"] as const) {
    const codexRow = job({ provider: "codex", state, attempts: 2, retries: 1, identity: "codex-acct" });
    assert.equal(replan(codexRow, { ...reset, provider: "claude", baseline: LATER, identity: "claude-acct" }), null, `replan ${state}`);
    assert.equal(replanOverload(codexRow, { id: "r2", agentId: "a1", provider: "claude", at: AT, baseline: LATER }, () => 0.5), null, `replanOverload ${state}`);
  }
});

test("replan with replaceOldProvider atomically replaces an obsolete pending or sent row fresh, while leaving sending intact", () => {
  const oldPending = job({
    id: "old-1", provider: "claude", state: "pending", attempts: 3, retries: 2,
    identity: "claude-acct", model: "claude-a", note: "old note", enabled: false, userChosenTime: true,
  });
  const replacedPending = replan(oldPending, { ...reset, provider: "codex", identity: "codex-acct", model: "gpt-a" }, { replaceOldProvider: true });
  assert.equal(ended(replacedPending), "provider_changed");
  const nextFromPending = written(replacedPending);
  assert.deepEqual(
    [nextFromPending.id, nextFromPending.provider, nextFromPending.attempts, nextFromPending.retries, nextFromPending.identity, nextFromPending.model, nextFromPending.note, nextFromPending.enabled, nextFromPending.userChosenTime],
    ["r2", "codex", 0, 0, "codex-acct", "gpt-a", undefined, true, undefined],
  );

  const oldSent = job({ id: "old-2", provider: "claude", state: "sent", attempts: 4, retries: 2 });
  const replacedSent = replan(oldSent, { ...reset, provider: "codex" }, { replaceOldProvider: true });
  assert.equal(ended(replacedSent), null, "old sent row clears quietly");
  const nextFromSent = written(replacedSent);
  assert.deepEqual([nextFromSent.id, nextFromSent.provider, nextFromSent.attempts, nextFromSent.retries], ["r2", "codex", 0, 0]);

  const oldSending = job({ id: "old-3", provider: "claude", state: "sending", attempts: 1 });
  assert.equal(replan(oldSending, { ...reset, provider: "codex" }, { replaceOldProvider: true }), null, "active send keeps its claim");
});

test("after a sent continue, or one being sent, a stop counts once, takes the new account, and gives up at the limits", () => {
  for (const state of ["sent", "sending"] as const) {
    const previous = job({ state, attempts: 2, retries: 1, identity: "account-a", note: "sent already", enabled: false });
    const next = written(replan(previous, { ...retry, identity: "account-b" }));
    assert.deepEqual([next.attempts, next.retries, next.dueAt, next.identity, next.note, next.enabled], [3, 2, "2026-10-06T03:30:00.000Z", "account-b", undefined, true], state);
  }
  assert.deepEqual([written(replan(null, retry)).attempts, written(replan(null, retry)).retries], [0, 1]);
  assert.equal(written(replan(job({ state: "sent", retries: 1 }), reset)).retries, 0, "a reset plan starts the retries over");
  assert.equal(ended(replan(job({ state: "sent", attempts: 23 }), reset)), "attempts");
  assert.equal(ended(replan(job({ state: "sent", retries: 3 }), retry)), "retries");
});

test("a reservation keeps its id when planned again, and a new one gets the stop's", () => {
  assert.equal(written(replan(job(), reset)).id, "r1");
  assert.equal(written(replan(null, reset)).id, "r2");
  assert.equal(written(replan(job({ state: "sent" }), reset)).id, "r2");
  assert.equal(written(replan(job(), { ...reset, baseline: LATER })).id, "r2", "a new message replaces it");
});

test("a pin matches the same reservation, at the same time when it names one, until it is being sent", () => {
  assert.equal(pinned(job(), { id: "r1", dueAt: "2026-10-06T05:02:00.000Z" }), "pending");
  assert.equal(pinned(job(), { id: "r1", dueAt: "2026-10-06T05:12:00.000Z" }), "changed", "moved");
  assert.equal(pinned(job(), { id: "r1" }), "pending", "a pin without a time follows the reservation");
  assert.equal(pinned(job(), { id: "r2" }), "changed", "replaced");
  assert.equal(pinned(null, { id: "r1" }), "changed");
  assert.equal(pinned(job({ state: "sending" }), { id: "r1" }), "sending");
  assert.equal(pinned(job({ state: "sent" }), { id: "r1" }), "changed");
});

test("an attempt's row is the same only with the same id and the fields it checked", () => {
  assert.ok(isSameJob(job({ note: "x", enabled: false }), job()), "the note and the switch don't count");
  assert.ok(!isSameJob(job({ id: "r2" }), job()));
  assert.ok(!isSameJob(job({ dueAt: "2026-10-06T06:00:00.000Z" }), job()));
});

test("each user change touches only its own fields", () => {
  const base = job({ note: "x", userChosenTime: true, enabled: false });
  assert.deepEqual(switched(base, true), { ...base, enabled: true });
  assert.deepEqual(noted(base, ""), { ...base, note: undefined });
  assert.deepEqual(rescheduled(job(), "2026-10-06T06:00:00.000Z"), { ...job(), dueAt: "2026-10-06T06:00:00.000Z", enabled: true, userChosenTime: true });
});

test("a postponement makes the time the plan's again, and a renewal starts the retries over", () => {
  const base = job({ userChosenTime: true, retries: 2, identity: undefined, note: "x" });
  const renewed = postponed(base, { renewsAt: RESET, identity: "account-a", at: AT });
  assert.deepEqual([renewed.dueAt, renewed.resetAt, renewed.retries, renewed.userChosenTime, renewed.identity, renewed.note, renewed.waiting],
    ["2026-10-06T05:02:00.000Z", RESET.toISOString(), 0, undefined, "account-a", "x", undefined]);
  const check = postponed(base, { renewsAt: null, waiting: "usage", at: AT });
  assert.deepEqual([check.dueAt, check.retries, check.waiting], ["2026-10-06T03:15:00.000Z", 2, "usage"]);
});

test("a sent continue keeps its id and drops what the user set for it", () => {
  const done = sent(job({ state: "sending", note: "x", userChosenTime: true }));
  assert.deepEqual([done.id, done.state, done.note, done.userChosenTime], ["r1", "sent", undefined, undefined]);
});

test("verification metadata on a held check binds an unset identity and updates launch without touching schedule fields", () => {
  const base = job({ enabled: false, note: "keep", userChosenTime: true, waiting: "usage", retries: 2 });
  const launch = { env: { XDG_DATA_HOME: "/tmp/oc" }, authEnv: {} };
  const bound = verified(base, { identity: "account-a", launch });
  assert.ok(bound);
  assert.deepEqual(bound, { ...base, identity: "account-a", launch });
  assert.equal(verified(bound, { identity: "account-b" }), undefined, "an already bound identity is kept and causes no write");
  assert.equal(verified(base, {}), undefined, "empty verification metadata causes no write");
});

test("capacity stages keep pending jobs, advance only after sending, and share the total bound", () => {
  const first = written(replanOverload(null, reset, () => 0.5));
  assert.deepEqual([first.kind, first.overloadStep, first.attempts, first.dueAt], ["overload", 1, 0, "2026-10-06T03:03:00.000Z"]);
  for (const current of [job(), first]) assert.equal(replanOverload(current, reset, () => { throw Error("no resampling"); }), null);
  for (const state of ["sent", "sending"] as const) {
    const second = written(replanOverload({ ...first, state }, reset, () => 0.5));
    const third = written(replanOverload({ ...second, state }, reset, () => 0.5));
    assert.deepEqual([second.overloadStep, second.attempts, second.dueAt], [2, 1, "2026-10-06T03:10:00.000Z"]);
    assert.deepEqual([third.overloadStep, third.attempts, third.dueAt], [3, 2, "2026-10-06T03:25:00.000Z"]);
    assert.equal(ended(replanOverload({ ...third, state }, reset, () => 0.5)), "overload_retries");
    assert.equal(ended(replanOverload({ ...first, state, attempts: 23 }, reset, () => 0.5)), "attempts");
    const fromLimit = written(replanOverload(job({ state, attempts: 6, retries: 3 }), reset, () => 0.5));
    assert.deepEqual([fromLimit.overloadStep, fromLimit.attempts, fromLimit.retries], [1, 7, 3]);
    assert.equal(ended(replan({ ...fromLimit, state }, retry)), "retries");
    const midLimit = written(replanOverload(job({ state, attempts: 1, retries: 1 }), reset, () => 0.5));
    assert.equal(written(replan({ ...midLimit, state }, retry)).retries, 2);
    const toLimit = written(replan({ ...third, state }, retry));
    assert.deepEqual([toLimit.kind, toLimit.overloadStep, toLimit.attempts, toLimit.retries], [undefined, undefined, 3, 1]);
  }
});

test("a pending overload becomes a limit without consuming a continue and preserves user choices", () => {
  const pending = { ...written(replanOverload(null, reset, () => 0.5)), note: "remember", enabled: false, userChosenTime: true as const, dueAt: "2026-10-06T09:00:00.000Z" };
  const next = written(replan(pending, reset));
  assert.deepEqual([next.id, next.kind, next.overloadStep, next.attempts, next.note, next.enabled, next.dueAt],
    [pending.id, undefined, undefined, 0, "remember", false, pending.dueAt]);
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
    assert.deepEqual([next.kind, next.overloadStep, next.attempts, next.retries], [undefined, undefined, 0, 0]);
  }
});
