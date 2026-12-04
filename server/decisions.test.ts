import assert from "node:assert/strict";
import test from "node:test";
import { agentGate, turnAction, type TurnEvent, type TurnObservation } from "./decisions";
import type { AgentObservation, QueueState } from "./observation";
import type { PaseoAgent } from "./paseo-types";
import type { ResumeJob } from "./store";

// One case per cell of the table in docs/behavior.md.

const BASELINE = "2026-10-06T02:00:00.000Z";
const LATER = "2026-10-06T03:00:00.000Z";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1", agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: BASELINE,
  attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const agent = (fields: Partial<PaseoAgent> = {}) => ({
  id: "a1", provider: "codex", status: "idle", lastUserMessageAt: BASELINE, pendingPermissions: [],
  attentionReason: null, archivedAt: null, activeTurn: null, ...fields,
}) as PaseoAgent;
const observed = (
  fields: Partial<PaseoAgent> = {},
  extra: { lastUserMessageAt?: string | null; queue?: QueueState; recovering?: boolean; turnActive?: boolean; timelineUnavailable?: boolean } = {},
): AgentObservation => {
  const snapshot = agent(fields);
  return {
    agent: snapshot,
    lastUserMessageAt: extra.lastUserMessageAt !== undefined ? extra.lastUserMessageAt : (snapshot.lastUserMessageAt ?? null),
    queue: extra.queue ?? "empty",
    recovering: extra.recovering ?? false,
    turnActive: extra.turnActive ?? false,
    timelineUnavailable: extra.timelineUnavailable ?? false,
  };
};
const turn = (snapshot: PaseoAgent | null, extra: Omit<TurnObservation, "agent"> = {}): TurnObservation => ({
  agent: snapshot,
  ...extra,
});
const reason = (action: { cancel?: { reason: string } }) => action.cancel?.reason ?? null;
/** The gate's cancel reason, or its wait/skip/go-on result. */
const gate = (row: ResumeJob, obs: AgentObservation | null, mode: "auto" | "manual" = "auto") => {
  const result = agentGate(row, obs, mode, "codex");
  return result && typeof result === "object" ? result.reason : result;
};

test("turn events: a new message cancels a pending reservation first, and a limit still plans its own", () => {
  const message = turn(agent({ lastUserMessageAt: LATER }));
  for (const event of ["started", "finished", "failed", "stopped"] as TurnEvent[]) {
    const action = turnAction(job(), message, event);
    assert.deepEqual([reason(action), action.schedules], ["new_message", false], event);
  }
  assert.equal(reason(turnAction(job(), message, "limit")), "new_message");
  assert.equal(turnAction(job(), message, "limit").schedules, true);
});

test("turn events without a new message: only a finished turn ends a pending reservation", () => {
  const idle = turn(agent());
  assert.deepEqual(turnAction(job(), idle, "started"), { schedules: false });
  assert.equal(reason(turnAction(job(), idle, "finished")), "turn_finished");
  assert.deepEqual(turnAction(job(), idle, "failed"), { schedules: false }, "a failure without a limit is not progress");
  assert.deepEqual(turnAction(job(), idle, "stopped"), { schedules: false });
  assert.deepEqual(turnAction(job(), idle, "limit"), { schedules: true });
});

test("turn events: an agent that could not be read never cancels for a message", () => {
  assert.deepEqual(turnAction(job(), turn(null), "started"), { schedules: false });
  assert.equal(reason(turnAction(job(), turn(null), "finished")), "turn_finished");
});

test("turn events: a sent record is cleared only by a finished turn, and a limit plans anew", () => {
  assert.deepEqual(turnAction(job({ state: "sending" }), turn(null), "finished"), { schedules: false }, "a continue being sent keeps its claim");
  for (const state of ["sent", "sending"] as const) {
    const row = job({ state });
    if (state === "sent") assert.deepEqual(turnAction(row, turn(null), "finished"), { clearSent: true });
    for (const event of ["started", "failed", "stopped"] as TurnEvent[]) assert.deepEqual(turnAction(row, turn(null), event), { schedules: false });
    assert.deepEqual(turnAction(row, turn(agent({ lastUserMessageAt: LATER })), "limit"), { schedules: true }, "only a pending reservation is canceled");
  }
});

test("turn events: with no reservation, only a limit plans one", () => {
  for (const event of ["started", "finished", "failed", "stopped"] as TurnEvent[]) assert.deepEqual(turnAction(null, turn(agent()), event), { schedules: false });
  assert.deepEqual(turnAction(null, turn(agent()), "limit"), { schedules: true });
});

test("a message counts only when it is later than the baseline", () => {
  assert.equal(reason(turnAction(job(), turn(agent({ lastUserMessageAt: "2026-10-06T01:00:00.000Z" })), "started")), null, "an older snapshot");
  assert.equal(reason(turnAction(job(), turn(agent({ lastUserMessageAt: null })), "started")), null);
  assert.equal(reason(turnAction(job({ baseline: null }), turn(agent()), "started")), "new_message");
  assert.equal(reason(turnAction(job(), turn(agent({ lastUserMessageAt: BASELINE }), { lastUserMessageAt: LATER }), "started")), "new_message", "synthesized timeline timestamp");
});

test("turn events after a provider switch never schedule on or clear the new provider", () => {
  const codexLive = agent({ provider: "codex" });
  const claudePending = job({ provider: "claude" });
  const claudeSent = job({ provider: "claude", state: "sent" });
  const codexPending = job({ provider: "codex" });
  const codexSent = job({ provider: "codex", state: "sent" });

  // Stale claude limit after switch to codex: never schedules codex.
  assert.deepEqual(turnAction(null, turn(codexLive, { eventProvider: "claude" }), "limit"), { schedules: false });
  assert.deepEqual(turnAction(null, turn(codexLive, { eventProvider: "claude" }), "overload"), { schedules: false });

  // Stale claude event with old claude row still stored: retires old row as provider_changed, never schedules codex.
  const staleLimitOldRow = turnAction(claudePending, turn(codexLive, { eventProvider: "claude" }), "limit");
  assert.equal(reason(staleLimitOldRow), "provider_changed");
  assert.equal(staleLimitOldRow.schedules, false);
  assert.deepEqual(turnAction(claudeSent, turn(codexLive, { eventProvider: "claude" }), "finished"), { clearSent: true, schedules: false });

  // Stale claude event after codex already has its own pending or sent row: leaves codex row untouched.
  for (const event of ["started", "finished", "failed", "stopped", "limit", "overload"] as TurnEvent[]) {
    assert.deepEqual(turnAction(codexPending, turn(codexLive, { eventProvider: "claude", lastUserMessageAt: LATER }), event), { schedules: false }, event);
    assert.deepEqual(turnAction(codexSent, turn(codexLive, { eventProvider: "claude" }), event), { schedules: false }, event);
  }
  assert.deepEqual(turnAction(codexPending, turn(null, { eventProvider: "claude" }), "finished"), { schedules: false });
  assert.deepEqual(turnAction(codexSent, turn(null, { eventProvider: "claude" }), "finished"), { schedules: false });

  // New codex turn while an old claude reservation is still stored: retires old claude row as provider_changed
  // even when a newer user message is also present, and schedules codex when limited.
  const newProviderStart = turnAction(claudePending, turn(codexLive, { eventProvider: "codex", lastUserMessageAt: LATER }), "started");
  assert.equal(reason(newProviderStart), "provider_changed");
  assert.equal(newProviderStart.schedules, false);
  const newProviderLimit = turnAction(claudePending, turn(codexLive, { eventProvider: "codex", lastUserMessageAt: LATER }), "limit");
  assert.equal(reason(newProviderLimit), "provider_changed");
  assert.equal(newProviderLimit.schedules, true);
  assert.deepEqual(turnAction(claudeSent, turn(codexLive, { eventProvider: "codex" }), "started"), { clearSent: true, schedules: false });
  assert.deepEqual(turnAction(claudeSent, turn(codexLive, { eventProvider: "codex" }), "limit"), { clearSent: true, schedules: true });
});

test("due-time checks 3 to 8 run in the table's order", () => {
  const off = job({ enabled: false });
  assert.equal(gate(off, null), "agent_missing");
  assert.equal(gate(off, observed({ archivedAt: LATER, status: "running" })), "archived", "3 comes before a turn");
  assert.equal(gate(off, observed({ provider: "claude" })), "provider_changed");
  assert.equal(gate(off, observed({}, { queue: "provider_switch" })), "provider_changed", "queued provider switch cancels in step 3");
  assert.equal(gate(job({ model: "gpt-a" }), observed({ model: "gpt-b" } as Partial<PaseoAgent>)), "model_changed");
  assert.equal(gate(job({ model: "gpt-a" }), observed({ model: "gpt-b" } as Partial<PaseoAgent>, { queue: "provider_switch" })), "provider_changed", "queued switch before model");
  assert.equal(gate(off, observed({ lastUserMessageAt: LATER, status: "running" })), "new_message", "4 comes before a turn");
  assert.equal(gate(off, observed({ lastUserMessageAt: BASELINE }, { lastUserMessageAt: LATER })), "new_message", "timeline user message cancels even when snapshot is stale");
  assert.equal(gate(off, observed({}, { queue: "user_message", recovering: true })), "new_message", "queued user message cancels in step 4");
  assert.equal(gate(off, observed({ status: "initializing" })), "agent_busy");
  assert.equal(gate(job(), observed({ archivedAt: LATER, lastUserMessageAt: LATER })), "archived", "3 before 4");
  assert.equal(gate(job(), observed({ lastUserMessageAt: LATER, status: "initializing" })), "new_message", "4 before 5");
  assert.equal(gate(job(), observed({ status: "initializing" }, { queue: "user_message" })), "new_message", "4 (queued user message) before 5");
  assert.equal(gate(job(), observed({ status: "initializing", attentionReason: "permission" })), "agent_busy", "5 before 6");
  assert.equal(gate(off, observed({ status: "running", attentionReason: "permission" })), "permission", "6 comes before a turn");
  assert.equal(gate(off, observed({ attentionReason: "permission" }, { queue: "pending", recovering: true })), "permission", "6 comes before queue/recovery wait");
  assert.equal(gate(off, observed({ status: "running" })), "wait", "a reservation turned off waits for the turn too");
  assert.equal(gate(off, observed({ activeTurn: { turnId: "t", startedAt: null } })), "wait");
  assert.equal(gate(off, observed({}, { queue: "pending" })), "wait", "non-user/held queue waits even when reservation is off");
  assert.equal(gate(off, observed({}, { recovering: true })), "wait", "startup recovery grace waits even when reservation is off");
  assert.equal(gate(off, observed({}, { turnActive: true })), "wait", "turn started during observation waits even when snapshot was idle");
  assert.equal(gate(off, observed({}, { timelineUnavailable: true })), "wait", "unreadable delivery timeline waits instead of trusting a stale snapshot");
  assert.equal(gate(off, observed()), "skip");
  assert.equal(gate(off, observed({ status: "error" })), "skip");
  assert.equal(gate(job(), observed()), null);
});

test("an Antigravity model saved with a thinking suffix is the same model Paseo 0.17 reports split", () => {
  // Paseo 0.16 saved `gemini-4-carbon-high`; 0.17 reopens the same conversation as model + thinking.
  const legacy = job({ provider: "antigravity", model: "gemini-4-carbon-high" });
  const runtime = (model: string, thinkingOptionId?: string | null) =>
    observed({ provider: "antigravity", runtimeInfo: { provider: "antigravity", sessionId: "s", model, thinkingOptionId } } as Partial<PaseoAgent>);
  const agy = (row: ResumeJob, obs: AgentObservation) => {
    const result = agentGate(row, obs, "auto", "antigravity");
    return result && typeof result === "object" ? result.reason : result;
  };
  assert.equal(agy(legacy, runtime("gemini-4-carbon", "high")), null);
  for (const effort of ["xhigh", "medium", "low", "minimal"]) {
    assert.equal(agy(job({ provider: "antigravity", model: `gemini-4-carbon-${effort}` }), runtime("gemini-4-carbon", effort)), null, effort);
  }
  assert.equal(agy(legacy, runtime("gemini-4-carbon", "low")), "model_changed", "another thinking value");
  assert.equal(agy(legacy, runtime("gemini-4-argon", "high")), "model_changed", "another model");
  assert.equal(agy(legacy, runtime("gemini-4-carbon", null)), "model_changed", "no thinking option");
  assert.equal(agy(legacy, runtime("gemini-4-carbon")), "model_changed", "thinking option absent");
  assert.equal(agy(job({ provider: "antigravity", model: "gemini-4-carbon-max" }), runtime("gemini-4-carbon", "max")), "model_changed", "not a suffix Paseo converts");
  assert.equal(agy(job({ provider: "antigravity", model: "gemini-4-carbon" }), runtime("gemini-4-carbon", "high")), null, "a reservation saved on 0.17");
  const configuredOnly = observed({ provider: "antigravity", model: "gemini-4-carbon", runtimeInfo: { provider: "antigravity", sessionId: "s", model: null, thinkingOptionId: "high" } } as Partial<PaseoAgent>);
  assert.equal(agy(legacy, configuredOnly), "model_changed", "the runtime must report the model itself");
  for (const source of ["codex", "claude", "opencode"] as const) {
    const result = agentGate(legacy, runtime("gemini-4-carbon", "high"), "auto", source);
    assert.equal(result && typeof result === "object" ? result.reason : result, "model_changed", source);
  }
});

test("a closed agent is resumed, not canceled: Paseo reopens its saved session on send", () => {
  assert.equal(gate(job(), observed({ status: "closed" })), null);
  assert.equal(gate(job({ enabled: false }), observed({ status: "closed" })), "skip");
  assert.equal(gate(job(), observed({ status: "closed" }), "manual"), null);
  assert.equal(gate(job(), observed({ status: "closed", archivedAt: LATER })), "archived");
  assert.equal(gate(job(), observed({ status: "closed", lastUserMessageAt: LATER })), "new_message");
  assert.equal(gate(job(), observed({ status: "closed", attentionReason: "permission" })), "permission");
});

test("Resume now never skips, and waits for a turn, queue, or startup recovery", () => {
  assert.equal(agentGate(job({ enabled: false }), observed(), "manual", "codex"), null);
  assert.equal(agentGate(job({ enabled: false }), observed({ status: "running" }), "manual", "codex"), "wait");
  assert.equal(agentGate(job({ enabled: false }), observed({}, { queue: "pending" }), "manual", "codex"), "wait");
  assert.equal(agentGate(job({ enabled: false }), observed({}, { recovering: true }), "manual", "codex"), "wait");
});

test("overload events keep pending rows, schedule after sends, and yield to a new user message", () => {
  for (const kind of [undefined, "overload"] as const) {
    const pending = job({ kind });
    assert.deepEqual(turnAction(pending, turn(agent()), "overload"), { schedules: false });
    const newer = turnAction(pending, turn(agent({ lastUserMessageAt: LATER })), "overload");
    assert.equal(reason(newer), "new_message");
    assert.equal(newer.schedules, true);
    assert.deepEqual(turnAction(pending, turn(agent()), "limit"), { schedules: true });
    for (const state of ["sending", "sent"] as const) assert.deepEqual(turnAction({ ...pending, state }, turn(agent()), "overload"), { schedules: true });
  }
  assert.deepEqual(turnAction(null, turn(agent()), "overload"), { schedules: true });
});
