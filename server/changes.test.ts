import assert from "node:assert/strict";
import { test } from "node:test";
import { createChangeFeed, createChangeSubscriptions } from "./changes";
import { AccountDenied, type Account } from "./paseo/access";

// Subscriptions wait only on the fakes of a test here, so after one turn of the event loop nothing is left to run.
const drained = () => new Promise<void>((resolve) => setImmediate(resolve));

const reaching = (confirm: (agentId: string) => Promise<void>): Account => ({
  write: false,
  confirm: async (agentId, need) => { assert.equal(need, "read"); await confirm(agentId); return () => true; },
  readable: async () => new Map(),
});

function subscriber(subscriptions: ReturnType<typeof createChangeSubscriptions>, account?: Account) {
  const seen: number[] = [], released = new AbortController();
  let arrived = () => {};
  const push = async (revision: number) => { seen.push(revision); arrived(); };
  const closed = subscriptions.listen({ push, signal: released.signal, account }).then(() => "quietly", (error: unknown) => String(error));
  return {
    seen, closed, release: () => released.abort(),
    pushed: async (count: number) => { while (seen.length < count) await new Promise<void>((resolve) => { arrived = resolve; }); },
    state: () => Promise.race([closed, drained().then(() => "open")]),
  };
}

test("a listener that throws does not stop the others", (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const feed = createChangeFeed();
  const seen: string[] = [];
  feed.subscribe(() => { throw new Error("boom"); });
  const stop = feed.subscribe((agentId) => seen.push(agentId));
  feed.notify("a1");
  stop();
  feed.notify("a2");
  assert.deepEqual(seen, ["a1"]);
  assert.match(String(errors.mock.calls[0]!.arguments[0]), /change listener failed/);
});

test("a subscription is told to read as it opens, and then of every change", async () => {
  // Paseo's app opens a subscription again on a new connection without telling the plugin's client, so a change made
  // while disconnected would stay hidden until the next one.
  const feed = createChangeFeed();
  feed.notify("a1");
  const one = subscriber(createChangeSubscriptions(feed));
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  feed.notify("a1");
  feed.notify("a2");
  await one.pushed(3);
  assert.deepEqual(one.seen, [0, 1, 2]);
});

test("a subscription stays open until it is aborted or the plugin stops", async () => {
  // Paseo closes the caller's connection once the handler returns.
  const feed = createChangeFeed();
  const subscriptions = createChangeSubscriptions(feed);
  const one = subscriber(subscriptions), two = subscriber(subscriptions);
  assert.equal(await one.state(), "open");
  one.release();
  assert.deepEqual([await one.closed, await two.state()], ["quietly", "open"]);
  feed.notify("a1");
  await two.pushed(2);
  await drained();
  assert.deepEqual([one.seen, two.seen], [[0], [0, 1]]);
  subscriptions.clear();
  assert.equal(await two.closed, "quietly");
  feed.notify("a1");
  await drained();
  assert.deepEqual(two.seen, [0, 1]);
});

test("an account is told nothing of a change it may not read, not even that there was one", async () => {
  const feed = createChangeFeed();
  const asked: string[] = [];
  const one = subscriber(createChangeSubscriptions(feed), reaching(async (agentId) => {
    asked.push(agentId);
    if (agentId === "hidden") throw new AccountDenied();
  }));
  for (const [agentId, seen] of [["hidden", [0]], ["open", [0, 1]], ["hidden", [0, 1]], ["open", [0, 1, 2]]] as const) {
    feed.notify(agentId);
    await one.pushed(seen.length);
    await drained();
    assert.deepEqual([asked.at(-1), one.seen], [agentId, seen]);
  }
  assert.equal(await one.state(), "open");
});

test("a change whose access could not be checked ends the subscription, so the screen reads again", async () => {
  const feed = createChangeFeed();
  const one = subscriber(createChangeSubscriptions(feed), reaching(async () => { throw new Error("busy"); }));
  feed.notify("a1");
  assert.equal(await one.closed, "Error: busy");
  feed.notify("a2");
  await drained();
  assert.deepEqual(one.seen, [0]);
});

test("a check still running when the subscription ends pushes nothing", async () => {
  const feed = createChangeFeed();
  let allow!: () => void;
  const one = subscriber(createChangeSubscriptions(feed), reaching(() => new Promise((resolve) => { allow = resolve; })));
  feed.notify("a1");
  await drained();
  one.release();
  allow();
  assert.equal(await one.closed, "quietly");
  assert.deepEqual(one.seen, [0]);
});
