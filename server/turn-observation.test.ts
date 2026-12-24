import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookEvents, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { createHistoryStore } from "./history";
import { createPaseoBinder, type RawPaseo } from "./paseo-adapter";
import type { PaseoAgent } from "./paseo-types";
import { createSessionFreshness } from "./session-freshness";
import type { ResumeJob } from "./reservation-row";
import { createJobStore } from "./store";
import { createStoredReservations } from "./stored-reservations";
import { createLiveTurns, type LivePermit, type LiveStopOpportunity } from "./turn-observation";

// One ended turn, from the hook to its settlement: what it reads and in which order, what it
// settles on its own, and what it lets a stop plan.

const NOW = new Date("2026-10-06T03:00:00.000Z");
const T0 = "2026-10-06T00:30:00.000Z", T1 = "2026-10-06T01:00:00.000Z", T2 = "2026-10-06T02:00:00.000Z", T3 = "2026-10-06T02:30:00.000Z";
const LIMIT = "You've hit your limit · resets 3pm (Asia/Seoul)", LIMIT_RESET = new Date("2026-10-06T06:00:00.000Z");
const LATER_LIMIT = "You've hit your limit · resets 5pm (Asia/Seoul)", LATER_RESET = new Date("2026-10-06T08:00:00.000Z");
const OVERLOAD = "API Error: 529 Overloaded";
const CLOSED = () => new Error("Daemon client closed");
const UNREADABLE = () => Promise.reject(new Error("agent file is busy"));
const completed: PluginTurnOutcome = { kind: "completed" };

type Rows = Array<{ item: AgentTimelineItem; turnId?: string }>;
type Step<T> = T | (() => T | Promise<T>);
const take = async <T>(step: Step<T>): Promise<T> => (typeof step === "function" ? await (step as () => T | Promise<T>)() : step);

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "A", agentId: "a1", provider: "claude", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: T1,
  stoppedAt: T1, attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const agent = (fields: Record<string, unknown> = {}): PaseoAgent => ({
  id: "a1", provider: "claude", title: null, status: "idle", archivedAt: null, lastUserMessageAt: T1, activeTurn: null,
  pendingPermissions: [], attentionReason: null, labels: {}, ...fields,
}) as unknown as PaseoAgent;
/** A prompt and a closing message; with a turn ID, both rows and an earlier one carry theirs. */
const tail = (text: string, turnId?: string): Rows => [
  ...(turnId ? [{ item: { type: "assistant_message", text: "Earlier" } as AgentTimelineItem, turnId: "turn-0" }] : []),
  { item: { type: "user_message", text: "Go" } as AgentTimelineItem, ...(turnId ? { turnId } : {}) },
  { item: { type: "assistant_message", text } as AgentTimelineItem, ...(turnId ? { turnId } : {}) },
];
const notification: Rows = [
  { item: { type: "assistant_message", text: "Earlier" } as AgentTimelineItem, turnId: "turn-0" },
  {
    item: { type: "tool_call", callId: "c", name: "task_notification", status: "completed", metadata: { synthetic: true, source: "claude_task_notification" } } as unknown as AgentTimelineItem,
    turnId: "turn-1",
  },
];

interface World {
  /** One entry per agent read; the last one repeats. */
  agents?: Array<Step<PaseoAgent | null>>;
  tails?: Array<Step<Rows>>;
  labs?: Step<boolean | null>;
  /** Runs when the provider settings are read, to fail that read. */
  cli?: () => Promise<never>;
  consider?: (offer: LiveStopOpportunity) => Promise<void>;
}

async function world(t: TestContext, row: ResumeJob | null, script: World = {}) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-turn-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const said: string[] = [];
  t.mock.method(console, "log", (message: string) => { said.push(message); });
  t.mock.method(console, "error", (...message: unknown[]) => { said.push(message.join(" ")); });
  const trace: string[] = [];
  const offers: LiveStopOpportunity[] = [];
  const permits: Array<LivePermit | null> = [];
  const store = createJobStore(join(dir, "jobs.json"), () => { trace.push("jobs"); });
  const history = createHistoryStore({ path: join(dir, "history.json"), now: () => NOW, onChange: () => { trace.push("history"); } });
  if (row) await store.update("a1", () => row);
  trace.length = 0;
  const agents = [...(script.agents ?? [agent()])], tails = [...(script.tails ?? [tail("Done.")])];
  const next = <T>(steps: T[]): T => (steps.length > 1 ? steps.shift()! : steps[0]!);
  const api = {
    config: { get: async () => { trace.push("cli"); await script.cli?.(); return { config: { providers: {} } }; } },
    agents: {
      ref: () => ({
        refresh: async () => { trace.push("agent"); const found = await take(next(agents)); return found && { agent: found, project: null }; },
        timeline: {
          refetch: async () => {
            trace.push("tail");
            return { error: null, entries: (await take(next(tails))).map((entry, seqStart) => ({ ...entry, seqStart, timestamp: T0 })) };
          },
        },
      }),
    },
  } as unknown as RawPaseo;
  const paseo = createPaseoBinder()(api);
  const sessions = createSessionFreshness();
  const admit = async (offer: LiveStopOpportunity) => { permits.push(await offer.admit("claude")); };
  const turns = createLiveTurns({
    sessions, now: () => NOW,
    rows: createStoredReservations({ store, history, now: () => NOW, random: () => 0 }),
    overloadRetry: async () => { trace.push("labs"); return take(script.labs === undefined ? false : script.labs); },
    consider: async (_paseo, offer) => { trace.push("consider"); offers.push(offer); await (script.consider ?? admit)(offer); },
  });
  return {
    trace, said, offers, permits, store, sessions, admit,
    ended: (outcome: PluginTurnOutcome = completed, fields: { parentAgentId?: string; turnId?: string | null } = {}) => turns.ended({
      agent: { id: "a1", workspaceId: "w", parentAgentId: fields.parentAgentId ?? null, provider: "claude", cwd: "/repo", title: null, metadata: {}, background: false },
      turnId: fields.turnId === undefined ? "turn-1" : fields.turnId, outcome,
    } as PluginHookEvents["agent.turn.after"], paseo),
    row: async () => (await store.list())[0] ?? null,
    results: async () => (await history.list()).map(({ outcome, reason }) => `${outcome}/${reason}`),
  };
}
const FIRST = ["agent", "tail", "agent", "consider"];

test("a turn end pays only for the reads its reservation and evidence need", async (t) => {
  const sub = { parentAgentId: "p1" };
  const cases: Array<[name: string, row: ResumeJob | null, script: World, end: Parameters<Awaited<ReturnType<typeof world>>["ended"]>, trace: string[]]> = [
    ["canceled, nothing reserved", null, {}, [{ kind: "canceled", reason: "interrupted" }], []],
    ["canceled, sent", job({ state: "sent" }), {}, [{ kind: "canceled", reason: "interrupted" }], []],
    ["canceled, pending", job(), {}, [{ kind: "canceled", reason: "interrupted" }], ["agent"]],
    ["subagent, nothing reserved", null, {}, [completed, sub], []],
    ["subagent, sending", job({ state: "sending" }), {}, [completed, sub], []],
    ["subagent, pending", job(), {}, [completed, sub], ["agent", "tail", "labs", "agent", "jobs", "history"]],
    ["subagent, sent", job({ state: "sent" }), {}, [completed, sub], ["agent", "tail", "labs", "agent", "jobs"]],
    ["only a notification", job(), { tails: [notification] }, [], ["agent", "tail", "agent"]],
    ["ordinary, Labs off", null, {}, [], ["agent", "tail", "labs", "agent"]],
    ["ordinary, Labs on", null, { labs: true }, [], ["agent", "tail", "labs", "cli", "agent"]],
    ["a limit", null, { tails: [tail(LIMIT, "turn-1")] }, [], [...FIRST, "tail", "agent"]],
    ["an overload", null, { labs: true, tails: [tail(OVERLOAD, "turn-1")] }, [], ["agent", "tail", "labs", "cli", "agent", "consider", "tail", "agent"]],
  ];
  for (const [name, row, script, end, trace] of cases) {
    const w = await world(t, row, script);
    await w.ended(...end);
    assert.deepEqual(w.trace, trace, name);
  }
});

test("an unreadable agent is read once more; a missing one, or one without a message, is an answer", async (t) => {
  const found = await world(t, null, { agents: [UNREADABLE, agent()], tails: [tail(LIMIT)] });
  await found.ended();
  assert.deepEqual(found.trace, ["agent", ...FIRST, "tail", "agent"]);

  // Both failed, so the read after the tail supplies the message the plan starts from.
  const late = await world(t, null, { agents: [UNREADABLE, UNREADABLE, agent({ lastUserMessageAt: T2 })], tails: [tail(LIMIT)] });
  await late.ended();
  assert.deepEqual([late.permits[0]!.baseline, late.permits[0]!.seen], [T2, { row: null, initialMarker: T2 }]);

  const missing = await world(t, null, { agents: [null], tails: [tail(LIMIT)] });
  await missing.ended();
  assert.deepEqual(missing.trace, ["agent", "tail", "agent"], "a stop of an agent that is gone is not offered");

  const empty = await world(t, null, { agents: [agent({ lastUserMessageAt: null }), agent({ lastUserMessageAt: T2 })], tails: [tail(LIMIT)] });
  await empty.ended();
  assert.deepEqual(empty.trace, ["agent", "tail", "agent"], "a message arrived during the turn's end");
});

test("a closed connection ends the turn end where it is, said once, and changes nothing", async (t) => {
  const closed = () => Promise.reject(CLOSED());
  for (const [script, trace] of [
    [{ agents: [closed] }, ["agent"]],
    [{ agents: [UNREADABLE, closed] }, ["agent", "agent"]],
    [{ tails: [closed] }, ["agent", "tail"]],
    [{ tails: [tail(LIMIT), closed] }, [...FIRST, "tail"]],
    [{ tails: [tail(LIMIT)], consider: closed }, FIRST],
  ] as Array<[World, string[]]>) {
    const w = await world(t, job(), script);
    await w.ended();
    assert.deepEqual(w.trace, trace);
    assert.deepEqual(w.said, ["[usage-auto-resume] turn end stopped: the daemon connection closed"]);
  }
  const other = await world(t, job(), { tails: [tail(LIMIT)], consider: () => Promise.reject(new Error("disk full")) });
  await assert.rejects(other.ended(), /disk full/);
  assert.deepEqual(other.trace, FIRST, "a failure is not a declined stop");
});

test("a stop is offered with what the turn saw, and its permit holds until the session changes", async (t) => {
  const row = job();
  const w = await world(t, row, { tails: [tail(LIMIT, "turn-1")] });
  await w.ended();
  assert.deepEqual(w.offers[0]!.stop, { provider: "claude", resetAt: LIMIT_RESET, at: NOW, overload: false });
  const permit = w.permits[0]!;
  assert.equal(permit.seen.row!.id, "A");
  assert.deepEqual([permit.seen.initialMarker, permit.baseline, permit.confirmed], [T1, T1, undefined]);
  assert.equal(permit.guard(), true);
  w.sessions.closed("a1");
  assert.equal(permit.guard(), false);
});

test("what a stop may still plan is read once, last, and refused when the turn or agent moved on", async (t) => {
  const cases: Array<[name: string, last: Step<PaseoAgent | null>, tagged: boolean, lastTail: Rows | null, admitted: boolean]> = [
    ["unchanged", agent(), true, null, true],
    ["unreadable, turn known", UNREADABLE, true, null, false],
    ["unreadable, turn unknown", UNREADABLE, false, null, true],
    ["gone", null, false, null, false],
    ["archived", agent({ archivedAt: T3 }), true, null, false],
    ["another provider", agent({ provider: "codex" }), true, null, false],
    ["another turn runs", agent({ activeTurn: { turnId: "turn-2" } }), true, null, false],
    ["a new message", agent({ lastUserMessageAt: T2 }), true, null, false],
    ["turn IDs lost", agent(), true, tail(LIMIT), false],
    ["a later turn in the tail", agent(), true, [...tail(LIMIT, "turn-1"), ...tail("More", "turn-2").slice(1)], false],
  ];
  for (const [name, last, tagged, lastTail, admitted] of cases) {
    const first = tail(LIMIT, tagged ? "turn-1" : undefined);
    const w = await world(t, null, { agents: [agent(), agent(), last], tails: [first, lastTail ?? first] });
    await w.ended();
    assert.equal(w.permits[0] !== null, admitted, name);
    assert.deepEqual(w.trace, [...FIRST, "tail", "agent"], name);
  }
});

test("a stop whose turn becomes known only later is judged once more by that turn's own rows", async (t) => {
  const run = async (final: Rows, script: World = {}, first = LIMIT) => {
    const w = await world(t, null, { ...script, tails: [tail(first), final] });
    await w.ended();
    return w;
  };
  const same = await run(tail(LATER_LIMIT, "turn-1"));
  assert.deepEqual(same.permits[0]!.confirmed, { resetAt: LATER_RESET });
  assert.deepEqual(same.trace, [...FIRST, "tail", "labs", "agent"], "Labs is read before the last agent read");
  // The first notice was another turn's: its reset is gone, not kept.
  const none = await run(tail("You've hit your usage limit", "turn-1"));
  assert.deepEqual(none.permits[0]!.confirmed, { resetAt: null });
  const overload = await run(tail(OVERLOAD, "turn-1"), { labs: true }, OVERLOAD);
  assert.ok(overload.permits[0]);
  assert.equal(overload.permits[0].confirmed, undefined);
  assert.equal(overload.trace.filter((read) => read === "labs").length, 1, "an overload's switch is not read again here");
  for (const [final, script, first] of [
    [tail(OVERLOAD, "turn-1"), { labs: true }, LIMIT],
    [tail(LIMIT, "turn-1"), { labs: true }, OVERLOAD],
    [tail("All done.", "turn-1"), {}, LIMIT],
    [tail("", "turn-1"), {}, LIMIT],
    [notification, {}, LIMIT],
  ] as Array<[Rows, World, string]>) assert.equal((await run(final, script, first)).permits[0], null);
});

/** A turn's own warning row beside its closing message. */
const warned = (rows: Rows, message: string, turnId?: string): Rows => [
  ...rows, { item: { type: "notification", level: "warning", message } as unknown as AgentTimelineItem, ...(turnId ? { turnId } : {}) },
];
const decline = async () => {};

test("a limit outranks a capacity failure of the same turn, first and late", async (t) => {
  const failed: PluginTurnOutcome = { kind: "failed", error: { code: "overloaded_error", message: OVERLOAD } };
  const known = await world(t, null, { labs: true, tails: [warned(tail("", "turn-1"), LIMIT, "turn-1")] });
  await known.ended(failed);
  assert.deepEqual([known.offers[0]!.stop.overload, known.offers[0]!.stop.resetAt], [false, LIMIT_RESET]);
  assert.deepEqual(known.trace, [...FIRST, "tail", "agent"], "no overload evidence is needed");
  const late = await world(t, null, { labs: true, tails: [warned(tail(""), LIMIT), warned(tail("", "turn-1"), LATER_LIMIT, "turn-1")] });
  await late.ended(failed);
  assert.deepEqual(late.permits[0]!.confirmed, { resetAt: LATER_RESET });
});

test("a notification turn is quiet only when the tail shows where it starts", async (t) => {
  const clipped = await world(t, job(), { tails: [notification.slice(1)] });
  await clipped.ended();
  assert.deepEqual(clipped.trace, ["agent", "tail", "labs", "agent", "jobs", "history"]);
  assert.deepEqual(await clipped.results(), ["canceled/turn_finished"]);
});

test("a late judgment reads its overload facts before the last agent read, whatever the tail then shows", async (t) => {
  const foreign: Rows = [{ item: { type: "assistant_message", text: "Earlier" } as AgentTimelineItem, turnId: "turn-0" }];
  const newer: Rows = [...tail(LIMIT, "turn-1"), ...tail("More", "turn-2").slice(1)];
  const busy = agent({ activeTurn: { turnId: "turn-2" } });
  // An admitted stop knows its CLI already; one never admitted looks it up.
  for (const [name, final, last, asked, reads] of [
    ["the same limit", tail(LIMIT, "turn-1"), agent(), true, ["tail", "labs", "agent"]],
    ["another turn runs", tail(LIMIT, "turn-1"), busy, true, ["tail", "labs", "agent"]],
    ["a later turn in the tail", newer, agent(), true, ["tail", "agent"]],
    ["only a notification", notification, agent(), false, ["tail", "labs", "cli", "agent"]],
    ["none of the turn's rows", foreign, agent(), false, ["tail", "labs", "cli", "agent"]],
    ["a later turn in the tail, declined", newer, agent(), false, ["tail", "agent"]],
  ] as Array<[string, Rows, PaseoAgent, boolean, string[]]>) {
    const w = await world(t, job(), { labs: true, agents: [agent(), agent(), last], tails: [tail(LIMIT), final], ...(asked ? {} : { consider: decline }) });
    await w.ended();
    assert.deepEqual(w.trace, [...FIRST, ...reads], name);
    assert.deepEqual([(await w.row())?.id, await w.results()], ["A", []], name);
    if (asked) assert.equal(w.permits[0] !== null, name === "the same limit", name);
  }
});

test("overload facts that cannot be read leave the finish Labs off would see, first and late", async (t) => {
  const broken = () => Promise.reject(new Error("settings are busy"));
  const said = "[usage-auto-resume] could not check a1 for an overload Error: settings are busy";
  for (const [script, reads] of [
    [{ labs: broken }, ["labs"]], [{ labs: true, cli: broken }, ["labs", "cli"]],
  ] as Array<[World, string[]]>) {
    const w = await world(t, job(), { ...script, tails: [tail(OVERLOAD, "turn-1")] });
    await w.ended();
    assert.deepEqual(w.trace, ["agent", "tail", ...reads, "agent", "jobs", "history"]);
    assert.deepEqual([w.offers.length, await w.row(), await w.results()], [0, null, ["canceled/turn_finished"]]);
    assert.equal(w.said.filter((line) => line === said).length, 1);
  }
  const late = await world(t, job(), { labs: true, cli: broken, consider: decline, tails: [tail(LIMIT), tail("All done.", "turn-1")] });
  await late.ended();
  assert.deepEqual(late.trace, [...FIRST, "tail", "labs", "cli", "agent", "jobs", "history"]);
  assert.deepEqual([await late.row(), late.said.includes(said)], [null, false]);
  // The switch itself failing late is no verdict at all: the turn end fails before the last agent read.
  const failing = await world(t, job(), { labs: broken, tails: [tail(LIMIT), tail("All done.", "turn-1")] });
  await assert.rejects(failing.ended(), /settings are busy/);
  assert.deepEqual(failing.trace, [...FIRST, "tail", "labs"]);
  assert.deepEqual([(await failing.row())?.id, await failing.results(), failing.said], ["A", [], []]);
});

test("a connection closed while overload facts are read ends the turn end there, first and late", async (t) => {
  const closed = () => Promise.reject(CLOSED());
  for (const [script, trace] of [
    [{ labs: closed, tails: [tail("Done.")] }, ["agent", "tail", "labs"]],
    [{ labs: true, cli: closed, tails: [tail("Done.")] }, ["agent", "tail", "labs", "cli"]],
    [{ labs: closed, tails: [tail(LIMIT), tail("All done.", "turn-1")] }, [...FIRST, "tail", "labs"]],
    [{ labs: true, cli: closed, consider: decline, tails: [tail(LIMIT), tail("All done.", "turn-1")] }, [...FIRST, "tail", "labs", "cli"]],
  ] as Array<[World, string[]]>) {
    const w = await world(t, job(), script);
    await w.ended();
    assert.deepEqual(w.trace, trace);
    assert.deepEqual(w.said, ["[usage-auto-resume] turn end stopped: the daemon connection closed"]);
    assert.equal((await w.row())!.id, "A");
  }
});

test("a finish proven late needs the turn's start and its whole closing message; one known at first does not", async (t) => {
  const clipped = tail("All done.", "turn-1").slice(1);
  const whole = tail("All done.", "turn-1");
  const broken: Rows = [...whole, { item: { type: "assistant_message", text: "?" } as AgentTimelineItem }];
  const first = await world(t, job(), { tails: [clipped] });
  await first.ended();
  assert.equal(await first.row(), null);
  for (const [name, final, kept] of [["clipped", clipped, true], ["an unknown row last", broken, true], ["whole", whole, false]] as Array<[string, Rows, boolean]>) {
    const w = await world(t, job(), { tails: [tail(LIMIT), final] });
    await w.ended();
    assert.deepEqual([w.permits[0], !!(await w.row())], [null, kept], name);
  }
});

test("a turn proven ordinary late ends its own reservation once, whatever became of the session", async (t) => {
  for (const asked of [true, false]) {
    const run = async (row: ResumeJob | null, final: Rows, last: Step<PaseoAgent | null> = agent(), during: (w: Awaited<ReturnType<typeof world>>) => void | Promise<void> = () => {}) => {
      const w = await world(t, row, {
        agents: [agent(), agent(), last], tails: [tail(LIMIT), final],
        consider: async (offer) => { await during(w); if (asked) await w.admit(offer); },
      });
      await w.ended();
      return w;
    };
    const done = tail("All done.", "turn-1");
    const pending = await run(job(), done, agent(), (w) => w.sessions.closed("a1"));
    assert.equal(await pending.row(), null);
    assert.deepEqual(await pending.results(), ["canceled/turn_finished"]);
    assert.equal(pending.trace.filter((read) => read === "tail").length, 2);
    const sent = await run(job({ state: "sent" }), done);
    assert.equal(await sent.row(), null);
    assert.deepEqual(await sent.results(), []);
    // Neither a claim, a replacement, an unproven finish nor an agent that cannot be confirmed.
    assert.equal((await (await run(job({ state: "sending" }), done)).row())!.state, "sending");
    const replaced = await run(job(), done, agent(), async (w) => { await w.store.update("a1", () => job({ id: "B" })); });
    assert.equal((await replaced.row())!.id, "B");
    assert.ok(await (await run(job(), tail("", "turn-1"))).row());
    assert.ok(await (await run(job(), notification)).row());
    for (const last of [null, UNREADABLE, agent({ provider: "codex" }), agent({ archivedAt: T3 })]) {
      const w = await run(job(), done, last);
      assert.ok(await w.row());
      assert.deepEqual(await w.results(), []);
    }
  }
});

test("a declined stop is read once more only when that could settle its reservation", async (t) => {
  const tailReads = async (row: ResumeJob | null, first: Rows, outcome: PluginTurnOutcome = completed) => {
    const w = await world(t, row, { tails: [first], consider: decline });
    await w.ended(outcome);
    return w.trace.filter((read) => read === "tail").length;
  };
  assert.equal(await tailReads(job(), tail(LIMIT)), 2);
  assert.equal(await tailReads(job({ state: "sent" }), tail(LIMIT)), 2);
  assert.equal(await tailReads(null, tail(LIMIT)), 1);
  assert.equal(await tailReads(job({ state: "sending" }), tail(LIMIT)), 1);
  assert.equal(await tailReads(job(), tail(LIMIT, "turn-1")), 1);
  assert.equal(await tailReads(job(), tail("x"), { kind: "failed", error: { message: LIMIT } }), 1);
  // A stop that is never offered is treated the same: a subagent's, and an overload the pending row outranks.
  const sub = await world(t, job(), { tails: [tail(LIMIT), tail("All done.", "turn-1")] });
  await sub.ended(completed, { parentAgentId: "p1" });
  assert.deepEqual([sub.offers.length, await sub.row()], [0, null]);
  const outranked = await world(t, job(), { labs: true, tails: [tail(OVERLOAD)] });
  await outranked.ended();
  assert.deepEqual(outranked.trace, ["agent", "tail", "labs", "cli", "agent", "tail", "agent"]);
});

test("a message newer than the reservation retires it, whether or not the turn may plan again", async (t) => {
  const before = await world(t, job(), { agents: [agent({ lastUserMessageAt: T2 })], tails: [tail(LIMIT)] });
  await before.ended();
  assert.equal(await before.row(), null);
  assert.deepEqual([before.permits[0]!.baseline, before.permits[0]!.seen.initialMarker], [T2, T2], "the prompt that hit the limit plans anew");
  const during = await world(t, job(), { agents: [agent(), agent({ lastUserMessageAt: T2 })], tails: [tail(LIMIT)] });
  await during.ended();
  assert.deepEqual([await during.row(), during.offers.length], [null, 0], "a later prompt's turn has its own end");
  const last = await world(t, job(), { agents: [agent(), agent(), agent({ lastUserMessageAt: T2 })], tails: [tail(LIMIT)] });
  await last.ended();
  assert.deepEqual([await last.row(), last.permits], [null, [null]]);
  const stopped = await world(t, job(), { agents: [agent({ lastUserMessageAt: T2 })] });
  await stopped.ended({ kind: "canceled", reason: "interrupted" });
  assert.equal(await stopped.row(), null);
  for (const w of [before, during, last, stopped]) assert.deepEqual(await w.results(), ["canceled/new_message"]);
});

test("a seen message is not forgotten by a later read that fails or is older", async (t) => {
  for (const then of [UNREADABLE, null, agent({ lastUserMessageAt: T0 }), agent({ lastUserMessageAt: null })]) {
    const w = await world(t, job(), { agents: [agent({ lastUserMessageAt: T2 }), then], tails: [tail("Done.")] });
    await w.ended();
    assert.equal(await w.row(), null);
    assert.deepEqual(await w.results(), ["canceled/new_message"]);
  }
});

test("a retirement that found nothing is tried again only for a later message", async (t) => {
  const run = async (lastMarker: string) => {
    const w = await world(t, job(), {
      agents: [
        // A continue holds the row while the first retirement is tried, and gives it back.
        async () => { await w.store.update("a1", () => job({ state: "sending", claimId: "c" })); return agent({ lastUserMessageAt: T2 }); },
        agent({ lastUserMessageAt: T2 }),
        agent({ lastUserMessageAt: lastMarker }),
      ],
      tails: [tail(LIMIT)],
      consider: async (offer) => { await w.store.update("a1", () => job()); await w.admit(offer); },
    });
    await w.ended();
    return w;
  };
  assert.equal((await (await run(T2)).row())!.id, "A");
  const later = await run(T3);
  assert.equal(await later.row(), null);
  assert.deepEqual(await later.results(), ["canceled/new_message"]);
});

test("two ends of one turn settle its reservation once", async (t) => {
  const w = await world(t, job());
  await Promise.all([w.ended(), w.ended()]);
  assert.equal(await w.row(), null);
  assert.deepEqual(await w.results(), ["canceled/turn_finished"]);
});
