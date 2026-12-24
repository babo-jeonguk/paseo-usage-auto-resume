import assert from "node:assert/strict";
import test from "node:test";
import type { Paseo } from "./paseo";
import { createPaseoBinder } from "./paseo-adapter";
import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";
import { rawPaseo, type RawAnswers } from "./test-paseo";

// What the plugin asks of Paseo's own API, and what it makes of each answer and failure.

const AGENT = { id: "a1", provider: "codex" } as PaseoAgent;
const entry = (seqStart: number): AgentTimelineEntry => ({ seqStart, item: { type: "assistant_message", text: String(seqStart) } } as unknown as AgentTimelineEntry);
const lost = () => Object.assign(new Error("lost"), { name: "DaemonConnectionError" });
const LIST = { filter: { statuses: ["idle", "error", "closed"], includeBackground: true }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } };

type Answer = () => unknown;
/** Paseo's API with these answers, and every call it got with its arguments. */
function host(answers: RawAnswers = {}) {
  const calls: unknown[][] = [];
  return { raw: rawPaseo(answers, (request, args) => { calls.push([request, ...args]); }), calls };
}
const fails = (error: unknown): Answer => () => { throw error; };

async function quietly<T>(run: () => Promise<T>): Promise<{ value: T; logged: unknown[][] }> {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try { return { value: await run(), logged }; } finally { console.error = original; }
}

test("each agent read asks again and observes the agent and its project, its absence, or the ordinary error it hit", async () => {
  const failure = { not: "an Error" };
  const project = { projectName: "app", workspaceName: "main" };
  const answers: Array<[Answer, unknown]> = [
    [() => ({ agent: AGENT, project }), { kind: "found", agent: AGENT, project }],
    [() => ({ agent: null }), { kind: "missing", agent: null }],
    [() => null, { kind: "missing", agent: null }],
    [fails(failure), { kind: "unreadable", agent: null, cause: failure }],
  ];
  // One connection throughout: an answer that was kept from an earlier read would show here.
  let answer: Answer = () => undefined;
  const { raw, calls } = host({ agent: () => answer() });
  const paseo = createPaseoBinder()(raw);
  for (const [index, [next, read]] of answers.entries()) {
    answer = next;
    const observed = await paseo.agent("a1");
    assert.deepEqual(observed, read);
    if (observed.kind === "found") assert.equal(observed.agent, AGENT);
    if (observed.kind === "unreadable") assert.equal(observed.cause, failure);
    assert.deepEqual(calls, Array(index + 1).fill(["agent a1"]), "asked once more");
  }
});

interface Operation {
  ask(paseo: Paseo): Promise<unknown>;
  /** The one call it makes. */
  call: unknown[];
  /** What an ordinary failure of that call becomes, or that it rejects with it. */
  failed: "rejects" | ((cause: unknown) => unknown);
  /** What is logged of that failure. */
  said?: (cause: string) => unknown[];
}
/** Every operation of `Paseo`: one left out does not pass the type check. */
const OPERATIONS: { [K in keyof Paseo]: Operation } = {
  agent: { ask: (paseo) => paseo.agent("a1"), call: ["agent a1"], failed: (cause) => ({ kind: "unreadable", agent: null, cause }) },
  tail: { ask: (paseo) => paseo.tail("a1"), call: ["tail a1", { direction: "tail", limit: 20 }], failed: () => [], said: (cause) => ["[usage-auto-resume] could not read the timeline of a1", cause] },
  isBackground: { ask: (paseo) => paseo.isBackground({ background: false, workspaceId: "w1" }), call: ["workspace w1"], failed: () => false, said: (cause) => ["[usage-auto-resume] could not read workspace w1; using the agent's own background flag", cause] },
  configuration: { ask: (paseo) => paseo.configuration(), call: ["config"], failed: "rejects" },
  scanCandidates: { ask: (paseo) => paseo.scanCandidates(), call: ["list", LIST], failed: "rejects" },
  providers: { ask: (paseo) => paseo.providers(), call: ["providers"], failed: "rejects" },
  labels: { ask: (paseo) => paseo.labels(), call: ["providers"], failed: () => new Map() },
  sendContinue: { ask: (paseo) => paseo.sendContinue("a1", "Go on."), call: ["send a1", "Go on.", { activeTurnBehavior: "steer" }], failed: (cause) => ({ sent: false, cause }) },
};
const operations = Object.entries(OPERATIONS);
/** The API on which every request ends in `answer`. */
const all = (answer: Answer) => host({ list: answer, agent: answer, tail: answer, send: answer, workspace: answer, config: answer, providers: answer });

test("a closed connection rejects every operation with the same error, and is not reported", async () => {
  for (const error of [lost(), new Error("Daemon client closed"), new Error("Transport not connected: x")]) {
    const paseo = createPaseoBinder()(all(fails(error)).raw);
    for (const [name, { ask }] of operations) {
      const { logged } = await quietly(() => assert.rejects(ask(paseo), (thrown) => thrown === error, name));
      assert.deepEqual(logged, [], name);
    }
  }
});

test("an ordinary failure rejects with itself, or becomes what the operation says of it, after one call", async () => {
  // Not an Error, and equal to nothing but itself.
  const cause = Symbol("busy");
  for (const [name, { ask, call, failed, said }] of operations) {
    const { raw, calls } = all(fails(cause));
    const paseo = createPaseoBinder()(raw);
    const { logged } = await quietly(async () => {
      if (failed === "rejects") await assert.rejects(ask(paseo), (thrown) => thrown === cause, name);
      else assert.deepEqual(await ask(paseo), failed(cause), name);
    });
    assert.deepEqual([calls, logged], [[call], said ? [said("Symbol(busy)")] : []], name);
  }
});

test("the tail asks once for the latest 20 items and returns them oldest first without touching the page", async () => {
  const page = { entries: [entry(3), entry(1), entry(2)] };
  const { raw, calls } = host({ tail: () => page });
  const { value, logged } = await quietly(() => createPaseoBinder()(raw).tail("a1"));
  assert.deepEqual(value.map((e) => e.seqStart), [1, 2, 3]);
  assert.deepEqual(page.entries.map((e) => e.seqStart), [3, 1, 2]);
  assert.deepEqual(calls, [["tail a1", { direction: "tail", limit: 20 }]]);
  assert.deepEqual(logged, []);
});

test("an empty tail is quiet", async () => {
  const { value, logged } = await quietly(() => createPaseoBinder()(host({ tail: () => ({ entries: [] }) }).raw).tail("a1"));
  assert.deepEqual([value, logged], [[], []]);
});

test("a tail page that reports an error is logged once and yields no entries, without a second request", async () => {
  const { raw, calls } = host({ tail: () => ({ error: "nope", entries: [entry(1)] }) });
  const { value, logged } = await quietly(() => createPaseoBinder()(raw).tail("a1"));
  assert.deepEqual([value, logged, calls.length], [[], [["[usage-auto-resume] could not read the timeline of a1", "nope"]], 1]);
});

test("an agent is background by its own flag, else by its workspace, which is read only then", async () => {
  const cases: Array<[agent: Parameters<Paseo["isBackground"]>[0], workspace: unknown, background: boolean, calls: number]> = [
    [{ background: true, workspaceId: "w1" }, { background: false }, true, 0],
    [{ background: false, workspaceId: undefined }, { background: true }, false, 0],
    [{ background: false, workspaceId: "w1" }, { background: true }, true, 1],
    [{ background: false, workspaceId: "w1" }, { background: false }, false, 1],
    [{ background: false, workspaceId: "w1" }, null, false, 1],
  ];
  for (const [agent, workspace, background, count] of cases) {
    const { raw, calls } = host({ workspace: () => workspace });
    assert.equal(await createPaseoBinder()(raw).isBackground(agent), background);
    assert.equal(calls.length, count);
  }
});

test("a workspace that cannot be read is asked again each time and reported once by one binder, over any connection", async () => {
  const bind = createPaseoBinder();
  const agent = { background: false, workspaceId: "w1" };
  const closed = host({ workspace: fails(lost()) }), first = host({ workspace: fails(new Error("busy")) }), second = host({ workspace: fails(new Error("busy")) });
  const { logged } = await quietly(async () => {
    await assert.rejects(bind(closed.raw).isBackground(agent));
    for (const { raw } of [first, first, second]) assert.equal(await bind(raw).isBackground(agent), false);
    await bind(second.raw).isBackground({ background: false, workspaceId: "w2" });
  });
  assert.deepEqual(logged, ["w1", "w2"].map((id) => [`[usage-auto-resume] could not read workspace ${id}; using the agent's own background flag`, "Error: busy"]));
  assert.deepEqual([first.calls.length, second.calls.length], [2, 2]);
});

test("the configuration, the agents to scan and the providers are Paseo's answers", async () => {
  const config = { config: { providers: {} } }, page = { entries: [{ agent: AGENT }] }, snapshot = { entries: [{ provider: "codex" }] };
  const { raw, calls } = host({ config: () => config, list: () => page, providers: () => snapshot });
  const paseo = createPaseoBinder()(raw);
  assert.deepEqual([await paseo.configuration(), await paseo.scanCandidates(), await paseo.providers()], [config, page, snapshot]);
  assert.deepEqual(calls, [["config"], ["list", LIST], ["providers"]]);
});

test("labels are the nonblank names, the last one given for each provider", async () => {
  const entries = [{ provider: "codex", label: " Codex Work " }, { provider: "claude", label: "  " }, { provider: "other" }, { provider: "none", label: null }, { provider: "mine", label: "First" }, { provider: "mine", label: "Last" }];
  const named = await quietly(() => createPaseoBinder()(host({ providers: () => ({ entries }) }).raw).labels());
  assert.deepEqual([[...named.value], named.logged], [[["codex", "Codex Work"], ["mine", "Last"]], []]);
  const empty = await quietly(() => createPaseoBinder()(host({ providers: () => ({ entries: [] }) }).raw).labels());
  assert.deepEqual([[...empty.value], empty.logged], [[], []]);
  // An answer that is no snapshot is not one Paseo could not give.
  await assert.rejects(createPaseoBinder()(host({ providers: () => ({}) }).raw).labels(), TypeError);
});

test("a continue goes out once with its text, and steers", async () => {
  const { raw, calls } = host();
  assert.deepEqual(await createPaseoBinder()(raw).sendContinue("a1", "Go on."), { sent: true });
  assert.deepEqual(calls, [["send a1", "Go on.", { activeTurnBehavior: "steer" }]]);
});

test("binding asks nothing; each operation then makes its call at once, on the API as it is by then", async () => {
  for (const [name, { ask, call }] of operations) {
    const { raw, calls } = host();
    const paseo = createPaseoBinder()(raw);
    const later = host({ providers: () => ({ entries: [] }), tail: () => ({ entries: [] }) });
    Object.assign(raw, later.raw);
    const asking = ask(paseo);
    assert.deepEqual([later.calls, calls], [[call], []], name);
    await asking;
    assert.deepEqual([later.calls, calls], [[call], []], `${name}, and no other`);
  }
});
