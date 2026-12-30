import assert from "node:assert/strict";
import test from "node:test";
import { createSessionFreshness, eligibleFor } from "./session-freshness";
import {
  captureLaunch,
  captureTokens,
  NATIVE_ROUTE,
  routed,
  type LaunchContext,
  type RouteReading,
} from "./session-launch";
import type { AgentRead } from "../paseo/paseo";
import type { PaseoAgent } from "../paseo/paseo-types";

const open = (
  fields: {
    agentId?: string;
    provider?: string;
    purpose?: string;
    env?: Record<string, string>;
    labels?: Record<string, string> | null;
  } = {},
) =>
  ({
    agentId: "a1",
    provider: "codex",
    purpose: "interactive",
    env: { CODEX_HOME: "/codex" },
    ...fields,
  }) as Parameters<ReturnType<typeof createSessionFreshness>["opened"]>[0];
const agent = (fields: Partial<PaseoAgent> & { sessionId?: string | null } = {}): PaseoAgent => {
  const { sessionId, ...rest } = fields;
  return {
    id: "a1",
    provider: "codex",
    archivedAt: null,
    runtimeInfo: sessionId === undefined ? undefined : { sessionId },
    ...rest,
  } as unknown as PaseoAgent;
};
const found = (value: PaseoAgent): AgentRead => ({ kind: "found", agent: value });
const saved = (fields: { provider?: string; launch?: LaunchContext }) => ({
  provider: "codex",
  launch: { env: { CODEX_HOME: "/saved" }, authEnv: {} },
  ...fields,
});

test("only a same-agent interactive, non-subagent open invalidates an operation", () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  fresh.opened(open({ purpose: "history" }));
  fresh.opened(open({ labels: { "paseo.parent-agent-id": "p1" } }));
  fresh.opened(open({ agentId: "a2" }));
  assert.equal(op.current(), true);
  fresh.opened(open());
  assert.equal(op.current(), false);
  assert.equal(fresh.begin("a1").current(), true);
});

test("a close or a forget invalidates; a reopen with identical settings still counts", () => {
  const fresh = createSessionFreshness();
  fresh.opened(open());
  const beforeClose = fresh.begin("a1");
  fresh.closed("a1");
  assert.equal(beforeClose.current(), false);
  const beforeReopen = fresh.begin("a1");
  fresh.opened(open());
  assert.equal(beforeReopen.current(), false);
  const beforeForget = fresh.begin("a1");
  fresh.forgotten("a1");
  assert.equal(beforeForget.current(), false);
});

test("the route prefers the session opened on the asked provider, then that provider's saved launch, never its tokens", () => {
  const fresh = createSessionFreshness();
  const request = open({ env: { CODEX_HOME: "/codex", CODEX_ACCESS_TOKEN: "synthetic-token" } });
  fresh.opened(request);
  assert.deepEqual(captureTokens(request), { CODEX_ACCESS_TOKEN: "synthetic-token" });
  assert.deepEqual(fresh.begin("a1").route("codex", saved({})), {
    launch: captureLaunch(request),
    tokens: { CODEX_ACCESS_TOKEN: "synthetic-token" },
  });
  const other = saved({});
  assert.deepEqual(
    fresh.begin("a1").route("claude", saved({ provider: "claude", launch: other.launch })),
    { launch: other.launch, tokens: undefined },
  );
  assert.deepEqual(fresh.begin("a1").route("claude", other), {
    launch: undefined,
    tokens: undefined,
  });
  assert.deepEqual(fresh.begin("a1").route("claude", null), {
    launch: undefined,
    tokens: undefined,
  });
});

test("a close keeps the captured route for a reopen; a forget drops it", () => {
  const fresh = createSessionFreshness();
  const request = open();
  fresh.opened(request);
  fresh.closed("a1");
  assert.deepEqual(fresh.begin("a1").route("codex", null).launch, captureLaunch(request));
  fresh.forgotten("a1");
  assert.deepEqual(fresh.begin("a1").route("codex", null), {
    launch: undefined,
    tokens: undefined,
  });
});

test("a session's gateway route joins the launch it was opened with, and a read that finds none adds nothing", async () => {
  const fresh = createSessionFreshness();
  const first = open(),
    second = open({ env: { CODEX_HOME: "/second" } });
  let settle!: (read: RouteReading) => void;
  fresh.opened(
    first,
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  const op = fresh.begin("a1");
  fresh.opened(second, Promise.resolve({ route: undefined, cli: undefined }));
  assert.deepEqual(op.route("codex", null).launch, captureLaunch(first));
  settle({ route: "route-a", cli: undefined });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(op.route("codex", null).launch, routed(captureLaunch(first), "route-a"));
  assert.deepEqual(
    fresh.begin("a1").route("codex", null).launch,
    captureLaunch(second),
    "a late answer never reaches the next session",
  );
});

test("a session's login proves nothing while a refresh is still reading its route", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fresh = createSessionFreshness();
  await fresh.opened(open(), Promise.resolve({ route: NATIVE_ROUTE, cli: "codex" }));
  let settle!: (read: RouteReading) => void;
  const refresh = fresh.opened(
    { ...open(), reason: "refresh" },
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  const assessed = async () => {
    const route = fresh.begin("a1").settledRoute("codex", null, "codex");
    t.mock.timers.tick(2_000);
    const { uncertain, holds } = await route;
    return [uncertain, holds()];
  };
  assert.deepEqual(await assessed(), [true, false]);
  settle({ route: NATIVE_ROUTE, cli: "codex" });
  await refresh;
  assert.deepEqual(await assessed(), [undefined, true]);
});

test("only a session this plugin saw open counts as seen, not one a reservation saved", () => {
  const fresh = createSessionFreshness();
  assert.equal(fresh.begin("a1").saw("codex"), false);
  fresh.opened(open());
  assert.equal(fresh.begin("a1").saw("codex"), true);
  assert.equal(fresh.begin("a1").saw("claude"), false);
});

test("an operation remembers the route it began with, not a later open's", () => {
  const fresh = createSessionFreshness();
  const first = open({ env: { CODEX_HOME: "/first" } });
  fresh.opened(first);
  const op = fresh.begin("a1");
  fresh.opened(open({ env: { CODEX_HOME: "/second" } }));
  assert.deepEqual(op.route("codex", null).launch, captureLaunch(first));
});

test("the first readable agent binds the runtime session once; a different later ID is incompatible", () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  op.bindFirst(agent({ sessionId: "s1" }));
  op.bindFirst(agent({ sessionId: "s2" }));
  assert.equal(op.against(agent({ sessionId: "s1" }))(), true);
  assert.equal(op.against(agent({ sessionId: "s2" }))(), false);
  assert.equal(op.against(agent({ sessionId: null }))(), true);
  assert.equal(op.against(null)(), true);
});

test("a first read without an ID stays unbound-to-nothing, so later IDs never conflict", () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  op.bindFirst(agent({ sessionId: "   " }));
  op.bindFirst(agent({ sessionId: "s2" }));
  assert.equal(op.against(agent({ sessionId: "s3" }))(), true);
  const missing = fresh.begin("a1");
  missing.bindFirst(null);
  missing.bindFirst(agent({ sessionId: "s2" }));
  assert.equal(missing.against(agent({ sessionId: "s3" }))(), true);
});

test("two overlapping operations bind independently", () => {
  const fresh = createSessionFreshness();
  const one = fresh.begin("a1");
  const two = fresh.begin("a1");
  one.bindFirst(agent({ sessionId: "s1" }));
  two.bindFirst(agent({ sessionId: "s2" }));
  assert.equal(one.against(agent({ sessionId: "s2" }))(), false);
  assert.equal(two.against(agent({ sessionId: "s2" }))(), true);
});

test("a guard from against() reads the epoch when called, so an open after it was made defeats it", () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  const guard = op.against(agent());
  assert.equal(guard(), true);
  fresh.closed("a1");
  assert.equal(guard(), false);
});

test("admission refuses a missing, archived or switched agent and treats unreadable by the caller's rule", () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  assert.equal(op.admit("codex", { kind: "missing", agent: null }, "allow"), null);
  assert.equal(
    op.admit(
      "codex",
      found(agent({ archivedAt: "2026-10-06T00:00:00.000Z" } as Partial<PaseoAgent>)),
      "allow",
    ),
    null,
  );
  assert.equal(
    op.admit("codex", found(agent({ provider: "claude" } as Partial<PaseoAgent>)), "allow"),
    null,
  );
  assert.equal(
    op.admit("codex", { kind: "unreadable", agent: null, cause: new Error("x") }, "deny"),
    null,
  );
  assert.equal(
    typeof op.admit("codex", { kind: "unreadable", agent: null, cause: new Error("x") }, "allow"),
    "function",
  );
  assert.equal(typeof op.admit("codex", found(agent()), "deny"), "function");
});

test("admission refuses stale evidence, and its guard rechecks the epoch and session inside the write", () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  op.bindFirst(agent({ sessionId: "s1" }));
  assert.equal(op.admit("codex", found(agent({ sessionId: "s2" })), "allow"), null);
  const guard = op.admit("codex", found(agent({ sessionId: "s1" })), "allow");
  assert.ok(guard);
  assert.equal(guard(), true);
  fresh.opened(open());
  assert.equal(guard(), false);
  assert.equal(op.admit("codex", found(agent({ sessionId: "s1" })), "allow"), null);
});

test("an early result reads nothing when the epoch is stale or no ID was bound", async () => {
  const fresh = createSessionFreshness();
  let reads = 0;
  const read = async (): Promise<AgentRead> => {
    reads += 1;
    return found(agent());
  };
  const unbound = fresh.begin("a1");
  unbound.bindFirst(agent());
  assert.equal(await unbound.beforeEarlyResult("codex", read), true);
  const stale = fresh.begin("a1");
  stale.bindFirst(agent({ sessionId: "s1" }));
  fresh.closed("a1");
  assert.equal(await stale.beforeEarlyResult("codex", read), false);
  assert.equal(reads, 0);
});

test("with a bound ID, an early result rereads once and needs a readable, eligible, compatible agent", async () => {
  const cases: Array<[AgentRead, boolean]> = [
    [found(agent({ sessionId: "s1" })), true],
    [found(agent({ sessionId: null })), true],
    [found(agent({ sessionId: "s2" })), false],
    [found(agent({ sessionId: "s1", provider: "claude" } as Partial<PaseoAgent>)), false],
    [
      found(
        agent({ sessionId: "s1", archivedAt: "2026-10-06T00:00:00.000Z" } as Partial<PaseoAgent>),
      ),
      false,
    ],
    [{ kind: "missing", agent: null }, false],
    [{ kind: "unreadable", agent: null, cause: new Error("x") }, false],
  ];
  for (const [result, expected] of cases) {
    const fresh = createSessionFreshness();
    const op = fresh.begin("a1");
    op.bindFirst(agent({ sessionId: "s1" }));
    let reads = 0;
    assert.equal(
      await op.beforeEarlyResult("codex", async () => {
        reads += 1;
        return result;
      }),
      expected,
      JSON.stringify(result),
    );
    assert.equal(reads, 1);
  }
});

test("a same-agent close during the early reread defeats it; another agent's does not", async () => {
  for (const [closing, expected] of [
    ["a1", false],
    ["a2", true],
  ] as const) {
    const fresh = createSessionFreshness();
    const op = fresh.begin("a1");
    op.bindFirst(agent({ sessionId: "s1" }));
    assert.equal(
      await op.beforeEarlyResult("codex", async () => {
        fresh.closed(closing);
        return found(agent({ sessionId: "s1" }));
      }),
      expected,
    );
  }
});

test("a closed connection during the early reread propagates", async () => {
  const fresh = createSessionFreshness();
  const op = fresh.begin("a1");
  op.bindFirst(agent({ sessionId: "s1" }));
  const error = Object.assign(new Error("lost"), { name: "DaemonConnectionError" });
  await assert.rejects(
    op.beforeEarlyResult("codex", async () => {
      throw error;
    }),
    (thrown) => thrown === error,
  );
});

test("eligibility is presence, not archived, and the same provider", () => {
  assert.equal(eligibleFor(agent(), "codex"), true);
  assert.equal(eligibleFor(null, "codex"), false);
  assert.equal(eligibleFor(agent({ provider: "claude" } as Partial<PaseoAgent>), "codex"), false);
  assert.equal(
    eligibleFor(agent({ archivedAt: "2026-10-06T00:00:00.000Z" } as Partial<PaseoAgent>), "codex"),
    false,
  );
});
