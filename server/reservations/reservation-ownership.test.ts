import assert from "node:assert/strict";
import test from "node:test";
import { claimEligible, finishClaim, retirement, scanWaits, turnOwns, type Retire } from "./reservation";
import type { ResumeJob } from "./reservation-row";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../../shared/settings";

// Which stored reservation a change may act on. Each kind of change has its own rule: a turn event
// acts on the row it saw, a due-time attempt on the row it checked, a sweep on whatever matches,
// a send on its own claim.

const T1 = "2026-10-06T01:00:00.000Z";
const T1_TEXT = "2026-10-06T01:00:00Z"; // the same instant, written differently
const T2 = "2026-10-06T02:00:00.000Z";
const T0 = "2026-10-06T00:00:00.000Z";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "A", agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: T1,
  stoppedAt: "2026-10-06T01:30:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const off = (...providers: string[]): ProviderSettings => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: providers });
const bgOff: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: false };
const bgOn: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
const of = (current: ResumeJob | null, request: Retire) => retirement(current, request);

test("nothing is retired from an empty slot", () => {
  for (const request of [
    { kind: "archived" }, { kind: "interrupted" }, { kind: "checked", checked: job() }, { kind: "turnPending", seen: job() },
  ] as Retire[]) assert.equal(of(null, request), "kept");
});

test("an ordinary finish follows the seen reservation only with its literal baseline and the expected state", () => {
  const seen = job();
  assert.equal(of(job({ dueAt: "2026-10-06T09:00:00.000Z" }), { kind: "turnPending", seen }), "removed");
  assert.equal(of(job({ baseline: T0 }), { kind: "turnPending", seen }), "kept");
  assert.equal(of(job({ baseline: T2 }), { kind: "turnPending", seen }), "kept");
  assert.equal(of(job({ baseline: T1_TEXT }), { kind: "turnPending", seen }), "kept");
  assert.equal(of(job({ id: "B" }), { kind: "turnPending", seen }), "kept");
  assert.equal(of(job({ state: "sent" }), { kind: "turnPending", seen }), "kept");
  assert.equal(of(job({ state: "sending" }), { kind: "turnPending", seen }), "kept");
  assert.equal(of(job(), { kind: "turnPending", seen: null }), "kept");
});

test("a finished turn clears its seen sent record quietly, and nothing else", () => {
  const seen = job({ state: "sent" });
  assert.equal(of(job({ state: "sent" }), { kind: "turnSent", seen }), "cleared");
  assert.equal(of(job({ state: "pending" }), { kind: "turnSent", seen }), "kept");
  assert.equal(of(job({ state: "sending" }), { kind: "turnSent", seen }), "kept");
  assert.equal(of(job({ state: "sent", id: "B" }), { kind: "turnSent", seen }), "kept");
  assert.equal(of(job({ state: "sent", baseline: T2 }), { kind: "turnSent", seen }), "kept");
});

test("a newer message judges the row as it is now, against the current baseline", () => {
  const seen = job();
  assert.equal(of(job({ baseline: "2026-10-06T01:30:00.000Z" }), { kind: "newer", seen, marker: T2 }), "removed");
  assert.equal(of(job({ baseline: null }), { kind: "newer", seen, marker: T2 }), "removed");
  assert.equal(of(job({ baseline: T2 }), { kind: "newer", seen, marker: T2 }), "kept");
  assert.equal(of(job({ baseline: "2026-10-06T03:00:00.000Z" }), { kind: "newer", seen, marker: T2 }), "kept");
  assert.equal(of(job({ id: "B", baseline: T0 }), { kind: "newer", seen, marker: T2 }), "kept");
  assert.equal(of(job({ state: "sending", baseline: T0 }), { kind: "newer", seen, marker: T2 }), "kept");
  assert.equal(of(job({ state: "sent", baseline: T0 }), { kind: "newer", seen, marker: T2 }), "kept");
});

test("an API billing stop from a turn removes its seen pending row and clears its seen sent record, on its provider only", () => {
  const seen = { row: job(), initialMarker: T1 };
  const api = (provider = "codex"): Retire => ({ kind: "api", provider, seen });
  assert.equal(of(job(), api()), "removed");
  assert.equal(of(job({ baseline: T0 }), api()), "removed");
  assert.equal(of(job({ baseline: T1_TEXT }), api()), "removed");
  assert.equal(of(job({ baseline: T2 }), api()), "kept");
  assert.equal(of(job({ id: "B" }), api()), "kept");
  assert.equal(of(job({ state: "sent" }), api()), "cleared");
  assert.equal(of(job({ state: "sent", id: "B" }), api()), "kept");
  assert.equal(of(job({ state: "sending" }), api()), "kept");
  assert.equal(of(job({ provider: "claude" }), api()), "kept");
  assert.equal(of(job({ provider: "claude", state: "sent" }), api()), "kept");
  assert.equal(of(job(), { kind: "api", provider: "codex", seen: { row: null, initialMarker: null } }), "kept");
});

test("an API billing stop found by the startup scan acts on its provider's row whatever its id", () => {
  const api: Retire = { kind: "api", provider: "codex" };
  assert.equal(of(job({ id: "B", baseline: T2 }), api), "removed");
  assert.equal(of(job({ state: "sent", id: "B" }), api), "cleared");
  assert.equal(of(job({ state: "sending" }), api), "kept");
  assert.equal(of(job({ provider: "claude" }), api), "kept");
});

test("a due-time cancel acts only on the row it checked, ignoring the switch and the note", () => {
  const checked = job();
  assert.equal(of(job({ enabled: false, note: "keep going" }), { kind: "checked", checked }), "removed");
  for (const change of [
    { id: "B" }, { state: "sending" as const }, { dueAt: "2026-10-06T09:00:00.000Z" }, { resetAt: T2 }, { identity: "x" },
    { model: "m" }, { kind: "overload" as const }, { overloadStep: 1 }, { retries: 1 }, { waiting: "usage" as const },
    { baseline: T2 }, { stoppedAt: T2 },
  ] as Partial<ResumeJob>[]) {
    assert.equal(of(job(change), { kind: "checked", checked }), "kept", JSON.stringify(change));
  }
});

test("a skip needs the checked row still turned off, so turning it back on wins", () => {
  const checked = job({ enabled: false });
  assert.equal(of(job({ enabled: false }), { kind: "checkedSkip", checked }), "removed");
  assert.equal(of(job({ enabled: true }), { kind: "checkedSkip", checked }), "kept");
  assert.equal(of(job({ enabled: false, dueAt: "2026-10-06T09:00:00.000Z" }), { kind: "checkedSkip", checked }), "kept");
});

test("archiving removes any pending reservation, clears a sent record quietly, and lets a send finish", () => {
  assert.equal(of(job({ id: "B" }), { kind: "archived" }), "removed");
  assert.equal(of(job({ state: "sent" }), { kind: "archived" }), "cleared");
  assert.equal(of(job({ state: "sending" }), { kind: "archived" }), "kept");
});

test("recovery drops the send it found, not one that replaced it since", () => {
  const found = { kind: "interrupted", id: "A", claimId: "c1" } as const;
  assert.equal(of(job({ state: "sending", claimId: "c1" }), found), "removed");
  assert.equal(of(job({ state: "sending", claimId: "c2" }), found), "kept");
  assert.equal(of(job({ state: "sending", claimId: "c1", id: "B" }), found), "kept");
  assert.equal(of(job(), found), "kept");
  assert.equal(of(job({ state: "sent" }), found), "kept");
  // A row an older version claimed has no claim ID, which matches only another without one.
  const legacy = { kind: "interrupted", id: "A", claimId: undefined } as const;
  assert.equal(of(job({ state: "sending" }), legacy), "removed");
  assert.equal(of(job({ state: "sending", claimId: "c2" }), legacy), "kept");
});

test("turning a provider off sweeps pending rows of a disabled provider; with an id, only that reservation", () => {
  assert.equal(of(job({ id: "B" }), { kind: "providerOff", settings: off("codex") }), "removed");
  assert.equal(of(job(), { kind: "providerOff", settings: off("claude") }), "kept");
  assert.equal(of(job({ state: "sent" }), { kind: "providerOff", settings: off("codex") }), "kept");
  assert.equal(of(job({ state: "sending" }), { kind: "providerOff", settings: off("codex") }), "kept");
  assert.equal(of(job(), { kind: "providerOff", settings: off("codex"), id: "A" }), "removed");
  assert.equal(of(job({ id: "B" }), { kind: "providerOff", settings: off("codex"), id: "A" }), "kept");
});

test("after a plan, the background switch already read as off retires the named background reservation without reading it again", () => {
  assert.equal(of(job({ background: true }), { kind: "backgroundOff", id: "A" }), "removed");
  assert.equal(of(job({ background: true, id: "B" }), { kind: "backgroundOff", id: "A" }), "kept");
  assert.equal(of(job({ background: false }), { kind: "backgroundOff", id: "A" }), "kept");
  assert.equal(of(job({ background: true, state: "sending" }), { kind: "backgroundOff", id: "A" }), "kept");
});

test("reconciliation retires only the named background reservation while the latest settings it read keep the switch off", () => {
  assert.equal(of(job({ background: true }), { kind: "backgroundOff", settings: bgOff, id: "A" }), "removed");
  assert.equal(of(job({ background: true, id: "B" }), { kind: "backgroundOff", settings: bgOff, id: "A" }), "kept");
  assert.equal(of(job({ background: false }), { kind: "backgroundOff", settings: bgOff, id: "A" }), "kept");
  assert.equal(of(job({}), { kind: "backgroundOff", settings: bgOff, id: "A" }), "kept");
  assert.equal(of(job({ background: true }), { kind: "backgroundOff", settings: bgOn, id: "A" }), "kept");
  assert.equal(of(job({ background: true, state: "sending" }), { kind: "backgroundOff", settings: bgOff, id: "A" }), "kept");
});

test("turning Labs off sweeps pending overload retries, even turned-off ones; with an id, only that reservation", () => {
  assert.equal(of(job({ kind: "overload", id: "B", enabled: false }), { kind: "overloadOff" }), "removed");
  assert.equal(of(job({ kind: undefined }), { kind: "overloadOff" }), "kept");
  assert.equal(of(job({ kind: "overload", state: "sending" }), { kind: "overloadOff" }), "kept");
  assert.equal(of(job({ kind: "overload" }), { kind: "overloadOff", id: "A" }), "removed");
  assert.equal(of(job({ kind: "overload", id: "B" }), { kind: "overloadOff", id: "A" }), "kept");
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
  assert.equal(scanWaits(job({ state: "sending", provider: "claude" }), "codex"), true);
  assert.equal(scanWaits(job(), "codex"), true);
  assert.equal(scanWaits(job({ provider: "claude" }), "codex"), false);
  assert.equal(scanWaits(job({ state: "sent" }), "codex"), false);
  assert.equal(scanWaits(null, "codex"), false);
  assert.equal(scanWaits(undefined, "codex"), false);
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
  for (const other of [job({ state: "sending", claimId: "c2" }), job({ state: "sending", claimId: "c1", id: "B" }), job({ state: "sent", claimId: "c1" }), job(), null]) {
    for (const action of ["restore", "failed", "sent"] as const) assert.equal(finishClaim(other, ticket, action), undefined);
  }
});
