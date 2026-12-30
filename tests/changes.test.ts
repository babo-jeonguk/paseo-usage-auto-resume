import assert from "node:assert/strict";
import { test } from "node:test";
import { createChangeFeed, createChangeSubscriptions } from "../server/changes";
import { AccountDenied, type Account } from "../server/paseo/access";
import { changes } from "./support/changes";
import { settleable } from "./support/gate";
import { idle, runCase, runChild } from "./support/idle-child";

function subscriber(
  subscriptions: ReturnType<typeof createChangeSubscriptions>,
  account?: Account,
  alreadyAborted = false,
) {
  const seen: number[] = [],
    heard = changes(),
    released = new AbortController();
  if (alreadyAborted) released.abort();
  const answer = subscriptions.listen({
    push: async (revision) => {
      seen.push(revision);
      heard.changed();
    },
    signal: released.signal,
    account,
  });
  let pending = true;
  const ended = () => {
    pending = false;
  };
  answer.then(ended, ended);
  return {
    seen,
    answer,
    pending: () => pending,
    release: () => released.abort(),
    pushed: (count: number) => heard.until(() => seen.length >= count),
  };
}

function reaching(confirmRead: Account["confirmRead"] = async () => {}) {
  const answers: Array<[agentId: string, outcome: string]> = [],
    heard = changes();
  const account: Account = {
    write: false,
    readable: async () => new Map(),
    withWrite: () => assert.fail("a change event writes nothing"),
    confirmRead: async (agentId) => {
      const index = answers.push([agentId, "pending"]) - 1;
      const settled = (outcome: string) => {
        answers[index] = [agentId, outcome];
        heard.changed();
      };
      heard.changed();
      try {
        await confirmRead(agentId);
        settled("allowed");
      } catch (error) {
        settled(error instanceof AccountDenied ? "denied" : "failed");
        throw error;
      }
    },
  };
  const answered = (count: number) =>
    heard.until(() => answers.filter(([, outcome]) => outcome !== "pending").length >= count);
  return { account, answers, answered };
}

async function hiddenChanges(): Promise<void> {
  const feed = createChangeFeed(),
    reach = reaching(async (agentId) => {
      if (agentId === "hidden") throw new AccountDenied();
    });
  const one = subscriber(createChangeSubscriptions(feed), reach.account);
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  const expected: typeof reach.answers = [];
  for (const [agentId, outcome, seen] of [
    ["hidden", "denied", [0]],
    ["open", "allowed", [0, 1]],
    ["hidden", "denied", [0, 1]],
    ["open", "allowed", [0, 1, 2]],
  ] as const) {
    expected.push([agentId, outcome]);
    feed.notify(agentId);
    await reach.answered(expected.length);
    assert.deepEqual(reach.answers.at(-1), [agentId, outcome]);
    if (outcome === "allowed") await one.pushed(seen.length);
    await idle();
    assert.deepEqual([reach.answers, one.seen], [expected, seen]);
  }
  assert.equal(one.pending(), true);
  one.release();
  assert.equal(await one.answer, undefined);
}

async function staysOpen(): Promise<void> {
  const feed = createChangeFeed(),
    subscriptions = createChangeSubscriptions(feed);
  const reaches = [reaching(), reaching(), reaching()],
    all = reaches.map(({ account }) => subscriber(subscriptions, account));
  const [first, ...others] = all;
  const logs = () => all.map(({ seen }) => seen),
    answers = () => reaches.map((reach) => reach.answers);
  await Promise.all(all.map((one) => one.pushed(1)));
  await idle();
  assert.deepEqual(
    [logs(), answers(), all.map((one) => one.pending())],
    [
      [[0], [0], [0]],
      [[], [], []],
      [true, true, true],
    ],
  );
  first!.release();
  assert.equal(await first!.answer, undefined);
  feed.notify("a1");
  await Promise.all(others.map((one) => one.pushed(2)));
  await idle();
  const heard = [
    [[0], [0, 1], [0, 1]],
    [[], [["a1", "allowed"]], [["a1", "allowed"]]],
  ];
  assert.deepEqual([logs(), answers()], heard);
  assert.deepEqual(
    others.map((one) => one.pending()),
    [true, true],
  );
  subscriptions.clear();
  assert.deepEqual(await Promise.all(others.map((one) => one.answer)), [undefined, undefined]);
  feed.notify("a2");
  await idle();
  assert.deepEqual([logs(), answers()], heard);
}

async function alreadyAborted(): Promise<void> {
  const feed = createChangeFeed(),
    subscriptions = createChangeSubscriptions(feed),
    reach = reaching();
  const one = subscriber(subscriptions, reach.account, true);
  assert.equal(await one.answer, undefined);
  feed.notify("a1");
  await idle();
  assert.deepEqual([one.seen, reach.answers, one.pending()], [[], [], false]);
  subscriptions.clear();
  await idle();
  assert.deepEqual([one.seen, reach.answers, one.pending()], [[], [], false]);
}

async function failedCheck(): Promise<void> {
  const feed = createChangeFeed(),
    busy = new Error("busy"),
    reach = reaching(async () => {
      throw busy;
    });
  const one = subscriber(createChangeSubscriptions(feed), reach.account);
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  feed.notify("a1");
  await assert.rejects(one.answer, (error) => error === busy);
  feed.notify("a2");
  await idle();
  assert.deepEqual([one.seen, reach.answers], [[0], [["a1", "failed"]]]);
}

async function checkInFlight(): Promise<void> {
  const feed = createChangeFeed(),
    entered = settleable<void>(),
    granted = settleable<void>();
  const reach = reaching(async () => {
    entered.resolve();
    await granted.promise;
  });
  const one = subscriber(createChangeSubscriptions(feed), reach.account);
  await one.pushed(1);
  assert.deepEqual(one.seen, [0]);
  feed.notify("a1");
  await entered.promise;
  one.release();
  assert.equal(await one.answer, undefined);
  granted.resolve();
  await idle();
  assert.deepEqual([one.seen, reach.answers], [[0], [["a1", "allowed"]]]);
}

if (!runChild({ staysOpen, alreadyAborted, hiddenChanges, failedCheck, checkInFlight })) {
  test("a listener that throws does not stop the others", (t) => {
    const errors = t.mock.method(console, "error", () => {});
    const feed = createChangeFeed();
    const seen: string[] = [];
    feed.subscribe(() => {
      throw new Error("boom");
    });
    const stop = feed.subscribe((agentId) => seen.push(agentId));
    feed.notify("a1");
    stop();
    feed.notify("a2");
    assert.deepEqual(seen, ["a1"]);
    assert.match(String(errors.mock.calls[0]!.arguments[0]), /change listener failed/);
  });

  test(
    "a subscription is told to read as it opens, and then of every change",
    { timeout: 5000 },
    async () => {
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
    },
  );

  test("a subscription stays open until it is aborted or the plugin stops", () =>
    runCase(import.meta.url, "staysOpen"));

  test("an already aborted subscription neither reads nor pushes", () =>
    runCase(import.meta.url, "alreadyAborted"));

  test("an account is told nothing of a change it may not read, not even that there was one", () =>
    runCase(import.meta.url, "hiddenChanges"));

  test("a change whose access could not be checked ends the subscription, so the screen reads again", () =>
    runCase(import.meta.url, "failedCheck"));

  test("a check still running when the subscription ends pushes nothing", () =>
    runCase(import.meta.url, "checkInFlight"));
}
