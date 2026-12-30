import assert from "node:assert/strict";
import test from "node:test";
import { agentGate, turnAction, type TurnEvent } from "./decisions";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { ResumeJob } from "./reservation-row";

const BASELINE = "2026-10-06T02:00:00.000Z";
const LATER = "2026-10-06T03:00:00.000Z";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: "2026-10-06T05:02:00.000Z",
  baseline: BASELINE,
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});
const agent = (fields: Partial<PaseoAgent> = {}) =>
  ({
    id: "a1",
    provider: "codex",
    status: "idle",
    lastUserMessageAt: BASELINE,
    pendingPermissions: [],
    attentionReason: null,
    archivedAt: null,
    activeTurn: null,
    ...fields,
  }) as PaseoAgent;
const reason = (action: { cancel?: { reason: string } }) => action.cancel?.reason ?? null;
const gate = (row: ResumeJob, snapshot: PaseoAgent | null, mode: "auto" | "manual" = "auto") => {
  const result = agentGate(row, snapshot, mode, "codex");
  return result && typeof result === "object" ? result.reason : result;
};

test("turn events: a new message cancels a pending reservation first, and a limit still plans its own", () => {
  const message = agent({ lastUserMessageAt: LATER });
  for (const event of ["started", "finished", "failed", "stopped"] as TurnEvent[]) {
    const action = turnAction(job(), message, event, "codex");
    assert.deepEqual([reason(action), action.schedules], ["new_message", false], event);
  }
  assert.equal(reason(turnAction(job(), message, "limit", "codex")), "new_message");
  assert.equal(turnAction(job(), message, "limit", "codex").schedules, true);
});

test("turn events without a new message: only a finished turn ends a pending reservation", () => {
  const idle = agent();
  assert.deepEqual(turnAction(job(), idle, "started", "codex"), { schedules: false });
  assert.equal(reason(turnAction(job(), idle, "finished", "codex")), "turn_finished");
  assert.deepEqual(
    turnAction(job(), idle, "failed", "codex"),
    { schedules: false },
    "a failure without a limit is not progress",
  );
  assert.deepEqual(turnAction(job(), idle, "stopped", "codex"), { schedules: false });
  assert.deepEqual(turnAction(job(), idle, "limit", "codex"), { schedules: true });
});

test("turn events: an agent that could not be read never cancels for a message", () => {
  assert.deepEqual(turnAction(job(), null, "started", "codex"), { schedules: false });
  assert.equal(reason(turnAction(job(), null, "finished", "codex")), "turn_finished");
});

test("turn events: a sent record is cleared only by a finished turn, and a limit plans anew", () => {
  assert.deepEqual(
    turnAction(job({ state: "sending" }), null, "finished", "codex"),
    { schedules: false },
    "a continue being sent keeps its claim",
  );
  for (const state of ["sent", "sending"] as const) {
    const row = job({ state });
    if (state === "sent")
      assert.deepEqual(turnAction(row, null, "finished", "codex"), { clearSent: true });
    for (const event of ["started", "failed", "stopped"] as TurnEvent[])
      assert.deepEqual(turnAction(row, null, event, "codex"), { schedules: false });
    assert.deepEqual(
      turnAction(row, agent({ lastUserMessageAt: LATER }), "limit", "codex"),
      { schedules: true },
      "only a pending reservation is canceled",
    );
  }
});

test("turn events: with no reservation, only a limit plans one", () => {
  for (const event of ["started", "finished", "failed", "stopped"] as TurnEvent[])
    assert.deepEqual(turnAction(null, agent(), event, "codex"), { schedules: false });
  assert.deepEqual(turnAction(null, agent(), "limit", "codex"), { schedules: true });
});

test("a message counts only when it is later than the baseline", () => {
  assert.equal(
    reason(
      turnAction(
        job(),
        agent({ lastUserMessageAt: "2026-10-06T01:00:00.000Z" }),
        "started",
        "codex",
      ),
    ),
    null,
    "an older snapshot",
  );
  assert.equal(
    reason(turnAction(job(), agent({ lastUserMessageAt: null }), "started", "codex")),
    null,
  );
  assert.equal(
    reason(turnAction(job({ baseline: null }), agent(), "started", "codex")),
    "new_message",
  );
});

test("due-time checks 3 to 8 run in the table's order", () => {
  const off = job({ enabled: false });
  assert.equal(gate(off, null), "agent_missing");
  assert.equal(
    gate(off, agent({ archivedAt: LATER, status: "running" })),
    "archived",
    "3 comes before a turn",
  );
  assert.equal(gate(off, agent({ provider: "claude" })), "provider_changed");
  assert.equal(
    gate(job({ model: "gpt-a" }), agent({ model: "gpt-b" } as Partial<PaseoAgent>)),
    "model_changed",
  );
  assert.equal(
    gate(off, agent({ lastUserMessageAt: LATER, status: "running" })),
    "new_message",
    "4 comes before a turn",
  );
  assert.equal(gate(off, agent({ status: "initializing" })), "agent_busy");
  assert.equal(
    gate(job(), agent({ archivedAt: LATER, lastUserMessageAt: LATER })),
    "archived",
    "3 before 4",
  );
  assert.equal(
    gate(job(), agent({ lastUserMessageAt: LATER, status: "initializing" })),
    "new_message",
    "4 before 5",
  );
  assert.equal(
    gate(job(), agent({ status: "initializing", attentionReason: "permission" })),
    "agent_busy",
    "5 before 6",
  );
  assert.equal(
    gate(off, agent({ status: "running", attentionReason: "permission" })),
    "permission",
    "6 comes before a turn",
  );
  assert.equal(
    gate(off, agent({ status: "running" })),
    "wait",
    "a reservation turned off waits for the turn too",
  );
  assert.equal(gate(off, agent({ activeTurn: { turnId: "t", startedAt: null } })), "wait");
  assert.equal(gate(off, agent()), "skip");
  assert.equal(gate(off, agent({ status: "error" })), "skip");
  assert.equal(gate(job(), agent()), null);
});

test("an Antigravity model saved without a thinking suffix matches the running model", () => {
  const running = agent({
    provider: "antigravity",
    runtimeInfo: {
      provider: "antigravity",
      sessionId: "s",
      model: "gemini-4-carbon",
      thinkingOptionId: "high",
    },
  } as Partial<PaseoAgent>);
  assert.equal(
    agentGate(
      job({ provider: "antigravity", model: "gemini-4-carbon" }),
      running,
      "auto",
      "antigravity",
    ),
    null,
  );
});

// COMPAT(antigravityModelSuffix): added in v0.17.0, remove once floor >= v0.17.0 and no reservation saved on 0.16 remains.
test("an Antigravity model saved with a thinking suffix is the same model Paseo 0.17 reports split", () => {
  // Paseo 0.16 saved `gemini-4-carbon-high`; 0.17 reopens the same conversation as model + thinking.
  const legacy = job({ provider: "antigravity", model: "gemini-4-carbon-high" });
  const runtime = (model: string, thinkingOptionId?: string | null) =>
    agent({
      provider: "antigravity",
      runtimeInfo: { provider: "antigravity", sessionId: "s", model, thinkingOptionId },
    } as Partial<PaseoAgent>);
  const agy = (row: ResumeJob, snapshot: PaseoAgent) => {
    const result = agentGate(row, snapshot, "auto", "antigravity");
    return result && typeof result === "object" ? result.reason : result;
  };
  assert.equal(agy(legacy, runtime("gemini-4-carbon", "high")), null);
  for (const effort of ["xhigh", "medium", "low", "minimal"]) {
    assert.equal(
      agy(
        job({ provider: "antigravity", model: `gemini-4-carbon-${effort}` }),
        runtime("gemini-4-carbon", effort),
      ),
      null,
      effort,
    );
  }
  assert.equal(
    agy(legacy, runtime("gemini-4-carbon", "low")),
    "model_changed",
    "another thinking value",
  );
  assert.equal(agy(legacy, runtime("gemini-4-argon", "high")), "model_changed", "another model");
  assert.equal(
    agy(legacy, runtime("gemini-4-carbon", null)),
    "model_changed",
    "no thinking option",
  );
  assert.equal(agy(legacy, runtime("gemini-4-carbon")), "model_changed", "thinking option absent");
  assert.equal(
    agy(
      job({ provider: "antigravity", model: "gemini-4-carbon-max" }),
      runtime("gemini-4-carbon", "max"),
    ),
    "model_changed",
    "not a suffix Paseo converts",
  );
  const configuredOnly = agent({
    provider: "antigravity",
    model: "gemini-4-carbon",
    runtimeInfo: { provider: "antigravity", sessionId: "s", model: null, thinkingOptionId: "high" },
  } as Partial<PaseoAgent>);
  assert.equal(
    agy(legacy, configuredOnly),
    "model_changed",
    "the runtime must report the model itself",
  );
  for (const source of ["codex", "claude", "opencode"] as const) {
    const result = agentGate(legacy, runtime("gemini-4-carbon", "high"), "auto", source);
    assert.equal(
      result && typeof result === "object" ? result.reason : result,
      "model_changed",
      source,
    );
  }
});

test("a closed agent is resumed, not canceled: Paseo reopens its saved session on send", () => {
  assert.equal(gate(job(), agent({ status: "closed" })), null);
  assert.equal(gate(job({ enabled: false }), agent({ status: "closed" })), "skip");
  assert.equal(gate(job(), agent({ status: "closed" }), "manual"), null);
  assert.equal(gate(job(), agent({ status: "closed", archivedAt: LATER })), "archived");
  assert.equal(gate(job(), agent({ status: "closed", lastUserMessageAt: LATER })), "new_message");
  assert.equal(
    gate(job(), agent({ status: "closed", attentionReason: "permission" })),
    "permission",
  );
});

test("Resume now never skips, and waits for a turn", () => {
  assert.equal(agentGate(job({ enabled: false }), agent(), "manual", "codex"), null);
  assert.equal(
    agentGate(job({ enabled: false }), agent({ status: "running" }), "manual", "codex"),
    "wait",
  );
});

test("overload events keep pending rows, schedule after sends, and yield to a new user message", () => {
  for (const kind of [undefined, "overload"] as const) {
    const pending = job({ kind });
    assert.deepEqual(turnAction(pending, agent(), "overload", "codex"), { schedules: false });
    const newer = turnAction(pending, agent({ lastUserMessageAt: LATER }), "overload", "codex");
    assert.equal(reason(newer), "new_message");
    assert.equal(newer.schedules, true);
    assert.deepEqual(turnAction(pending, agent(), "limit", "codex"), { schedules: true });
    for (const state of ["sending", "sent"] as const)
      assert.deepEqual(turnAction({ ...pending, state }, agent(), "overload", "codex"), {
        schedules: true,
      });
  }
  assert.deepEqual(turnAction(null, agent(), "overload", "codex"), { schedules: true });
});

test("a finished turn or a new message ends another provider's row too; only a stop is per provider", () => {
  // Paseo 0.19 switches a conversation's provider under the same agent ID.
  assert.equal(reason(turnAction(job(), agent(), "finished", "claude")), "turn_finished");
  assert.deepEqual(turnAction(job({ state: "sent" }), agent(), "finished", "claude"), {
    clearSent: true,
  });
  assert.equal(
    reason(turnAction(job(), agent({ lastUserMessageAt: LATER }), "started", "claude")),
    "new_message",
  );
  assert.deepEqual(
    turnAction(job(), agent(), "overload", "claude"),
    { schedules: true },
    "the stop replaces the row it left",
  );
});
