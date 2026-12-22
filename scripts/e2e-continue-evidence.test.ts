import assert from "node:assert/strict";
import { test } from "node:test";
import { continueEvidence, type ModelRequest } from "../e2e/continue-evidence.mjs";

const MARK = "Continue the work.";
const request = (api: string, last: string, fields: Partial<ModelRequest> = {}): ModelRequest => ({ api, counted: true, url: "/v1/messages", last, ...fields });

/** A model log and a clock that only moves when the code waits; `later` adds requests at a time on it. */
function world(log: ModelRequest[] = [], later: Array<[atMs: number, ...ModelRequest[]]> = []) {
  let now = 0;
  const trace: string[] = [];
  const state: { handOver(): Promise<unknown>; unreadable?: Error } = { handOver: async () => undefined };
  const advance = (ms: number) => {
    now += ms;
    while (later[0] && later[0][0] <= now) { const [, ...added] = later.shift()!; log.push(...added); }
  };
  const continues = continueEvidence({
    requests: () => { trace.push("log"); if (state.unreadable) throw state.unreadable; return [...log]; },
    apis: { claude: "claude", antigravity: "agy" },
    defaultMark: MARK,
    waitFor: async (check, what, timeout, every) => {
      for (const until = now + timeout; now < until; advance(every)) { const value = await check(); if (value) return value; }
      throw new Error(`Timeout: ${what}`);
    },
    sleep: async (ms) => advance(ms),
    handOver: () => { trace.push("hand over"); return state.handOver(); },
  });
  return { log, trace, state, continues, now: () => now };
}

test("only a new continue of the suite counts, told by its own text", async () => {
  const w = world([request("claude", MARK), request("agy", "", { turns: [MARK] })]);
  const fresh = w.continues("claude"), custom = w.continues("claude", "Custom words");
  w.log.push(
    request("claude", "an ordinary prompt"), request("agy", `${MARK} again`, { turns: [`${MARK} again`] }),
    request("claude", MARK, { counted: false }), request("claude", MARK, { url: "/models/flash-lite" }),
  );
  fresh.none();
  w.log.push(request("claude", `${MARK} new`), request("claude", "Custom words and a note"));
  assert.equal(fresh.count(), 1);
  assert.throws(() => fresh.none(), /a continue to claude was sent/);
  assert.equal((await fresh.one()).last, `${MARK} new`);
  assert.equal((await custom.one()).last, "Custom words and a note");
});

test("Antigravity repeats earlier turns in each request, so a turn counts once", async () => {
  const w = world([request("agy", "x", { turns: ["Go", `t1 ${MARK}`] })]);
  const fresh = w.continues("antigravity");
  w.log.push(request("agy", "x", { turns: [`t1 ${MARK}`, "More"] }), request("agy", MARK));
  fresh.none();
  w.log.push(request("agy", "x", { turns: [`t1 ${MARK}`, `t2 ${MARK}`] }), request("agy", "y", { turns: [`t2 ${MARK}`] }));
  assert.equal((await fresh.one()).last, `t2 ${MARK}`);
});

test("a second continue fails the check, whether it comes with the first or shortly after", async () => {
  // Found at 5 s; the second look is at 11 s.
  for (const later of [[[5000, request("claude", MARK), request("claude", MARK)]], [[5000, request("claude", MARK)], [11_000, request("claude", MARK)]]] as Array<Array<[number, ...ModelRequest[]]>>) {
    const w = world([], later);
    await assert.rejects(w.continues("claude").one(), /2 new continues to claude/);
  }
});

test("no continue in time fails by naming the suite", async () => {
  const w = world();
  await assert.rejects(w.continues("claude").one(), /Timeout: a continue to claude/);
  assert.equal(w.now(), 240_000);
});

test("after a restart every look first hands the plugin its API, and a daemon not yet ready is no failure", async () => {
  const w = world([], [[6000, request("claude", MARK)]]);
  // It takes a moment, and the log is not read before it is over.
  w.state.handOver = async () => { await new Promise((resolve) => setImmediate(resolve)); w.trace.push("answered"); throw new Error("no daemon yet"); };
  const fresh = w.continues("claude");
  await fresh.one({ afterRestart: true });
  const look = ["hand over", "answered", "log"];
  assert.deepEqual(w.trace, ["log", ...look, ...look, ...look, "log"]);
  w.trace.length = 0;
  await fresh.one();
  assert.deepEqual(w.trace, ["log", "log"]);
});

test("a log that cannot be read is an error, not an absence, at any point", async () => {
  const w = world(), fresh = w.continues("claude");
  w.state.unreadable = new Error("ENOENT: model.jsonl");
  const same = (error: unknown) => error === w.state.unreadable;
  assert.throws(() => w.continues("claude"), same);
  assert.throws(() => fresh.count(), same);
  assert.throws(() => fresh.none(), same);
  await assert.rejects(fresh.one(), same);
  assert.equal(w.now(), 0, "it does not wait for the log to come back");
});
