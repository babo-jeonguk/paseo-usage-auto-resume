import assert from "node:assert/strict";
import { test } from "node:test";
import { AppNotReady, awaitDesktopReady, desktopScreen } from "./desktop-start.mjs";
import { WaitTimedOut, poll } from "./poll.mjs";

const READY = { ready: true },
  SPLASH = {};
const error = (name) => ({ error: name });

// Shows `showing`, and after each click the next of `after`: a screen, or a list of screens for the reads to come.
async function start(showing, after = []) {
  let time = 0;
  const clock = {
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  };
  const clicks = [],
    errors = [];
  let screens = [showing].flat();
  const screen = {
    async look({ click } = {}) {
      const now = screens.length > 1 ? screens.shift() : screens[0];
      if (!now.error || now.error !== click) return now;
      clicks.push(click);
      screens = [after[clicks.length - 1] ?? now].flat();
      return { ...now, clicked: true };
    },
  };
  const failure = await awaitDesktopReady(screen, {
    retries: 3,
    errors,
    until: (read) => poll(read, "desktop app ready", 60_000, { clock }),
  }).then(
    () => null,
    (cause) => cause,
  );
  return { failure, clicks, errors };
}

test("a start that is ready clicks nothing", async () => {
  assert.deepEqual(await start([SPLASH, READY]), { failure: null, clicks: [], errors: [] });
});

test("three startup errors are retried, and a fourth fails the start", async () => {
  const rest = [error("b"), error("c")];
  const recovered = await start(error("a"), [...rest, READY]);
  assert.deepEqual([recovered.failure, recovered.clicks], [null, ["a", "b", "c"]]);
  const broken = await start(error("a"), [...rest, error("d")]);
  assert(broken.failure instanceof AppNotReady);
  assert.deepEqual(broken.clicks, ["a", "b", "c"]);
  assert.equal(broken.errors.length, 4);
});

test("an error that stays after its retry is one error, and one that left and came back is another", async () => {
  const stays = await start(error("a"));
  assert(stays.failure instanceof WaitTimedOut);
  assert.deepEqual(stays.clicks, ["a"]);
  const back = await start(error("a"), [[SPLASH, error("a")], READY]);
  assert.deepEqual([back.failure, back.clicks], [null, ["a", "a"]]);
});

test("an error gone before the click is not clicked", async () => {
  const f = await start([error("a"), READY]);
  assert.deepEqual([f.failure, f.clicks], [null, []]);
});

test("an app that opens its last conversation is ready, and a startup error is not", async (t) => {
  let content;
  const node = { checkVisibility: () => true };
  globalThis.window = {
    XPathResult: {},
    document: {
      evaluate: (path) => ({
        snapshotLength: path.includes(content) ? 1 : 0,
        snapshotItem: () => node,
      }),
    },
  };
  t.after(() => {
    delete globalThis.window;
  });
  const screen = desktopScreen({ evaluate: async (look, input) => look(input) });
  for (content of ['"New workspace"', '"message-input-root"'])
    assert.deepEqual(await screen.look(), READY, content);
  content = '"Retry"';
  assert.match((await screen.look()).error, /./);
  content = "nothing known";
  assert.deepEqual(await screen.look(), SPLASH);
});
