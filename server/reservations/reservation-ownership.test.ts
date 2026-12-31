import assert from "node:assert/strict";
import test from "node:test";
import { claimEligible, finishClaim, scanWaits, turnOwns } from "./reservation";
import type { ResumeJob } from "./reservation-row";

const T1 = "2026-10-06T01:00:00.000Z";
const T1_TEXT = "2026-10-06T01:00:00Z";
const T2 = "2026-10-06T02:00:00.000Z";
const T0 = "2026-10-06T00:00:00.000Z";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "A",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: "2026-10-06T05:02:00.000Z",
  baseline: T1,
  stoppedAt: "2026-10-06T01:30:00.000Z",
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});

test("a turn's plan owns the row it saw unless it was replaced or planned for a newer message", () => {
  const seen = { row: job(), initialMarker: T1 };
  assert.equal(turnOwns(job(), seen), true);
  assert.equal(turnOwns(job({ baseline: T0 }), seen), true);
  assert.equal(turnOwns(job({ baseline: T1_TEXT }), seen), true);
  assert.equal(turnOwns(job({ state: "sending" }), seen), true);
  assert.equal(turnOwns(job({ baseline: T2 }), seen), false);
  assert.equal(turnOwns(job({ id: "B" }), seen), false);
});

test("an empty slot belongs to a turn that saw it empty, or to a strictly newer prompt after its pending row went", () => {
  assert.equal(turnOwns(null, { row: null, initialMarker: T1 }), true);
  assert.equal(turnOwns(job(), { row: null, initialMarker: T1 }), false);
  assert.equal(turnOwns(null, { row: job(), initialMarker: T2 }), true);
  assert.equal(turnOwns(null, { row: job(), initialMarker: T1 }), false);
  assert.equal(turnOwns(null, { row: job(), initialMarker: null }), false);
  assert.equal(turnOwns(null, { row: job(), initialMarker: undefined }), false);
  assert.equal(turnOwns(null, { row: job({ state: "sent" }), initialMarker: T2 }), false);
});

test("a missed stop waits for a reservation being sent or pending for its provider", () => {
  const stop = { provider: "codex", baseline: T2 };
  assert.equal(scanWaits(job({ state: "sending", provider: "claude" }), stop), true);
  assert.equal(scanWaits(job(), stop), true);
  assert.equal(scanWaits(job({ provider: "claude" }), stop), false);
  assert.equal(scanWaits(job({ state: "sent" }), stop), false);
  assert.equal(scanWaits(null, stop), false);
});

test("a claim needs the checked row; the tick also needs it turned on, Resume now does not", () => {
  const checked = job();
  assert.equal(claimEligible(job(), checked, "auto"), true);
  assert.equal(claimEligible(job({ enabled: false }), checked, "auto"), false);
  assert.equal(claimEligible(job({ enabled: false, note: "n" }), checked, "manual"), true);
  assert.equal(claimEligible(job({ dueAt: "2026-10-06T09:00:00.000Z" }), checked, "manual"), false);
  assert.equal(claimEligible(null, checked, "manual"), false);
});

test("only the winning send can restore, remove or finish its claim", () => {
  const prior = job({ note: "go on", userChosenTime: true, enabled: false } as Partial<ResumeJob>);
  const ticket = { prior, claimId: "c1" };
  const mine = job({ state: "sending", claimId: "c1", note: "go on" });
  assert.deepEqual(finishClaim(mine, ticket, "restore"), prior);
  assert.equal(finishClaim(mine, ticket, "failed"), null);
  const done = finishClaim(mine, ticket, "sent");
  assert.equal(done?.state, "sent");
  assert.equal(done?.claimId, undefined);
  assert.equal(done?.note, undefined);
  for (const other of [
    job({ state: "sending", claimId: "c2" }),
    job({ state: "sending", claimId: "c1", id: "B" }),
    job({ state: "sent", claimId: "c1" }),
    job(),
    null,
  ]) {
    for (const action of ["restore", "failed", "sent"] as const)
      assert.equal(finishClaim(other, ticket, action), undefined);
  }
});
