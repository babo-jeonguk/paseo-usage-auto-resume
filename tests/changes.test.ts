import assert from "node:assert/strict";
import { test } from "node:test";
import { createChangeFeed, createChangeSubscriptions } from "../server/changes";
import { AccountDenied, type Account } from "../server/paseo/access";
import { changes } from "./support/changes";
import { settleable } from "./support/gate";
import { idle, runCase, runChild } from "./support/idle-child";

function subscriber(subscriptions: ReturnType<typeof createChangeSubscriptions>, account?: Account) {
  const seen: number[] = [], heard = changes(), released = new AbortController();
  const answer = subscriptions.listen({
    push: async (revision) => { seen.push(revision); heard.changed(); }, signal: released.signal, account,
  });
  let pending = true;
  const ended = () => { pending = false; };
  answer.then(ended, ended);
  return { seen, answer, pending: () => pending, release: () => released.abort(), pushed: (count: number) => heard.until(() => seen.length >= count) };
}

const reader = (confirm: Account["confirm"]): Account => ({ write: false, confirm, readable: async () => new Map() });

function reaching(denied: string) {
  const answers: Array<[agentId: string, need: string, outcome: string]> = [], heard = changes();
  const account = reader(async (agentId, need) => {
    const outcome = agentId === denied ? "denied" : "allowed";
    answers.push([agentId, need, outcome]);
    heard.changed();
    if (outcome === "denied") throw new AccountDenied();
    return () => true;
  });
  return { account, answers, answered: (count: number) => heard.until(() => answers.length >= count) };
}

async function hiddenChanges(): Promise<void> {
  const feed = createChangeFeed(), reach = reaching("hidden");
  const one = subscriber(createChangeSubscriptions(feed), reach.account);
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  const expected: typeof reach.answers = [];
  for (const [agentId, outcome, seen] of [
    ["hidden", "denied", [0]], ["open", "allowed", [0, 1]], ["hidden", "denied", [0, 1]], ["open", "allowed", [0, 1, 2]],
  ] as const) {
    expected.push([agentId, "read", outcome]);
    feed.notify(agentId);
    await reach.answered(expected.length);
    assert.deepEqual(reach.answers.at(-1), [agentId, "read", outcome]);
    if (outcome === "allowed") await one.pushed(seen.length);
    await idle();
    assert.deepEqual([reach.answers, one.seen], [expected, seen]);
  }
  assert.equal(one.pending(), true);
  one.release();
  assert.equal(await one.answer, undefined);
}

async function staysOpen(): Promise<void> {
  const feed = createChangeFeed(), subscriptions = createChangeSubscriptions(feed);
  const one = subscriber(subscriptions), two = subscriber(subscriptions);
  await Promise.all([one.pushed(1), two.pushed(1)]);
  assert.deepEqual([one.seen, two.seen], [[0], [0]]);
  await idle();
  assert.deepEqual([one.pending(), two.pending()], [true, true]);
  one.release();
  assert.equal(await one.answer, undefined);
  await idle();
  assert.equal(two.pending(), true);
  feed.notify("a1");
  await two.pushed(2);
  await idle();
  assert.deepEqual([one.seen, two.seen], [[0], [0, 1]]);
  subscriptions.clear();
  assert.equal(await two.answer, undefined);
  feed.notify("a1");
  await idle();
  assert.deepEqual([one.seen, two.seen], [[0], [0, 1]]);
}

async function failedCheck(): Promise<void> {
  const feed = createChangeFeed(), busy = new Error("busy");
  const one = subscriber(createChangeSubscriptions(feed), reader(async () => { throw busy; }));
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  feed.notify("a1");
  await assert.rejects(one.answer, (error) => error === busy);
  feed.notify("a2");
  await idle();
  assert.deepEqual(one.seen, [0]);
}

async function checkInFlight(): Promise<void> {
  const feed = createChangeFeed(), entered = settleable<void>(), granted = settleable<void>();
  const one = subscriber(createChangeSubscriptions(feed), reader(async () => { entered.resolve(); await granted.promise; return () => true; }));
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  feed.notify("a1");
  await entered.promise;
  one.release();
  granted.resolve();
  assert.equal(await one.answer, undefined);
  await idle();
  assert.deepEqual(one.seen, [0]);
}

if (!runChild({ staysOpen, hiddenChanges, failedCheck, checkInFlight })) {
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

  test("a subscription is told to read as it opens, and then of every change", { timeout: 5000 }, async () => {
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

  test("a subscription stays open until it is aborted or the plugin stops", () => runCase(import.meta.url, "staysOpen"));

  test("an account is told nothing of a change it may not read, not even that there was one", () => runCase(import.meta.url, "hiddenChanges"));

  test("a change whose access could not be checked ends the subscription, so the screen reads again", () => runCase(import.meta.url, "failedCheck"));

  test("a check still running when the subscription ends pushes nothing", () => runCase(import.meta.url, "checkInFlight"));
}
