import assert from "node:assert/strict";
import test from "node:test";
import type { Paseo } from "./paseo";
import { createPaseoBinder, type RawPaseo } from "./paseo-adapter";
import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";

// What the plugin asks of Paseo's own API, and what it makes of each answer and failure.

const AGENT = { id: "a1", provider: "codex" } as PaseoAgent;
const entry = (seqStart: number): AgentTimelineEntry => ({ seqStart, item: { type: "assistant_message", text: String(seqStart) } } as unknown as AgentTimelineEntry);
const lost = () => Object.assign(new Error("lost"), { name: "DaemonConnectionError" });
const LIST = { filter: { statuses: ["idle", "error", "closed"], includeBackground: true }, sort: [{ key: "updated_at", direction: "desc" }], page: { limit: 200 } };

type Answer = () => unknown;
/** Paseo's API with one answer per method, and every call it got with its arguments. A method taken off its object fails. */
function host(answers: { refresh?: Answer; refetch?: Answer; send?: Answer; list?: Answer; workspace?: Answer; config?: Answer; snapshot?: Answer } = {}) {
  const calls: unknown[][] = [];
  const call = (name: string, answer: Answer | undefined) => async function (this: { whole?: true } | undefined, ...args: unknown[]) {
    if (!this?.whole) throw new Error(`${name} was called on its own`);
    calls.push([name, ...args]);
    return answer?.();
  };
  const whole = true;
  const raw = {
    agents: {
      whole, list: call("list", answers.list),
      ref: (id: string) => ({
        whole, refresh: call(`refresh ${id}`, answers.refresh), send: call(`send ${id}`, answers.send), timeline: { whole, refetch: call(`refetch ${id}`, answers.refetch) },
      }),
    },
    workspaces: { ref: (id: string) => ({ whole, refresh: call(`workspace ${id}`, answers.workspace) }) },
    config: { whole, get: call("config", answers.config) },
    providers: { whole, snapshot: call("snapshot", answers.snapshot) },
  } as unknown as RawPaseo;
  return { raw, calls };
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
  let refresh: Answer = () => undefined;
  const { raw, calls } = host({ refresh: () => refresh() });
  const paseo = createPaseoBinder()(raw);
  for (const [index, [next, read]] of answers.entries()) {
    refresh = next;
    const answer = await paseo.agent("a1");
    assert.deepEqual(answer, read);
    if (answer.kind === "found") assert.equal(answer.agent, AGENT);
    if (answer.kind === "unreadable") assert.equal(answer.cause, failure);
    assert.deepEqual(calls, Array(index + 1).fill(["refresh a1"]), "asked once more");
  }
});

test("a closed connection rejects every operation with the same error, and is not reported", async () => {
  const operations: Array<(paseo: Paseo) => Promise<unknown>> = [
    (paseo) => paseo.agent("a1"), (paseo) => paseo.tail("a1"), (paseo) => paseo.isBackground({ background: false, workspaceId: "w1" }),
    (paseo) => paseo.configuration(), (paseo) => paseo.scanCandidates(), (paseo) => paseo.providers(), (paseo) => paseo.labels(),
    (paseo) => paseo.sendContinue("a1", "Go on."),
  ];
  for (const error of [lost(), new Error("Daemon client closed"), new Error("Transport not connected: x")]) {
    const answer = fails(error);
    const paseo = createPaseoBinder()(host({ refresh: answer, refetch: answer, send: answer, list: answer, workspace: answer, config: answer, snapshot: answer }).raw);
    for (const operation of operations) {
      const { logged } = await quietly(() => assert.rejects(operation(paseo), (thrown) => thrown === error, String(operation)));
      assert.deepEqual(logged, []);
    }
  }
});

test("the tail asks once for the latest 20 items and returns them oldest first without touching the page", async () => {
  const page = { entries: [entry(3), entry(1), entry(2)] };
  const { raw, calls } = host({ refetch: () => page });
  const { value, logged } = await quietly(() => createPaseoBinder()(raw).tail("a1"));
  assert.deepEqual(value.map((e) => e.seqStart), [1, 2, 3]);
  assert.deepEqual(page.entries.map((e) => e.seqStart), [3, 1, 2]);
  assert.deepEqual(calls, [["refetch a1", { direction: "tail", limit: 20 }]]);
  assert.deepEqual(logged, []);
});

test("an empty tail is quiet", async () => {
  const { value, logged } = await quietly(() => createPaseoBinder()(host({ refetch: () => ({ entries: [] }) }).raw).tail("a1"));
  assert.deepEqual([value, logged], [[], []]);
});

test("a rejected tail read and a returned error page both log once and yield no entries, without a second request", async () => {
  for (const [refetch, said] of [[fails(new Error("boom")), "Error: boom"], [() => ({ error: "nope", entries: [entry(1)] }), "nope"]] as Array<[Answer, string]>) {
    const { raw, calls } = host({ refetch });
    const { value, logged } = await quietly(() => createPaseoBinder()(raw).tail("a1"));
    assert.deepEqual(value, []);
    assert.deepEqual(logged, [["[usage-auto-resume] could not read the timeline of a1", said]]);
    assert.equal(calls.length, 1);
  }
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

test("the configuration, the agents to scan and the providers are Paseo's answers, and their failures its own", async () => {
  const config = { config: { providers: {} } }, page = { entries: [{ agent: AGENT }] }, snapshot = { entries: [{ provider: "codex" }] };
  const { raw, calls } = host({ config: () => config, list: () => page, snapshot: () => snapshot });
  const paseo = createPaseoBinder()(raw);
  assert.deepEqual([await paseo.configuration(), await paseo.scanCandidates(), await paseo.providers()], [config, page, snapshot]);
  assert.deepEqual(calls, [["config"], ["list", LIST], ["snapshot"]]);
  const busy = new Error("busy"), failing = createPaseoBinder()(host({ config: fails(busy), list: fails(busy), snapshot: fails(busy) }).raw);
  for (const read of [failing.configuration(), failing.scanCandidates(), failing.providers()]) await assert.rejects(read, (thrown) => thrown === busy);
});

test("labels are the nonblank names, and none when Paseo cannot give them", async () => {
  const entries = [{ provider: "codex", label: " Codex Work " }, { provider: "claude", label: "  " }, { provider: "other" }, { provider: "none", label: null }, { provider: "mine", label: "First" }, { provider: "mine", label: "Last" }];
  const named = await quietly(() => createPaseoBinder()(host({ snapshot: () => ({ entries }) }).raw).labels());
  assert.deepEqual([[...named.value], named.logged], [[["codex", "Codex Work"], ["mine", "Last"]], []]);
  const empty = await quietly(() => createPaseoBinder()(host({ snapshot: () => ({ entries: [] }) }).raw).labels());
  assert.deepEqual([[...empty.value], empty.logged], [[], []]);
  const failed = await quietly(() => createPaseoBinder()(host({ snapshot: fails(new Error("busy")) }).raw).labels());
  assert.deepEqual([[...failed.value], failed.logged], [[], []]);
});

test("a continue steers, and one Paseo did not take comes back with its cause", async () => {
  const { raw, calls } = host();
  assert.deepEqual(await createPaseoBinder()(raw).sendContinue("a1", "Go on."), { sent: true });
  assert.deepEqual(calls, [["send a1", "Go on.", { activeTurnBehavior: "steer" }]]);
  const cause = { not: "an Error" };
  const refused = await createPaseoBinder()(host({ send: fails(cause) }).raw).sendContinue("a1", "Go on.");
  assert.equal(refused.sent === false && refused.cause, cause);
});

test("binding asks nothing; each call then starts at once, on the API as it is by then", () => {
  const { raw, calls } = host();
  const paseo = createPaseoBinder()(raw);
  assert.deepEqual(calls, []);
  const later = host({ snapshot: () => ({ entries: [] }), refetch: () => ({ entries: [] }) });
  Object.assign(raw, later.raw);
  void paseo.agent("a1"); void paseo.tail("a1"); void paseo.isBackground({ background: false, workspaceId: "w1" });
  void paseo.configuration(); void paseo.scanCandidates(); void paseo.providers(); void paseo.labels(); void paseo.sendContinue("a1", "Go on.");
  assert.deepEqual(later.calls.map(([name]) => name), ["refresh a1", "refetch a1", "workspace w1", "config", "list", "snapshot", "snapshot", "send a1"]);
  assert.deepEqual(calls, []);
});
