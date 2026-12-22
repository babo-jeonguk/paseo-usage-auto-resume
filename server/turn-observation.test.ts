import assert from "node:assert/strict";
import test from "node:test";
import { createMarkerLedger } from "./turn-observation";
import type { ResumeJob } from "./store";

// The user-message times one ended turn observes across its reads, and the one retirement of the
// pending reservation they can justify.

const T1 = "2026-10-06T01:00:00.000Z";
const T2 = "2026-10-06T02:00:00.000Z";
const T3 = "2026-10-06T03:00:00.000Z";
const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "A", agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: T1,
  stoppedAt: "2026-10-06T01:30:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
function retirer(results: boolean[] = []) {
  const calls: Array<{ id: string; marker: string }> = [];
  const retire = async (row: ResumeJob, marker: string) => { calls.push({ id: row.id, marker }); return results.shift() ?? false; };
  return { calls, retire };
}

test("the latest marker only moves forward in time, and an observed null is not the same as none", () => {
  const ledger = createMarkerLedger({ seenRow: null, initialMarker: undefined, latestMarker: undefined }, retirer().retire);
  assert.equal(ledger.latestMarker, undefined);
  ledger.observe(null);
  assert.equal(ledger.latestMarker, null);
  ledger.observe(T2);
  assert.equal(ledger.latestMarker, T2);
  ledger.observe(T1);
  assert.equal(ledger.latestMarker, T2);
  ledger.observe(null);
  assert.equal(ledger.latestMarker, T2);
  ledger.observe(T3);
  assert.equal(ledger.latestMarker, T3);
});

test("a marker advanced only past an initial marker that was observed", () => {
  const unobserved = createMarkerLedger({ seenRow: null, initialMarker: undefined, latestMarker: undefined }, retirer().retire);
  unobserved.observe(T3);
  assert.equal(unobserved.advanced(), false);
  const observed = createMarkerLedger({ seenRow: null, initialMarker: T1, latestMarker: T1 }, retirer().retire);
  assert.equal(observed.advanced(), false);
  observed.observe(T1);
  assert.equal(observed.advanced(), false);
  observed.observe(T2);
  assert.equal(observed.advanced(), true);
  const fromNull = createMarkerLedger({ seenRow: null, initialMarker: null, latestMarker: null }, retirer().retire);
  fromNull.observe(T1);
  assert.equal(fromNull.advanced(), true);
});

test("an initial marker the first read missed is repaired once, and an observed one never is", () => {
  const missed = createMarkerLedger({ seenRow: null, initialMarker: undefined, latestMarker: undefined }, retirer().retire);
  missed.repairInitial(T2);
  assert.equal(missed.initialMarker, T2);
  missed.repairInitial(T3);
  assert.equal(missed.initialMarker, T2);
  const observedNull = createMarkerLedger({ seenRow: null, initialMarker: null, latestMarker: null }, retirer().retire);
  observedNull.repairInitial(T2);
  assert.equal(observedNull.initialMarker, null);
});

test("the planning baseline is the initial marker, with an unobserved one as null", () => {
  assert.equal(createMarkerLedger({ seenRow: null, initialMarker: undefined, latestMarker: undefined }, retirer().retire).baseline(), null);
  assert.equal(createMarkerLedger({ seenRow: null, initialMarker: T1, latestMarker: T1 }, retirer().retire).baseline(), T1);
});

test("a newer message is one verified later than the seen pending reservation's baseline", () => {
  const newer = (seenRow: ResumeJob | null, latest: string | null | undefined) =>
    createMarkerLedger({ seenRow, initialMarker: T1, latestMarker: latest }, retirer().retire).newer();
  assert.equal(newer(job(), T2), true);
  assert.equal(newer(job({ baseline: null }), T1), true);
  assert.equal(newer(job(), T1), false);
  assert.equal(newer(job(), null), false);
  assert.equal(newer(job(), undefined), false);
  assert.equal(newer(job({ state: "sent" }), T2), false);
  assert.equal(newer(null, T2), false);
});

test("nothing is retired without a newer message on a seen pending reservation", async () => {
  for (const [seenRow, latest] of [[job(), T1], [job({ state: "sent" }), T2], [null, T2], [job(), null]] as const) {
    const { calls, retire } = retirer();
    await createMarkerLedger({ seenRow, initialMarker: T1, latestMarker: latest }, retire).retireNewer();
    assert.deepEqual(calls, []);
  }
});

test("a failed retirement is not retried for the same marker, but a later verified marker tries again", async () => {
  const { calls, retire } = retirer([false, false]);
  const ledger = createMarkerLedger({ seenRow: job(), initialMarker: T1, latestMarker: T2 }, retire);
  await ledger.retireNewer();
  await ledger.retireNewer();
  assert.deepEqual(calls, [{ id: "A", marker: T2 }]);
  ledger.observe(T3);
  await ledger.retireNewer();
  assert.deepEqual(calls, [{ id: "A", marker: T2 }, { id: "A", marker: T3 }]);
});

test("a successful retirement is final", async () => {
  const { calls, retire } = retirer([true]);
  const ledger = createMarkerLedger({ seenRow: job(), initialMarker: T1, latestMarker: T2 }, retire);
  await ledger.retireNewer();
  ledger.observe(T3);
  await ledger.retireNewer();
  assert.deepEqual(calls, [{ id: "A", marker: T2 }]);
});

test("the attempt is recorded before the removal is awaited, so an overlapping call does not repeat it", async () => {
  let release!: (value: boolean) => void;
  const calls: string[] = [];
  const ledger = createMarkerLedger({ seenRow: job(), initialMarker: T1, latestMarker: T2 }, (_row, marker) => {
    calls.push(marker);
    return new Promise<boolean>((resolve) => { release = resolve; });
  });
  const first = ledger.retireNewer();
  await ledger.retireNewer();
  release(false);
  await first;
  assert.deepEqual(calls, [T2]);
});

test("whether a newer message was seen does not depend on the retirement succeeding", async () => {
  const ledger = createMarkerLedger({ seenRow: job(), initialMarker: T1, latestMarker: T2 }, retirer([false]).retire);
  await ledger.retireNewer();
  assert.equal(ledger.newer(), true);
});
