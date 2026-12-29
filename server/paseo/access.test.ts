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
const denied = (run: Promise<unknown>) => assert.rejects(run, (error) => error instanceof AccountDenied);
const titles = (account: Account, ids: string[]) =>
  account.readable(ids, async (read) => read.kind === "found" ? read.agent.title : read.kind).then((map) => [...map].sort());

test("a permission is declared only on a host that gives the plugin its own connection", () => {
  const contract = { name: "auto-resume.list" };
  const own = rawPaseo({});
  assert.deepEqual(admitting({ paseo: own }, contract, "workspace.read"), { name: "auto-resume.list", permissions: ["workspace.read"] });
  assert.deepEqual(admitting({}, contract, "workspace.read"), contract);
  assert.deepEqual([ownConnection({ paseo: own }), ownConnection({})], [own, undefined]);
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

test("a conversation is confirmed only when Paseo gives this account that very conversation", async () => {
  const refused = () => { throw refusal(); }, unknown = () => null, namedByPrefix = () => found("a1-longer");
  for (const agent of [refused, unknown, namedByPrefix]) {
    for (const need of ["read", "write"] as const) await denied(caller(WRITER, { agent }).account.confirm("a1", need));
  }
  const busy = new Error("busy"), lost = new Error("Daemon client closed");
  for (const failure of [busy, lost]) {
    await assert.rejects(caller(WRITER, { agent: () => { throw failure; } }).account.confirm("a1", "read"), (error) => error === failure);
  }
  await caller(READER).account.confirm("a1", "read");
});

test("a change needs write access both in this session and in the account now", async () => {
  assert.deepEqual([caller(READER).account.write, caller(WRITER).account.write], [false, true]);
  await caller(WRITER).account.confirm("a1", "write");
  await denied(caller(READER, {}, WRITER).account.confirm("a1", "write"));
  await denied(caller(WRITER, {}, READER).account.confirm("a1", "write"));
  await caller(WRITER, {}, READER).account.confirm("a1", "read");
});

test("who manages the host still reaches a conversation that is gone or unreadable, but not a refused one", async () => {
  for (const agent of [() => null, () => { throw new Error("busy"); }]) {
    await caller(OWNER, { agent }).account.confirm("a1", "write");
  }
  await denied(caller(OWNER, { agent: () => { throw refusal(); } }).account.confirm("a1", "read"));
  await denied(caller(OWNER, { agent: () => found("a1-longer") }).account.confirm("a1", "read"));
});

test("who no longer manages the host reaches no conversation that is gone or unreadable", async () => {
  for (const agent of [() => null, () => { throw new Error("busy"); }]) {
    const { account } = caller(OWNER, { agent }, WRITER);
    await denied(account.confirm("a1", "read"));
    await denied(account.confirm("a1", "write"));
    assert.deepEqual(await titles(account, ["a1"]), []);
  }
});

test("a confirmation counts for one second", async () => {
  const { account, clock } = caller(WRITER);
  clock.at = 5;
  const counts = await account.confirm("a1", "write");
  clock.at = 1_005;
  assert.equal(counts(), true);
  clock.at += 1;
  assert.equal(counts(), false);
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

test("a read that fails is not taken as a refusal", async () => {
  const busy = new Error("busy");
  const agent = (id: unknown) => { if (id === "b") throw busy; return found(id); };
  await assert.rejects(titles(caller(READER, { agent }).account, ["a", "b"]), (error) => error === busy);
  assert.deepEqual(await titles(caller(OWNER, { agent }).account, ["a", "b"]), [["a", "title of a"], ["b", "unreadable"]]);
});

test("an answer too old by the time the last one arrives is asked for again", async () => {
  let hidden = false;
  const { account, clock } = caller(READER, {
    agent: async (id) => {
      if (id === "slow") {
        await new Promise((resolve) => setImmediate(resolve));
        clock.at += 1_001;
        hidden = true;
      } else if (hidden) throw refusal();
      return found(id);
    },
  });
  assert.deepEqual(await titles(account, ["quick", "slow"]), [["slow", "title of slow"]]);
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
