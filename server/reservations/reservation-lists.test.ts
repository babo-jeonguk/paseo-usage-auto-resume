import assert from "node:assert/strict";
import { test } from "node:test";
import type { HistoryEntry } from "../../shared/rpc";
import type { AgentRead } from "../paseo/paseo";
import { createReservationLists } from "./reservation-lists";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { ResumeJob } from "./reservation-row";
import { callerPaseo } from "../paseo/access";
import { createPaseoBinder } from "../paseo/paseo-adapter";
import { rawPaseo, scriptedPaseo, unreadable } from "../paseo/test-paseo";

const DUE = "2026-10-06T05:02:00.000Z",
  LATER = "2026-10-06T09:00:00.000Z";
const CLOSED = new Error("Daemon client closed");

const job = (agentId: string, fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: `${agentId}-row`,
  agentId,
  provider: "codex",
  resetAt: null,
  dueAt: DUE,
  baseline: null,
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  background: false,
  ...fields,
});
const entry = (agentId: string, fields: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: `${agentId}-entry`,
  at: DUE,
  agentId,
  provider: "codex",
  outcome: "continued",
  title: null,
  ...fields,
});

type Live = {
  title?: string | null;
  workspaceId?: string;
  archivedAt?: string;
  background?: boolean;
  project?: { projectName: string; workspaceName: string };
};
type Step<T> = () => T | Promise<T>;

function world(options: {
  jobs?: ResumeJob[];
  entries?: HistoryEntry[];
  agents?: Record<string, Step<Live | AgentRead>>;
  labels?: Step<Map<string, string>>;
  background?: Step<boolean>;
}) {
  const trace: string[] = [];
  const read =
    <T>(name: string, value: T) =>
    async () => {
      trace.push(name);
      await null;
      trace.push(`${name} read`);
      return value;
    };
  const paseo = scriptedPaseo(
    {
      labels: [() => options.labels?.() ?? new Map()],
      agent: [
        async (id) => {
          const answer = await options.agents?.[id]?.();
          if (!answer || "kind" in answer) return answer ?? null;
          const { project = null, ...live } = answer;
          return {
            kind: "found",
            agent: { id, title: null, archivedAt: null, ...live } as unknown as PaseoAgent,
            project,
          };
        },
      ],
      isBackground: [(agent) => options.background?.() ?? !!agent.background],
    },
    (call, id) => {
      trace.push(id ? `${call} ${id}` : call);
    },
  );
  const lists = createReservationLists({
    rows: { list: read("jobs", options.jobs ?? []) },
    history: { list: read("history", options.entries ?? []) },
  });
  return {
    trace,
    scheduled: () => lists.listScheduled(paseo),
    history: () => lists.listHistory(paseo),
  };
}
const settled = () => new Promise((resolve) => setImmediate(resolve));

test("a reservation row takes its schedule from the store and its name and place from Paseo", async () => {
  const w = world({
    jobs: [
      job("late", {
        dueAt: LATER,
        kind: "overload",
        waiting: "usage",
        note: "Run the tests.",
        enabled: false,
        background: true,
      }),
      job("gone", { state: "sending", resetAt: DUE }),
      job("sent", { state: "sent" }),
      job("front", { dueAt: "2026-10-06T10:00:00.000Z" }),
    ],
    agents: {
      front: () => ({ background: true }),
      late: () => ({
        title: "  Fix login ",
        workspaceId: "w1",
        background: false,
        project: { projectName: "app", workspaceName: "main" },
      }),
    },
    labels: () => new Map([["codex", "Codex Work"]]),
  });
  const [front, ...others] = (await w.scheduled()).reverse();
  assert.deepEqual([front?.agentId, front?.background], ["front", false]);
  assert.deepEqual(others.reverse(), [
    {
      id: "gone-row",
      agentId: "gone",
      provider: "codex",
      providerLabel: "Codex Work",
      workspaceId: null,
      title: null,
      projectName: null,
      workspaceName: null,
      resetAt: DUE,
      dueAt: DUE,
      enabled: true,
      sending: true,
      waiting: undefined,
      note: undefined,
      background: false,
    },
    {
      kind: "overload",
      id: "late-row",
      agentId: "late",
      provider: "codex",
      providerLabel: "Codex Work",
      workspaceId: "w1",
      title: "Fix login",
      projectName: "app",
      workspaceName: "main",
      resetAt: null,
      dueAt: LATER,
      enabled: false,
      sending: false,
      waiting: "usage",
      note: "Run the tests.",
      background: true,
    },
  ]);
  assert.ok(
    !w.trace.some((step) => step.startsWith("background")),
    "the stored flag is authoritative, true or false",
  );
});

test("a result keeps what was recorded and takes its title and place from the agent while it exists", async () => {
  const w = world({
    entries: [
      entry("a1", {
        outcome: "canceled",
        reason: "new_message",
        title: "Old name",
        trigger: "manual",
      }),
      entry("gone", { title: "Kept title" }),
      entry("a1", { id: "older", title: "Older name" }),
      entry("blank", { title: "Kept too" }),
    ],
    agents: {
      a1: () => ({ title: " New name ", workspaceId: "w1", background: true }),
      blank: () => ({ title: "  ", workspaceId: "w2", archivedAt: DUE }),
    },
  });
  const rows = await w.history();
  assert.deepEqual(rows[0], {
    ...entry("a1", { outcome: "canceled", reason: "new_message", trigger: "manual" }),
    title: "New name",
    workspaceId: "w1",
    archived: false,
    background: true,
  });
  assert.deepEqual(
    rows.map(({ id, title, workspaceId, archived, background }) => [
      id,
      title,
      workspaceId,
      archived,
      background,
    ]),
    [
      ["a1-entry", "New name", "w1", false, true],
      ["gone-entry", "Kept title", null, false, false],
      ["older", "New name", "w1", false, true],
      ["blank-entry", "Kept too", "w2", true, false],
    ],
  );
  assert.deepEqual(
    w.trace.filter((step) => step.startsWith("agent")),
    ["agent a1", "agent gone", "agent blank"],
    "each agent is read once",
  );
});

test("a provider without a name in Paseo leaves the row without one", async () => {
  const w = world({
    jobs: [job("a1")],
    entries: [entry("a1")],
    agents: { a1: () => ({}) },
    labels: () => new Map([["claude", "Claude"]]),
  });
  for (const rows of [await w.scheduled(), await w.history()]) {
    assert.deepEqual(
      rows.map((row) => [row.agentId, row.provider, "providerLabel" in row]),
      [["a1", "codex", false]],
    );
  }
});

test("each request names providers as Paseo does then, also in a result whose agent is gone", async () => {
  let label = "Codex Work";
  const w = world({
    jobs: [job("a1")],
    entries: [entry("gone", { title: "Kept title" })],
    agents: { a1: () => ({}) },
    labels: () => new Map([["codex", label]]),
  });
  for (label of ["Codex Work", "Codex Home"]) {
    assert.deepEqual(
      (await w.scheduled()).map((row) => row.providerLabel),
      [label],
    );
    assert.deepEqual(
      (await w.history()).map((row) => [
        row.provider,
        row.providerLabel,
        row.title,
        row.workspaceId,
      ]),
      [["codex", label, "Kept title", null]],
    );
  }
});

test("an agent that cannot be read loses its details, like one that is gone, and is not logged", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const w = world({
    jobs: [job("a1"), job("a2", { background: undefined })],
    entries: [entry("a1", { title: "Kept" })],
    agents: { a1: () => unreadable(), a2: () => ({ title: "Fine", background: true }) },
  });
  assert.deepEqual(
    (await w.scheduled()).map(({ agentId, title, background }) => [agentId, title, background]),
    [
      ["a1", null, false],
      ["a2", "Fine", true],
    ],
  );
  assert.deepEqual(
    (await w.history()).map(({ title, workspaceId }) => [title, workspaceId]),
    [["Kept", null]],
  );
  assert.equal(errors.mock.callCount(), 0);
});

test("a closed connection fails the request, whichever read meets it, and leaves no unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const closed = () => {
      throw CLOSED;
    };
    const rows = {
      jobs: [job("a1", { background: undefined }), job("a2")],
      entries: [entry("a1"), entry("a2")],
    };
    const agents = { a1: () => ({}), a2: () => ({}) };
    for (const [name, w] of Object.entries({
      "labels, with no rows": world({ labels: closed }),
      "every read": world({ ...rows, labels: closed, agents: { a1: closed, a2: closed } }),
      "one agent": world({ ...rows, agents: { ...agents, a2: closed } }),
      "the background flag": world({ ...rows, agents, background: closed }),
    })) {
      await assert.rejects(w.scheduled(), (error) => error === CLOSED, `scheduled: ${name}`);
      await assert.rejects(w.history(), (error) => error === CLOSED, `history: ${name}`);
    }
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled.map(String), []);
});

test("a store that cannot be read fails its own list before Paseo is asked", async () => {
  const asked: string[] = [];
  const paseo = scriptedPaseo({}, (call) => {
    asked.push(call);
  });
  const broken = async () => {
    throw new Error("EIO");
  };
  const lists = createReservationLists({ rows: { list: broken }, history: { list: broken } });
  await assert.rejects(lists.listScheduled(paseo), /EIO/);
  await assert.rejects(lists.listHistory(paseo), /EIO/);
  assert.deepEqual(asked, []);
});

test("an account sees only the conversations it may read, and whether it may change them", async () => {
  const jobs = [
    job("open", { background: undefined }),
    job("hidden", { note: "private note" }),
    job("gone"),
  ];
  const entries = [
    entry("open"),
    entry("hidden", { title: "private title" }),
    entry("gone", { title: "Remembered" }),
  ];
  const lists = createReservationLists({
    rows: { list: async () => jobs },
    history: { list: async () => entries },
  });
  let current: readonly string[] = [];
  const raw = rawPaseo({
    access: () => ({ currentAccount: { permissions: current } }),
    providers: () => ({ entries: [] }),
    workspace: () => ({ background: true }),
    agent: (id) => {
      if (id === "hidden")
        throw Object.assign(new Error("out of scope"), {
          code: "access_denied",
          requestId: "r",
          userMessage: "out of scope",
        });
      return id === "gone"
        ? null
        : { agent: { id, title: "Visible", workspaceId: "w1" }, project: null };
    },
  });
  for (const [permissions, ids, editable] of [
    [["workspace.read"], ["open"], false],
    [["workspace.read", "workspace.write"], ["open"], true],
    [["workspace.read", "workspace.write", "daemon.manage"], ["open", "gone"], true],
  ] as const) {
    current = permissions;
    const paseo = callerPaseo(
      createPaseoBinder(),
      { paseo: raw, account: { permissions } },
      scriptedPaseo({}),
    );
    const scheduled = await lists.listScheduled(paseo),
      history = await lists.listHistory(paseo);
    assert.deepEqual(
      scheduled.map((row) => [row.agentId, row.editable]),
      ids.map((id) => [id, editable]),
      permissions.join(),
    );
    assert.deepEqual(
      history.map((row) => row.agentId),
      ids,
      permissions.join(),
    );
    assert.deepEqual(
      [scheduled[0]?.title, scheduled[0]?.background, history[0]?.background],
      ["Visible", true, true],
    );
    assert.doesNotMatch(JSON.stringify([scheduled, history]), /private/);
    if (ids.length === 2) assert.equal(history[1]?.title, "Remembered");
  }
});

test("access that ends while provider names are read is respected", async () => {
  const lists = createReservationLists({
    rows: { list: async () => [job("a1")] },
    history: { list: async () => [entry("a1")] },
  });
  for (const list of [lists.listScheduled, lists.listHistory]) {
    let hidden = false,
      at = 0;
    const raw = rawPaseo({
      providers: async () => {
        await settled();
        at += 1_001;
        hidden = true;
        return { entries: [] };
      },
      agent: (id) => {
        if (hidden)
          throw Object.assign(new Error("out of scope"), {
            code: "access_denied",
            requestId: "r",
            userMessage: "out of scope",
          });
        return { agent: { id, title: "Visible", workspaceId: null }, project: null };
      },
    });
    const paseo = callerPaseo(
      createPaseoBinder(),
      { paseo: raw, account: { permissions: ["workspace.read"] } },
      scriptedPaseo({}),
      () => at,
    );
    assert.deepEqual(await list(paseo), []);
  }
});
