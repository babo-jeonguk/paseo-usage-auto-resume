import assert from "node:assert/strict";
import test from "node:test";
import { agentOrNull, agentOrThrow, paseoResumeReads, type AgentRead } from "./resume-reads";
import type { AgentTimelineEntry, PaseoAgent, PaseoApi } from "./paseo-types";

// The two reads a resume decision makes: one agent now, and one bounded timeline tail now.

const AGENT = { id: "a1", provider: "codex" } as PaseoAgent;
const entry = (seqStart: number): AgentTimelineEntry => ({ seqStart, item: { type: "assistant_message", text: String(seqStart) } } as unknown as AgentTimelineEntry);
const closed = () => Object.assign(new Error("lost"), { name: "DaemonConnectionError" });

function host(behavior: {
  refresh?: (id: string) => Promise<unknown>;
  refetch?: (id: string, query: unknown) => Promise<unknown>;
}) {
  const refreshes: string[] = [];
  const queries: Array<{ id: string; query: unknown }> = [];
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => { refreshes.push(id); return behavior.refresh ? behavior.refresh(id) : { agent: AGENT }; },
        timeline: { refetch: async (query: unknown) => { queries.push({ id, query }); return behavior.refetch ? behavior.refetch(id, query) : { entries: [] }; } },
      }),
    },
  } as unknown as Pick<PaseoApi, "agents">;
  return { api, refreshes, queries };
}

async function quietly<T>(run: () => Promise<T>): Promise<{ value: T; logged: unknown[][] }> {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try { return { value: await run(), logged }; } finally { console.error = original; }
}

test("each agent read observes the agent, its absence, or the ordinary error it hit", async () => {
  const failure = { not: "an Error" };
  let answer: () => Promise<unknown> = async () => ({ agent: AGENT });
  const { api, refreshes } = host({ refresh: () => answer() });
  const reads = paseoResumeReads(api);

  assert.deepEqual(await reads.agent("a1"), { kind: "found", agent: AGENT });
  answer = async () => ({ agent: null });
  assert.deepEqual(await reads.agent("a1"), { kind: "missing" });
  answer = async () => null;
  assert.deepEqual(await reads.agent("a1"), { kind: "missing" });
  answer = async () => { throw failure; };
  const unreadable = await reads.agent("a1");
  assert.equal(unreadable.kind, "unreadable");
  assert.equal(unreadable.kind === "unreadable" && unreadable.cause, failure);
  assert.deepEqual(refreshes, ["a1", "a1", "a1", "a1"]);
});

test("a closed connection rejects an agent read with the same error, never as unreadable", async () => {
  for (const error of [closed(), new Error("Daemon client closed"), new Error("Transport not connected: x")]) {
    const reads = paseoResumeReads(host({ refresh: async () => { throw error; } }).api);
    await assert.rejects(reads.agent("a1"), (thrown) => thrown === error);
  }
});

test("the projections keep a missing agent apart from an unreadable one", () => {
  const cause = new Error("busy");
  const found: AgentRead = { kind: "found", agent: AGENT };
  const missing: AgentRead = { kind: "missing" };
  const unreadable: AgentRead = { kind: "unreadable", cause };
  assert.equal(agentOrNull(found), AGENT);
  assert.equal(agentOrNull(missing), null);
  assert.equal(agentOrNull(unreadable), null);
  assert.equal(agentOrThrow(found), AGENT);
  assert.equal(agentOrThrow(missing), null);
  assert.throws(() => agentOrThrow(unreadable), (thrown) => thrown === cause);
});

test("the tail asks once for the latest 20 items and returns them oldest first without touching the page", async () => {
  const page = { entries: [entry(3), entry(1), entry(2)] };
  const { api, queries } = host({ refetch: async () => page });
  const { value, logged } = await quietly(() => paseoResumeReads(api).tail("a1"));
  assert.deepEqual(value.map((e) => e.seqStart), [1, 2, 3]);
  assert.deepEqual(page.entries.map((e) => e.seqStart), [3, 1, 2]);
  assert.deepEqual(queries, [{ id: "a1", query: { direction: "tail", limit: 20 } }]);
  assert.deepEqual(logged, []);
});

test("an empty tail is quiet", async () => {
  const { value, logged } = await quietly(() => paseoResumeReads(host({ refetch: async () => ({ entries: [] }) }).api).tail("a1"));
  assert.deepEqual(value, []);
  assert.deepEqual(logged, []);
});

test("a rejected read and a returned error page both log once and yield no entries, without a second request", async () => {
  const thrown = host({ refetch: async () => { throw new Error("boom"); } });
  const rejected = await quietly(() => paseoResumeReads(thrown.api).tail("a1"));
  assert.deepEqual(rejected.value, []);
  assert.deepEqual(rejected.logged, [["[usage-auto-resume] could not read the timeline of a1", "Error: boom"]]);
  assert.equal(thrown.queries.length, 1);

  const errored = host({ refetch: async () => ({ error: "nope", entries: [entry(1)] }) });
  const page = await quietly(() => paseoResumeReads(errored.api).tail("a1"));
  assert.deepEqual(page.value, []);
  assert.deepEqual(page.logged, [["[usage-auto-resume] could not read the timeline of a1", "nope"]]);
  assert.equal(errored.queries.length, 1);
});

test("a closed connection rejects a tail read with the same error and logs nothing", async () => {
  const error = closed();
  const { value, logged } = await quietly(async () => {
    try { await paseoResumeReads(host({ refetch: async () => { throw error; } }).api).tail("a1"); return null; }
    catch (thrown) { return thrown; }
  });
  assert.equal(value, error);
  assert.deepEqual(logged, []);
});

test("binding reads makes no request until one is asked for", async () => {
  const { api, refreshes, queries } = host({});
  paseoResumeReads(api);
  assert.deepEqual(refreshes, []);
  assert.deepEqual(queries, []);
});
