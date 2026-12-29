import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountDenied, admitting, callerPaseo, ownConnection, type Account } from "./access";
import { createPaseoBinder } from "./paseo-adapter";
import { rawPaseo, scriptedPaseo, type RawAnswers } from "./test-paseo";

const READER = ["workspace.read"], WRITER = ["workspace.read", "workspace.write"], OWNER = [...WRITER, "daemon.manage", "daemon.read"];
const refusal = () => Object.assign(new Error("out of scope"), { code: "access_denied", requestId: "r", userMessage: "out of scope" });
const found = (id: unknown) => ({ agent: { id, title: `title of ${String(id)}` }, project: null });

function caller(permissions: readonly string[], answers: RawAnswers = {}, now: readonly string[] = permissions) {
  const clock = { at: 0 };
  const asked: string[] = [];
  const raw = rawPaseo({ agent: found, access: () => ({ currentAccount: { permissions: now } }), ...answers }, (request) => { asked.push(request); });
  const service = scriptedPaseo({ configuration: [{ config: { providers: { codex: { from: "plugin" } } } }] });
  const paseo = callerPaseo(createPaseoBinder(), { paseo: raw, account: { permissions } }, service, () => clock.at);
  return { paseo, account: paseo.account!, asked, clock };
}
// Access waits only on the fakes of a test here, so after one turn of the event loop nothing is left to run.
const drained = () => new Promise<void>((resolve) => setImmediate(resolve));
const denied = (run: Promise<unknown>) => assert.rejects(run, (error) => error instanceof AccountDenied);
const titles = (account: Account, ids: string[]) =>
  account.readable(ids, async (read) => read.kind === "found" ? read.agent.title : read.kind).then((map) => [...map].sort());

test("a permission is declared only on a host that gives the plugin its own connection", () => {
  const contract = { name: "auto-resume.list" };
  const own = rawPaseo({});
  assert.deepEqual(admitting({ paseo: own }, contract, "workspace.read"), { name: "auto-resume.list", permissions: ["workspace.read"] });
  assert.equal(ownConnection({ paseo: own }), own);
  // COMPAT(serverPaseo): added in v0.23.0, remove these two assertions once floor >= v0.23.0.
  assert.deepEqual(admitting({}, contract, "workspace.read"), contract);
  assert.equal(ownConnection({}), undefined);
});

// COMPAT(serverPaseo): added in v0.23.0, remove this case once floor >= v0.23.0.
test("on a host without its own connection a request has no account to check", async () => {
  const paseo = callerPaseo(createPaseoBinder(), { paseo: rawPaseo({ agent: found, config: () => ({ config: { providers: {} } }) }) }, undefined);
  assert.equal(paseo.account, undefined);
  assert.deepEqual(await paseo.configuration(), { config: { providers: {} } });
});

test("the plugin reads the configuration an account may not read, and the account reads the conversation", async () => {
  const { paseo, asked } = caller(WRITER);
  assert.deepEqual(await paseo.configuration(), { config: { providers: { codex: { from: "plugin" } } } });
  assert.equal((await paseo.agent("a1")).kind, "found");
  assert.deepEqual(asked, ["agent a1"]);
});

const busy = new Error("busy");
const outcome = (run: Promise<unknown>) => run.then(
  () => "admitted", (error: unknown) => error instanceof AccountDenied ? "refused" : error === busy ? "failed" : `unexpected ${String(error)}`);
const ACCOUNTS = {
  "a reader": [READER, READER], "a writer": [WRITER, WRITER], "a manager": [OWNER, OWNER],
  "a manager who lost managing": [OWNER, WRITER], "a manager who lost writing": [OWNER, ["workspace.read", "daemon.manage"]],
  "a manager who lost both": [OWNER, READER],
} as const;
const A = "admitted", D = "refused", F = "failed";
// For each account above, in order: what reading gives, then what changing gives. `row` is what a list shows once admitted.
const REACH: Record<string, { agent: (id: unknown) => unknown; read: string[]; write: string[]; row?: string }> = {
  "the very conversation": { agent: found, row: "title of a1", read: [A, A, A, A, A, A], write: [D, A, A, A, D, D] },
  "another whose ID begins the same": { agent: () => found("a1-longer"), read: [D, D, D, D, D, D], write: [D, D, D, D, D, D] },
  "a refusal": { agent: () => { throw refusal(); }, read: [D, D, D, D, D, D], write: [D, D, D, D, D, D] },
  "no conversation": { agent: () => null, row: "missing", read: [D, D, A, D, A, D], write: [D, D, A, D, D, D] },
  "a failure": { agent: () => { throw busy; }, row: "unreadable", read: [F, F, A, F, A, F], write: [D, F, A, F, D, D] },
};

test("reach follows what Paseo answers for the conversation and what the account may do now", async () => {
  for (const [answer, { agent, read, write, row }] of Object.entries(REACH)) {
    for (const [index, [who, [session, now]]] of Object.entries(ACCOUNTS).entries()) {
      const { account } = caller(session, { agent: (id) => id === "near" ? found(id) : agent(id) }, now), label = `${who}, ${answer}`;
      assert.equal(await outcome(account.confirm("a1", "read")), read[index], `${label}, reading`);
      assert.equal(await outcome(account.confirm("a1", "write")), write[index], `${label}, changing`);
      const listed = titles(account, ["a1", "near"]), near = ["near", "title of near"];
      if (read[index] === F) await assert.rejects(listed, (error) => error === busy, `${label}, listing`);
      else assert.deepEqual(await listed, read[index] === A ? [["a1", row], near] : [near], `${label}, listing`);
    }
  }
});

test("a connection that ended is a failure for everybody", async () => {
  const lost = new Error("Daemon client closed");
  for (const permissions of [WRITER, OWNER]) {
    const { account } = caller(permissions, { agent: () => { throw lost; } });
    for (const run of [account.confirm("a1", "read"), account.confirm("a1", "write"), titles(account, ["a1"])]) {
      await assert.rejects(run, (error) => error === lost);
    }
  }
});

test("a session without write access changes nothing, whatever the account may do elsewhere", async () => {
  const { account, asked } = caller(READER, {}, WRITER);
  assert.deepEqual([account.write, caller(WRITER).account.write], [false, true]);
  await denied(account.confirm("a1", "write"));
  assert.deepEqual(asked, []);
});

test("current permissions that Paseo refuses or fails to give count only where they decide", { timeout: 5000 }, async () => {
  for (const [access, needed] of [[() => { throw refusal(); }, D], [() => { throw busy; }, F]] as const) {
    assert.equal(await outcome(caller(WRITER, { access }).account.confirm("a1", "write")), needed);
    const gone = caller(OWNER, { access, agent: () => null }).account;
    assert.equal(await outcome(gone.confirm("a1", "read")), needed);
    assert.equal(await outcome(caller(OWNER, { access }).account.confirm("a1", "read")), A);
    assert.equal(await outcome(caller(OWNER, { access, agent: () => found("a1-longer") }).account.confirm("a1", "write")), D);
  }
  assert.equal(await outcome(caller(OWNER, { access: () => new Promise(() => {}) }).account.confirm("a1", "read")), A);
});

test("one answer about the account decides a change, not two that never held together", async () => {
  const answers = [WRITER, ["workspace.read", "daemon.manage"]];
  const { account } = caller(OWNER, { agent: () => null, access: () => ({ currentAccount: { permissions: answers.shift() ?? [] } }) });
  await denied(account.confirm("a1", "write"));
});

test("a confirmation counts for one second from the last answer it needed", { timeout: 5000 }, async () => {
  for (const [first, last] of [["agent", "access"], ["access", "agent"]] as const) {
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      return { opened, open };
    };
    const asked = { agent: gate(), access: gate() }, answer = { agent: gate(), access: gate() };
    const { account, clock } = caller(WRITER, {
      agent: async (id) => { asked.agent.open(); await answer.agent.opened; return found(id); },
      access: async () => { asked.access.open(); await answer.access.opened; return { currentAccount: { permissions: WRITER } }; },
    });
    const confirmed = account.confirm("a1", "write");
    // Neither question may wait for the other's answer.
    await Promise.all([asked.agent.opened, asked.access.opened]);
    clock.at = 400;
    answer[first].open();
    await drained();
    clock.at = 800;
    answer[last].open();
    const counts = await confirmed;
    clock.at = 1_800;
    assert.equal(counts(), true, `${last} last`);
    clock.at = 1_801;
    assert.equal(counts(), false, `${last} last`);
  }
});

test("a row kept for who manages the host is judged again once it is old", async () => {
  for (const end of ["refused", "no longer managing"] as const) {
    let ended = false;
    const { account, clock } = caller(OWNER, {
      agent: () => { if (ended && end === "refused") throw refusal(); return null; },
      access: () => ({ currentAccount: { permissions: ended && end === "no longer managing" ? WRITER : OWNER } }),
    });
    assert.deepEqual([...await account.readable(["a1"], async () => { clock.at += 1_001; ended = true; return "row"; })], [], end);
  }
});

test("only conversations the account may read are returned", async () => {
  const agent = (id: unknown) => {
    if (id === "hidden") throw refusal();
    return id === "gone" ? null : found(id === "prefix" ? "prefix-longer" : id);
  };
  const ids = ["a", "hidden", "gone", "prefix", "b"];
  assert.deepEqual(await titles(caller(READER, { agent }).account, ids), [["a", "title of a"], ["b", "title of b"]]);
  assert.deepEqual(await titles(caller(OWNER, { agent }).account, ids), [["a", "title of a"], ["b", "title of b"], ["gone", "missing"]]);
});

test("an answer too old by the time the last one arrives is asked for again", { timeout: 5000 }, async () => {
  let early: unknown, answered!: () => void, arrive!: () => void, hidden = false, askedAgain = false;
  const earlyAnswered = new Promise<void>((resolve) => { answered = resolve; }), lateArrives = new Promise<void>((resolve) => { arrive = resolve; });
  const { account, clock } = caller(READER, {
    // Whichever conversation is asked for first answers at once, the other one late.
    agent: async (id) => {
      early ??= id;
      if (id !== early) await lateArrives;
      else if (hidden) { askedAgain = true; throw refusal(); }
      else answered();
      return found(id);
    },
  });
  const reading = account.readable(["a", "b"], async () => "row");
  await earlyAnswered;
  await drained();
  clock.at = 1_001;
  hidden = true;
  arrive();
  assert.deepEqual([...await reading], [[early === "a" ? "b" : "a", "row"]]);
  assert.equal(askedAgain, true);
});

test("access that ends while the details of a conversation are read is respected, and slow details are read once", async () => {
  for (const [ends, expected] of [[true, []], [false, [["a1", "details"]]]] as const) {
    let hidden = false, details = 0;
    const { account, clock } = caller(READER, { agent: (id) => { if (hidden) throw refusal(); return found(id); } });
    const read = await account.readable(["a1"], async () => {
      if (++details > 1) throw new Error("the details were read again");
      clock.at += 1_001;
      hidden = ends;
      return "details";
    });
    assert.deepEqual([...read], expected);
  }
});

test("a conversation whose workspace is refused is left out", async () => {
  const { paseo } = caller(READER, { agent: (id) => ({ agent: { id, workspaceId: "w1" }, project: null }), workspace: () => { throw refusal(); } });
  const read = await paseo.account!.readable(["a1"], async (answer) => paseo.isBackground(answer.agent!));
  assert.deepEqual([...read], []);
});
