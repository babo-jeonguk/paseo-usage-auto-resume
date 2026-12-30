import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookEvents, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { createHistoryStore } from "../reservations/history";
import type { AgentTimelineEntry, PaseoAgent } from "../paseo/paseo-types";
import { createSessionFreshness } from "../session/session-freshness";
import type { ResumeJob } from "../reservations/reservation-row";
import { createJobStore } from "../reservations/store";
import { createStoredReservations } from "../reservations/stored-reservations";
import { createLiveTurns, type LivePermit, type LiveStopOpportunity } from "./turn-observation";
import { scriptedPaseo, unreadable, type PaseoScript } from "../paseo/test-paseo";

const NOW = new Date("2026-10-06T03:00:00.000Z");
const T0 = "2026-10-06T00:30:00.000Z",
  T1 = "2026-10-06T01:00:00.000Z",
  T2 = "2026-10-06T02:00:00.000Z",
  T3 = "2026-10-06T02:30:00.000Z";
const LIMIT = "You've hit your limit · resets 3pm (Asia/Seoul)",
  LIMIT_RESET = new Date("2026-10-06T06:00:00.000Z");
const OVERLOAD = "API Error: 529 Overloaded";
const CLOSED = () => new Error("Daemon client closed");
const UNREADABLE = unreadable();
const completed: PluginTurnOutcome = { kind: "completed" };

type AgentStep = NonNullable<PaseoScript["agent"]>[number];
type Rows = Array<{ item: AgentTimelineItem; turnId?: string }>;
type Step<T> = T | (() => T | Promise<T>);
const take = async <T>(step: Step<T>): Promise<T> =>
  typeof step === "function" ? await (step as () => T | Promise<T>)() : step;

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "A",
  agentId: "a1",
  provider: "claude",
  resetAt: null,
  dueAt: "2026-10-06T05:02:00.000Z",
  baseline: T1,
  stoppedAt: T1,
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...fields,
});
const agent = (fields: Record<string, unknown> = {}): PaseoAgent =>
  ({
    id: "a1",
    provider: "claude",
    title: null,
    status: "idle",
    archivedAt: null,
    lastUserMessageAt: T1,
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    labels: {},
    ...fields,
  }) as unknown as PaseoAgent;
const tail = (text: string, turnId?: string): Rows => [
  ...(turnId
    ? [
        {
          item: { type: "assistant_message", text: "Earlier" } as AgentTimelineItem,
          turnId: "turn-0",
        },
      ]
    : []),
  {
    item: { type: "user_message", text: "Go" } as AgentTimelineItem,
    ...(turnId ? { turnId } : {}),
  },
  { item: { type: "assistant_message", text } as AgentTimelineItem, ...(turnId ? { turnId } : {}) },
];
const notification: Rows = [
  { item: { type: "assistant_message", text: "Earlier" } as AgentTimelineItem, turnId: "turn-0" },
  {
    item: {
      type: "tool_call",
      callId: "c",
      name: "task_notification",
      status: "completed",
      metadata: { synthetic: true, source: "claude_task_notification" },
    } as unknown as AgentTimelineItem,
    turnId: "turn-1",
  },
];

interface World {
  agents?: PaseoScript["agent"];
  tails?: Array<Step<Rows>>;
  labs?: Step<boolean | null>;
  cli?: () => Promise<never>;
  consider?: (offer: LiveStopOpportunity) => Promise<void>;
}

async function world(t: TestContext, row: ResumeJob | null, script: World = {}) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-turn-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const said: string[] = [];
  t.mock.method(console, "log", (message: string) => {
    said.push(message);
  });
  t.mock.method(console, "error", (...message: unknown[]) => {
    said.push(message.join(" "));
  });
  const trace: string[] = [];
  const offers: LiveStopOpportunity[] = [];
  const permits: Array<LivePermit | null> = [];
  const store = createJobStore(join(dir, "jobs.json"), () => {
    trace.push("jobs");
  });
  const history = createHistoryStore({
    path: join(dir, "history.json"),
    now: () => NOW,
    onChange: () => {
      trace.push("history");
    },
  });
  if (row) await store.update("a1", () => row);
  trace.length = 0;
  const paseo = scriptedPaseo(
    {
      configuration: [
        async () => {
          await script.cli?.();
          return { config: { providers: {} } };
        },
      ],
      agent: script.agents ?? [agent()],
      tail: (script.tails ?? [tail("Done.")]).map(
        (rows) => async () =>
          (await take(rows)).map(
            (entry, seqStart) => ({ ...entry, seqStart, timestamp: T0 }) as AgentTimelineEntry,
          ),
      ),
    },
    (call) => {
      trace.push(call);
    },
  );
  const sessions = createSessionFreshness();
  const admit = async (offer: LiveStopOpportunity) => {
    permits.push(await offer.admit());
  };
  const turns = createLiveTurns({
    sessions,
    now: () => NOW,
    rows: createStoredReservations({ store, history, now: () => NOW, random: () => 0 }),
    overloadRetry: async () => {
      trace.push("labs");
      return take(script.labs === undefined ? false : script.labs);
    },
    consider: async (_paseo, offer) => {
      trace.push("consider");
      offers.push(offer);
      await (script.consider ?? admit)(offer);
    },
  });
  return {
    trace,
    said,
    offers,
    permits,
    store,
    sessions,
    admit,
    ended: (
      outcome: PluginTurnOutcome = completed,
      fields: { parentAgentId?: string; turnId?: string | null } = {},
    ) =>
      turns.ended(
        {
          agent: {
            id: "a1",
            workspaceId: "w",
            parentAgentId: fields.parentAgentId ?? null,
            provider: "claude",
            cwd: "/repo",
            title: null,
            metadata: {},
            background: false,
          },
          turnId: fields.turnId === undefined ? "turn-1" : fields.turnId,
          outcome,
        } as PluginHookEvents["agent.turn.after"],
        paseo,
      ),
    row: async () => (await store.list())[0] ?? null,
    results: async () =>
      (await history.list()).map(({ outcome, reason }) => `${outcome}/${reason}`),
  };
}
const FIRST = ["agent", "tail", "agent", "consider"];

test("a turn end pays only for the reads its reservation and evidence need", async (t) => {
  const sub = { parentAgentId: "p1" };
  const cases: Array<
    [
      name: string,
      row: ResumeJob | null,
      script: World,
      end: Parameters<Awaited<ReturnType<typeof world>>["ended"]>,
      trace: string[],
    ]
  > = [
    ["canceled, nothing reserved", null, {}, [{ kind: "canceled", reason: "interrupted" }], []],
    [
      "canceled, sent",
      job({ state: "sent" }),
      {},
      [{ kind: "canceled", reason: "interrupted" }],
      [],
    ],
    ["canceled, pending", job(), {}, [{ kind: "canceled", reason: "interrupted" }], ["agent"]],
    ["subagent, nothing reserved", null, {}, [completed, sub], []],
    ["subagent, sending", job({ state: "sending" }), {}, [completed, sub], []],
    [
      "subagent, pending",
      job(),
      {},
      [completed, sub],
      ["agent", "tail", "labs", "agent", "jobs", "history"],
    ],
    [
      "subagent, sent",
      job({ state: "sent" }),
      {},
      [completed, sub],
      ["agent", "tail", "labs", "agent", "jobs"],
    ],
    ["only a notification", job(), { tails: [notification] }, [], ["agent", "tail", "agent"]],
    ["ordinary, Labs off", null, {}, [], ["agent", "tail", "labs", "agent"]],
    ["ordinary, Labs on", null, { labs: true }, [], ["agent", "tail", "labs", "cli", "agent"]],
    ["a limit", null, { tails: [tail(LIMIT, "turn-1")] }, [], [...FIRST, "tail", "agent"]],
    [
      "an overload",
      null,
      { labs: true, tails: [tail(OVERLOAD, "turn-1")] },
      [],
      ["agent", "tail", "labs", "cli", "agent", "consider", "tail", "agent"],
    ],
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

  const late = await world(t, null, {
    agents: [UNREADABLE, UNREADABLE, agent({ lastUserMessageAt: T2 })],
    tails: [tail(LIMIT)],
  });
  await late.ended();
  assert.deepEqual(
    [late.permits[0]!.baseline, late.permits[0]!.seen],
    [T2, { row: null, initialMarker: T2 }],
  );

  const missing = await world(t, null, { agents: [null], tails: [tail(LIMIT)] });
  await missing.ended();
  assert.deepEqual(
    missing.trace,
    ["agent", "tail", "agent"],
    "a stop of an agent that is gone is not offered",
  );

  const empty = await world(t, null, {
    agents: [agent({ lastUserMessageAt: null }), agent({ lastUserMessageAt: T2 })],
    tails: [tail(LIMIT)],
  });
  await empty.ended();
  assert.deepEqual(
    empty.trace,
    ["agent", "tail", "agent"],
    "a message arrived during the turn's end",
  );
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
    assert.deepEqual(w.said, [
      "[usage-auto-resume] turn end stopped: the daemon connection closed",
    ]);
  }
  const other = await world(t, job(), {
    tails: [tail(LIMIT)],
    consider: () => Promise.reject(new Error("disk full")),
  });
  await assert.rejects(other.ended(), /disk full/);
  assert.deepEqual(other.trace, FIRST, "a failure is not a declined stop");
});

test("a stop is offered with what the turn saw, and its permit holds until the session changes", async (t) => {
  const row = job();
  const w = await world(t, row, { tails: [tail(LIMIT, "turn-1")] });
  await w.ended();
  assert.deepEqual(w.offers[0]!.stop, {
    provider: "claude",
    resetAt: LIMIT_RESET,
    at: NOW,
    overload: false,
  });
  const permit = w.permits[0]!;
  assert.equal(permit.seen.row!.id, "A");
  assert.deepEqual([permit.seen.initialMarker, permit.baseline], [T1, T1]);
  assert.equal(permit.guard(), true);
  w.sessions.closed("a1");
  assert.equal(permit.guard(), false);
});

test("what a stop may still plan is read once, last, and refused when the turn or agent moved on", async (t) => {
  const cases: Array<
    [name: string, last: AgentStep, tagged: boolean, lastTail: Rows | null, admitted: boolean]
  > = [
    ["unchanged", agent(), true, null, true],
    ["unreadable, turn known", UNREADABLE, true, null, false],
    ["unreadable, turn unknown", UNREADABLE, false, null, true],
    ["gone", null, false, null, false],
    ["archived", agent({ archivedAt: T3 }), true, null, false],
    ["another provider", agent({ provider: "codex" }), true, null, false],
    ["another turn runs", agent({ activeTurn: { turnId: "turn-2" } }), true, null, false],
    ["a new message", agent({ lastUserMessageAt: T2 }), true, null, false],
    ["turn IDs lost", agent(), true, tail(LIMIT), false],
    ["the turn's rows left the tail", agent(), true, notification.slice(0, 1), true],
    [
      "a later turn in the tail",
      agent(),
      true,
      [...tail(LIMIT, "turn-1"), ...tail("More", "turn-2").slice(1)],
      false,
    ],
  ];
  for (const [name, last, tagged, lastTail, admitted] of cases) {
    const first = tail(LIMIT, tagged ? "turn-1" : undefined);
    const w = await world(t, null, {
      agents: [agent(), agent(), last],
      tails: [first, lastTail ?? first],
    });
    await w.ended();
    assert.equal(w.permits[0] !== null, admitted, name);
    assert.deepEqual(w.trace, [...FIRST, "tail", "agent"], name);
  }
});

const warned = (rows: Rows, message: string, turnId?: string): Rows => [
  ...rows,
  {
    item: { type: "notification", level: "warning", message } as unknown as AgentTimelineItem,
    ...(turnId ? { turnId } : {}),
  },
];

test("a limit outranks a capacity failure of the same turn", async (t) => {
  const failed: PluginTurnOutcome = {
    kind: "failed",
    error: { code: "overloaded_error", message: OVERLOAD },
  };
  const known = await world(t, null, {
    labs: true,
    tails: [warned(tail("", "turn-1"), LIMIT, "turn-1")],
  });
  await known.ended(failed);
  assert.deepEqual(
    [known.offers[0]!.stop.overload, known.offers[0]!.stop.resetAt],
    [false, LIMIT_RESET],
  );
  assert.deepEqual(known.trace, [...FIRST, "tail", "agent"], "no overload evidence is needed");
});

test("a notification turn is quiet only when the tail shows where it starts", async (t) => {
  const clipped = await world(t, job(), { tails: [notification.slice(1)] });
  await clipped.ended();
  assert.deepEqual(clipped.trace, ["agent", "tail", "labs", "agent", "jobs", "history"]);
  assert.deepEqual(await clipped.results(), ["canceled/turn_finished"]);
});

test("overload facts that cannot be read leave the finish Labs off would see", async (t) => {
  const broken = () => Promise.reject(new Error("settings are busy"));
  const said = "[usage-auto-resume] could not check a1 for an overload Error: settings are busy";
  for (const [script, reads] of [
    [{ labs: broken }, ["labs"]],
    [{ labs: true, cli: broken }, ["labs", "cli"]],
  ] as Array<[World, string[]]>) {
    const w = await world(t, job(), { ...script, tails: [tail(OVERLOAD, "turn-1")] });
    await w.ended();
    assert.deepEqual(w.trace, ["agent", "tail", ...reads, "agent", "jobs", "history"]);
    assert.deepEqual(
      [w.offers.length, await w.row(), await w.results()],
      [0, null, ["canceled/turn_finished"]],
    );
    assert.equal(w.said.filter((line) => line === said).length, 1);
  }
});

test("a connection closed while overload facts are read ends the turn end there", async (t) => {
  const closed = () => Promise.reject(CLOSED());
  for (const [script, trace] of [
    [{ labs: closed, tails: [tail("Done.")] }, ["agent", "tail", "labs"]],
    [{ labs: true, cli: closed, tails: [tail("Done.")] }, ["agent", "tail", "labs", "cli"]],
  ] as Array<[World, string[]]>) {
    const w = await world(t, job(), script);
    await w.ended();
    assert.deepEqual(w.trace, trace);
    assert.deepEqual(w.said, [
      "[usage-auto-resume] turn end stopped: the daemon connection closed",
    ]);
    assert.equal((await w.row())!.id, "A");
  }
});

test("a message newer than the reservation retires it, whether or not the turn may plan again", async (t) => {
  const before = await world(t, job(), {
    agents: [agent({ lastUserMessageAt: T2 })],
    tails: [tail(LIMIT)],
  });
  await before.ended();
  assert.equal(await before.row(), null);
  assert.deepEqual(
    [before.permits[0]!.baseline, before.permits[0]!.seen.initialMarker],
    [T2, T2],
    "the prompt that hit the limit plans anew",
  );
  const during = await world(t, job(), {
    agents: [agent(), agent({ lastUserMessageAt: T2 })],
    tails: [tail(LIMIT)],
  });
  await during.ended();
  assert.deepEqual(
    [await during.row(), during.offers.length],
    [null, 0],
    "a later prompt's turn has its own end",
  );
  const last = await world(t, job(), {
    agents: [agent(), agent(), agent({ lastUserMessageAt: T2 })],
    tails: [tail(LIMIT)],
  });
  await last.ended();
  assert.deepEqual([await last.row(), last.permits], [null, [null]]);
  const stopped = await world(t, job(), { agents: [agent({ lastUserMessageAt: T2 })] });
  await stopped.ended({ kind: "canceled", reason: "interrupted" });
  assert.equal(await stopped.row(), null);
  for (const w of [before, during, last, stopped])
    assert.deepEqual(await w.results(), ["canceled/new_message"]);
});

test("a seen message is not forgotten by a later read that fails or is older", async (t) => {
  for (const then of [
    UNREADABLE,
    null,
    agent({ lastUserMessageAt: T0 }),
    agent({ lastUserMessageAt: null }),
  ]) {
    const w = await world(t, job(), {
      agents: [agent({ lastUserMessageAt: T2 }), then],
      tails: [tail("Done.")],
    });
    await w.ended();
    assert.equal(await w.row(), null);
    assert.deepEqual(await w.results(), ["canceled/new_message"]);
  }
});

test("a retirement that found nothing is tried again only for a later message", async (t) => {
  const run = async (lastMarker: string) => {
    const w = await world(t, job(), {
      agents: [
        async () => {
          await w.store.update("a1", () => job({ state: "sending", claimId: "c" }));
          return agent({ lastUserMessageAt: T2 });
        },
        agent({ lastUserMessageAt: T2 }),
        agent({ lastUserMessageAt: lastMarker }),
      ],
      tails: [tail(LIMIT)],
      consider: async (offer) => {
        await w.store.update("a1", () => job());
        await w.admit(offer);
      },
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
