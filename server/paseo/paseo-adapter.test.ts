import assert from "node:assert/strict";
import test from "node:test";
import type { Paseo } from "./paseo";
import { createPaseoBinder } from "./paseo-adapter";
import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";
import { rawPaseo, type RawAnswers } from "./test-paseo";

const AGENT = { id: "a1", provider: "codex" } as PaseoAgent;
const entry = (seqStart: number): AgentTimelineEntry =>
  ({
    seqStart,
    item: { type: "assistant_message", text: String(seqStart) },
  }) as unknown as AgentTimelineEntry;
const lost = () => Object.assign(new Error("lost"), { name: "DaemonConnectionError" });
const LIST = {
  filter: { statuses: ["idle", "error", "closed"], includeBackground: true },
  sort: [{ key: "updated_at", direction: "desc" }],
  page: { limit: 200 },
};

type Answer = () => unknown;
function host(answers: RawAnswers = {}) {
  const calls: unknown[][] = [];
  return {
    raw: rawPaseo(answers, (request, args) => {
      calls.push([request, ...args]);
    }),
    calls,
  };
}
const fails =
  (error: unknown): Answer =>
  () => {
    throw error;
  };

async function quietly<T>(run: () => Promise<T>): Promise<{ value: T; logged: unknown[][] }> {
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    return { value: await run(), logged };
  } finally {
    console.error = original;
  }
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
  call: unknown[];
  given: unknown;
  made: unknown;
  failed: "rejects" | ((cause: unknown) => unknown);
  said?: (cause: string) => unknown[];
}
const CONFIG = { config: { providers: {} } },
  PAGE = { entries: [{ agent: AGENT }] },
  SNAPSHOT = { entries: [{ provider: "codex", label: " Codex Work " }] };
const OPERATIONS: { [K in keyof Paseo]: Operation } = {
  agent: {
    ask: (paseo) => paseo.agent("a1"),
    call: ["agent a1"],
    given: { agent: AGENT, project: null },
    made: { kind: "found", agent: AGENT, project: null },
    failed: (cause) => ({ kind: "unreadable", agent: null, cause }),
  },
  tail: {
    ask: (paseo) => paseo.tail("a1"),
    call: ["tail a1", { direction: "tail", limit: 20 }],
    given: { entries: Object.freeze([entry(3), entry(1), entry(2)]) },
    made: [entry(1), entry(2), entry(3)],
    failed: () => [],
    said: (cause) => ["[usage-auto-resume] could not read the timeline of a1", cause],
  },
  isBackground: {
    ask: (paseo) => paseo.isBackground({ background: false, workspaceId: "w1" }),
    call: ["workspace w1"],
    given: { background: true },
    made: true,
    failed: () => false,
    said: (cause) => [
      "[usage-auto-resume] could not read workspace w1; using the agent's own background flag",
      cause,
    ],
  },
  configuration: {
    ask: (paseo) => paseo.configuration(),
    call: ["config"],
    given: CONFIG,
    made: CONFIG,
    failed: "rejects",
  },
  scanCandidates: {
    ask: (paseo) => paseo.scanCandidates(),
    call: ["list", LIST],
    given: PAGE,
    made: PAGE,
    failed: "rejects",
  },
  providers: {
    ask: (paseo) => paseo.providers(),
    call: ["providers"],
    given: SNAPSHOT,
    made: SNAPSHOT,
    failed: "rejects",
  },
  labels: {
    ask: (paseo) => paseo.labels(),
    call: ["providers"],
    given: SNAPSHOT,
    made: new Map([["codex", "Codex Work"]]),
    failed: () => new Map(),
  },
  sendContinue: {
    ask: (paseo) => paseo.sendContinue("a1", "Go on."),
    call: ["send a1", "Go on.", { activeTurnBehavior: "steer" }],
    given: undefined,
    made: { sent: true },
    failed: (cause) => ({ sent: false, cause }),
  },
};
const operations = Object.entries(OPERATIONS);
const all = (answer: Answer) =>
  host({
    list: answer,
    agent: answer,
    tail: answer,
    send: answer,
    workspace: answer,
    config: answer,
    providers: answer,
  });

test("however its call ends, each operation makes that one call, and answers, rejects and logs as it says", async () => {
  const busy = Symbol("busy");
  const closed = [
    lost(),
    new Error("Daemon client closed"),
    new Error("Transport not connected: x"),
  ];
  for (const [name, { ask, call, given, made, failed, said }] of operations) {
    const rejects = (error: unknown) => ({
      outcome: { rejected: "with that error" },
      calls: [call],
      logged: [],
      error,
    });
    const endings: Array<
      [
        ending: string,
        answer: Answer,
        expected: { outcome: unknown; calls: unknown[][]; logged: unknown[][]; error?: unknown },
      ]
    > = [
      ["answered", () => given, { outcome: { made }, calls: [call], logged: [] }],
      [
        "failed",
        fails(busy),
        failed === "rejects"
          ? rejects(busy)
          : {
              outcome: { made: failed(busy) },
              calls: [call],
              logged: said ? [said("Symbol(busy)")] : [],
            },
      ],
      ...closed.map((error): [string, Answer, ReturnType<typeof rejects>] => [
        String(error),
        fails(error),
        rejects(error),
      ]),
    ];
    for (const [ending, answer, { error, ...expected }] of endings) {
      const { raw, calls } = all(answer);
      const { value: outcome, logged } = await quietly(() =>
        ask(createPaseoBinder()(raw)).then(
          (value) => ({ made: value }),
          (thrown: unknown) => ({ rejected: thrown === error ? "with that error" : thrown }),
        ),
      );
      assert.deepEqual({ outcome, calls, logged }, expected, `${name}, ${ending}`);
    }
  }
});

test("what Paseo refuses an account rejects as refused instead of taking a fallback, except a provider's name", async () => {
  const refusal = Object.assign(new Error("out of scope"), {
    code: "access_denied",
    requestId: "r",
    userMessage: "out of scope",
  });
  const denied = new Error("denied");
  for (const name of ["agent", "tail", "isBackground", "sendContinue"] as const) {
    const { ask, failed } = OPERATIONS[name];
    const { value, logged } = await quietly(() =>
      ask(createPaseoBinder()(all(fails(refusal)).raw, () => denied)).catch(
        (error: unknown) => error,
      ),
    );
    assert.deepEqual([value === denied, logged], [true, []], name);
    const busy = new Error("busy");
    const ordinary = await quietly(() =>
      ask(createPaseoBinder()(all(fails(busy)).raw, () => denied)),
    );
    assert.deepEqual(
      ordinary.value,
      (failed as (cause: unknown) => unknown)(busy),
      `${name}, an ordinary failure`,
    );
    const plugin = await quietly(() => ask(createPaseoBinder()(all(fails(refusal)).raw)));
    assert.deepEqual(
      plugin.value,
      (failed as (cause: unknown) => unknown)(refusal),
      `${name}, the plugin's own connection`,
    );
  }
  assert.deepEqual(
    await createPaseoBinder()(all(fails(refusal)).raw, () => denied).labels(),
    new Map(),
  );
});

test("an empty tail is quiet", async () => {
  const { value, logged } = await quietly(() =>
    createPaseoBinder()(host({ tail: () => ({ entries: [] }) }).raw).tail("a1"),
  );
  assert.deepEqual([value, logged], [[], []]);
});

test("a tail page that reports an error is logged once and yields no entries, without a second request", async () => {
  const { raw, calls } = host({ tail: () => ({ error: "nope", entries: [entry(1)] }) });
  const { value, logged } = await quietly(() => createPaseoBinder()(raw).tail("a1"));
  assert.deepEqual(
    [value, logged, calls.length],
    [[], [["[usage-auto-resume] could not read the timeline of a1", "nope"]], 1],
  );
});

test("an agent is background by its own flag, else by its workspace, which is read only then", async () => {
  const cases: Array<
    [
      agent: Parameters<Paseo["isBackground"]>[0],
      workspace: unknown,
      background: boolean,
      calls: number,
    ]
  > = [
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
  const closed = host({ workspace: fails(lost()) }),
    first = host({ workspace: fails(new Error("busy")) }),
    second = host({ workspace: fails(new Error("busy")) });
  const { logged } = await quietly(async () => {
    await assert.rejects(bind(closed.raw).isBackground(agent));
    for (const { raw } of [first, first, second])
      assert.equal(await bind(raw).isBackground(agent), false);
    await bind(second.raw).isBackground({ background: false, workspaceId: "w2" });
  });
  assert.deepEqual(
    logged,
    ["w1", "w2"].map((id) => [
      `[usage-auto-resume] could not read workspace ${id}; using the agent's own background flag`,
      "Error: busy",
    ]),
  );
  assert.deepEqual([first.calls.length, second.calls.length], [2, 2]);
});

test("labels are the nonblank names, the last one given for each provider", async () => {
  const entries = [
    { provider: "codex", label: " Codex Work " },
    { provider: "claude", label: "  " },
    { provider: "other" },
    { provider: "mine", label: "First" },
    { provider: "mine", label: "Last" },
  ];
  const named = await quietly(() =>
    createPaseoBinder()(host({ providers: () => ({ entries }) }).raw).labels(),
  );
  assert.deepEqual(
    [[...named.value], named.logged],
    [
      [
        ["codex", "Codex Work"],
        ["mine", "Last"],
      ],
      [],
    ],
  );
  const empty = await quietly(() =>
    createPaseoBinder()(host({ providers: () => ({ entries: [] }) }).raw).labels(),
  );
  assert.deepEqual([[...empty.value], empty.logged], [[], []]);
});

test("binding asks nothing, and a continue is sent before `sendContinue` returns", () => {
  const { raw, calls } = host();
  const paseo = createPaseoBinder()(raw);
  assert.deepEqual(calls, []);
  void paseo.sendContinue("a1", "Go on.");
  assert.deepEqual(calls, [OPERATIONS.sendContinue.call]);
});
