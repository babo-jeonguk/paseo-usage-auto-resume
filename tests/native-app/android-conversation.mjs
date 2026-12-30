import {
  PACKAGE,
  adbRefused,
  allNodes,
  approvalSheet,
  drawerOpen,
  findNode,
  labelled,
  nodeById,
  pillOf,
  systemDialog,
  uiTree,
} from "./android-ui.mjs";
import { WaitTimedOut, poll, realClock } from "./poll.mjs";

const APP_NAME = "Paseo";
const SCREEN_MS = 120_000;
const CONNECT_MS = 180_000;
const NAVIGATE_MS = 180_000;
const DRAWER_SETTLE_MS = 3_000;
const APPROVAL_SETTLE_MS = 20_000;
// On an emulator the approval sheet came 8 seconds after the app connected, and a tap that meets it opening declines
// the plugin for good.
const APPROVAL_OBSERVE_MS = 30_000;
// After a restart the app can show the last conversation briefly and then move to a new chat.
const PILL_HOLD_MS = 8_000;
const SELECT_SETTLE_MS = 30_000;
const LAUNCH_MS = 20_000;

export class PluginApprovalError extends Error {
  name = "PluginApprovalError";

  constructor(cause) {
    super(`Plugin approval failed: ${cause.message}`, { cause });
  }
}

const ofApp = (nodes) => nodes.some((node) => node.pkg === PACKAGE);
// The sheet shows a name with its ID in brackets, or the ID alone.
const names = (shown, id) => shown === id || shown.endsWith(` (${id})`);

function approvalStep(state, tree, { subject, now }) {
  const sheet = approvalSheet(tree);
  if (!sheet) {
    // Only the app itself, without the sheet, shows that the sheet is gone.
    if (state && !ofApp([...allNodes(tree)])) return { state, kind: "wait" };
    return { state: null, kind: state?.allowed ? "cleared" : "absent" };
  }
  const open = state ?? { since: now, allowed: false };
  if (now - open.since >= APPROVAL_SETTLE_MS)
    throw new PluginApprovalError(
      new Error(`the sheet stayed, Allow ${open.allowed ? "tapped" : "not tapped"}`),
    );
  // A sheet that is closing looks like a lost tap, so Allow is tapped once.
  if (open.allowed || !sheet.allow) return { state: open, kind: "wait" };
  if (!names(sheet.plugin, subject.plugin) || !names(sheet.host, subject.host))
    throw new PluginApprovalError(
      new Error(`the app asks to approve ${sheet.plugin} on ${sheet.host}`),
    );
  return { state: open, kind: "allow", node: sheet.allow };
}

const started = (launch, expected, launchedAt) => ({
  launch,
  expected,
  launchedAt,
  watch: null,
  approval: null,
  approved: false,
  route: null,
});
const watching = (start) => ({ ...start, watch: { connectedAt: null, settled: false } });

function settleStep(start, tree, now) {
  const { watch } = start;
  if (!watch || watch.settled) return start;
  // The header's menu button shows only once the app connected.
  const connectedAt = watch.connectedAt ?? (nodeById(tree, "menu-button") ? now : null);
  if (connectedAt === null) return start;
  const settled =
    start.approved ||
    (start.expected === "optional" &&
      (pillOf(tree) !== null || now - connectedAt >= APPROVAL_OBSERVE_MS));
  return { ...start, watch: { connectedAt, settled } };
}
const ready = (start) => !start.watch || start.watch.settled;
const approvalFailed = (start) =>
  start.approval !== null ||
  (start.expected === "required" &&
    start.watch !== null &&
    start.watch.connectedAt !== null &&
    !start.watch.settled);

function conversationMove(state, tree, { row, now, launchedAt }) {
  const { rowTapped, selectedAt, heldSince } = state ?? {
    rowTapped: false,
    selectedAt: null,
    heldSince: null,
  };
  const waiting = { rowTapped, selectedAt, heldSince: null };
  const nodes = tree ? [...allNodes(tree)] : [];
  if (!nodes.length) return { state: waiting, kind: "wait" };
  if (!ofApp(nodes))
    return now - launchedAt >= LAUNCH_MS ? { kind: "launch" } : { state: waiting, kind: "wait" };
  if (drawerOpen(tree)) {
    if (!rowTapped) {
      const node = nodeById(tree, row);
      return node
        ? { state: { rowTapped: true, selectedAt: now, heldSince: null }, kind: "tap", node }
        : { state: waiting, kind: "wait" };
    }
    // The 0.21.1 drawer has no button to close it. Back does, but on the home screen Back leaves the app.
    const node = nodeById(tree, "sidebar-close");
    const left = { ...waiting, rowTapped: false };
    return node ? { state: left, kind: "tap", node } : { state: left, kind: "back" };
  }
  const closed = { ...waiting, rowTapped: false };
  if (pillOf(tree)) {
    const since = heldSince ?? now;
    return {
      state: { ...closed, heldSince: since },
      kind: now - since >= PILL_HOLD_MS ? "done" : "wait",
    };
  }
  const menu = nodeById(tree, "menu-button");
  if (!menu || (selectedAt !== null && now - selectedAt < SELECT_SETTLE_MS))
    return { state: closed, kind: "wait" };
  return { state: closed, kind: "tap", node: menu };
}

// A field's visible label has the same name as the field.
const field = (label) => (tree) =>
  findNode(tree, (node) => node.cls === "android.widget.EditText" && node.desc === label);

export async function connectAndroidConversation({
  adb,
  clock = realClock,
  subject,
  row,
  port,
  expected,
  trail,
}) {
  let app;
  const shell = (...args) => adb(["shell", ...args]);
  const press = (node) => shell("input", "tap", String(node.x), String(node.y));

  // Null when the screen must not be acted on: Android's dialogs and the approval sheet are answered before anything
  // behind them.
  async function screen() {
    const tree = uiTree(await adb(["exec-out", "uiautomator", "dump", "/dev/tty"]));
    const dialog = systemDialog(tree, APP_NAME);
    if (dialog) {
      await press(dialog.answer);
      trail.systemDialogs.push(dialog.title);
      return null;
    }
    const step = approvalStep(app.approval, tree, { subject, now: clock.now() });
    app.approval = step.state;
    if (step.kind === "allow") {
      try {
        await press(step.node);
      } catch (error) {
        throw new PluginApprovalError(error);
      }
      app.approval = { ...step.state, allowed: true };
      trail.pluginApprovals.push({ launch: app.launch, outcome: "tapped" });
    }
    if (step.kind === "cleared") {
      app.approved = true;
      trail.pluginApprovals.at(-1).outcome = "allowed";
    }
    if (step.kind !== "absent" && step.kind !== "cleared") return null;
    app = settleStep(app, tree, clock.now());
    return ready(app) || !ofApp([...allNodes(tree)]) ? tree : null;
  }
  async function watch(look, what, timeout) {
    try {
      return await poll(look, what, timeout, { clock, retry: adbRefused });
    } catch (error) {
      if (error instanceof WaitTimedOut && approvalFailed(app))
        throw new PluginApprovalError(error);
      throw error;
    }
  }
  const find = (pick, what, timeout = SCREEN_MS) =>
    watch(
      async () => {
        const tree = await screen();
        return tree && pick(tree);
      },
      what,
      timeout,
    );
  const tap = async (pick, what) => {
    await press(await find(pick, what));
  };
  async function type(label, value) {
    await tap(field(label), `${label} field`);
    await shell("input", "keyevent", "KEYCODE_MOVE_END", ...Array(24).fill("KEYCODE_DEL"));
    await shell("input", "text", value);
  }

  async function launch(start) {
    app = start;
    await shell("monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1");
  }
  const relaunch = () => launch(watching(started("reopen", "optional", clock.now())));
  const settled = () =>
    watch(
      async () => {
        await screen();
        return ready(app);
      },
      `the app settled after its ${app.launch}`,
      CONNECT_MS,
    );
  const openConversation = () =>
    watch(
      async () => {
        const move = (from, tree) =>
          conversationMove(from, tree, { row, now: clock.now(), launchedAt: app.launchedAt });
        // Until this read and its move succeed, it counts as one that showed no ordinary screen.
        const before = app.route;
        app.route = move(before, null).state;
        const step = move(before, await screen());
        if (step.kind === "launch") {
          await relaunch();
          return false;
        }
        if (step.kind === "back") await shell("input", "keyevent", "KEYCODE_BACK");
        if (step.kind === "tap") await press(step.node);
        app.route = step.state;
        if (step.kind === "back" || step.kind === "tap") await clock.sleep(DRAWER_SETTLE_MS);
        return step.kind === "done";
      },
      "the conversation with the plugin pill",
      NAVIGATE_MS,
    );

  await launch(started("connect", expected, clock.now()));
  await tap(labelled("Direct connection"), "Direct connection");
  await type("Host", "127.0.0.1");
  await type("Port", port);
  const connect = await find(labelled("Connect"), "Connect");
  // The app may connect from this tap on, and is not acted on again until it settled.
  app = watching(app);
  await press(connect);
  await settled();
  await openConversation();
  return {
    find,
    tap,
    async reopen() {
      await relaunch();
      await settled();
      await openConversation();
    },
  };
}
