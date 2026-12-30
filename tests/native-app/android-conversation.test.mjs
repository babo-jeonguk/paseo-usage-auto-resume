import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { PluginApprovalError, connectAndroidConversation } from "./android-conversation.mjs";
import {
  AppCrashed,
  adbRefused,
  approvalSheet,
  drawerOpen,
  labelled,
  nodeById,
  pillOf,
  systemDialog,
  uiTree,
} from "./android-ui.mjs";
import { WaitTimedOut } from "./poll.mjs";

// The screens were read from released Paseo apps while a sibling plugin was installed, so only its names are replaced.
const dump = async (name) =>
  (await readFile(new URL(`fixtures/${name}.xml`, import.meta.url), "utf8"))
    .replaceAll(
      "Auto Compact for Claude (auto-compact-for-claude)",
      "Usage Auto Resume (usage-auto-resume)",
    )
    .replaceAll('content-desc="Auto Compact"', 'content-desc="Auto Resume"')
    .replaceAll('text="Compact 43m"', 'text="Resume 18:53"');
const node = (attributes) =>
  `<node ${Object.entries(attributes)
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ")}/>`;
const app = (text, bounds, more) =>
  node({ package: "sh.paseo", class: "c", text, bounds, ...more });
const input = (name, bounds) =>
  app("", bounds, { class: "android.widget.EditText", "content-desc": name });
const SCREENS = {
  start: app("Direct connection", "[0,0][11,10]"),
  form:
    app("Host", "[0,0][10,10]") +
    input("Host", "[0,20][10,30]") +
    app("Port", "[0,40][10,50]") +
    input("Port", "[0,60][10,70]") +
    app("Connect", "[0,80][10,90]"),
  otherApp: node({
    package: "com.android.launcher3",
    "content-desc": "Paseo",
    bounds: "[0,0][10,10]",
  }),
  nothing: "ERROR: null root node returned by UiTestAutomationBridge.",
  newChat: await dump("paseo-0.21.1-new-chat"),
  sheet: await dump("paseo-0.21.1-sheet-over-new-chat"),
  drawer: await dump("paseo-0.21.1-drawer-over-conversation"),
  conversation: await dump("paseo-0.16.2-conversation"),
  stalled: await dump("system-ui-not-responding"),
  crashed: await dump("paseo-crashed"),
};
const ROW = "sidebar-workspace-row-srv_m323b0faaNue:wks_81643649eb3d7595";
const subject = { plugin: "usage-auto-resume", host: "srv_BBLsqN179e6i" };
const ALLOW = "tap Allow";
const FORM = [
  "launch",
  "tap Direct connection",
  "tap Host",
  "clear",
  "type 127.0.0.1",
  "tap Port",
  "clear",
  "type 6767",
  "tap Connect",
];
const DUMP = ["exec-out", "uiautomator", "dump", "/dev/tty"];
// Bounds as the captured screens give them, apart from how the driver finds and aims at a node.
const TARGETS = {
  start: [["Direct connection", 0, 0, 11, 10]],
  form: [
    ["Host", 0, 20, 10, 30],
    ["Port", 0, 60, 10, 70],
    ["Connect", 0, 80, 10, 90],
  ],
  newChat: [["menu", 32, 165, 147, 280]],
  drawer: [["row", 21, 496, 1059, 611]],
  sheet: [["Allow", 551, 1810, 1017, 1925]],
  stalled: [["Wait", 70, 1332, 1010, 1458]],
};
const refused = () => Object.assign(new Error("device offline"), { code: 1 });

function setup({
  expected = "optional",
  afterConnect = "conversation",
  host = subject.host,
  row = ROW,
} = {}) {
  let time = 0;
  const clock = {
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
  };
  const trail = { systemDialogs: [], pluginApprovals: [] },
    sent = [];
  const device = {
    screen: "start",
    on: {
      "tap Direct connection": () => {
        device.screen = "form";
      },
      "tap Connect": () => {
        device.screen = afterConnect;
      },
    },
  };
  let shown;
  const nameOf = (args) => {
    if (args[1] === "monkey") return "launch";
    if (args[2] === "text") return `type ${args[3]}`;
    if (args[2] === "keyevent") return args[3] === "KEYCODE_BACK" ? "back" : "clear";
    const [x, y] = args.slice(3).map(Number);
    const hit = TARGETS[shown]?.find(
      ([, left, top, right, bottom]) => left <= x && x < right && top <= y && y < bottom,
    );
    assert(hit, `missed tap on ${shown}: ${args}`);
    return `tap ${hit[0]}`;
  };
  const adb = async (args) => {
    if (isDeepStrictEqual(args, DUMP)) {
      time += 3000;
      shown = typeof device.screen === "function" ? device.screen() : device.screen;
      return SCREENS[shown];
    }
    const name = nameOf(args);
    sent.push({ name, at: time });
    device.on[name]?.();
    return "";
  };
  return {
    clock,
    trail,
    sent,
    device,
    names: () => sent.map(({ name }) => name),
    connect: () =>
      connectAndroidConversation({
        adb,
        clock,
        subject: { ...subject, host },
        row,
        port: "6767",
        expected,
        trail,
      }),
  };
}

test("the plugin pill is told from other things named Auto Resume by the time it shows", () => {
  const { node: pill, label } = pillOf(uiTree(SCREENS.conversation));
  assert.deepEqual({ label, x: pill.x, y: pill.y }, { label: "Resume 18:53", x: 245, y: 2001 });
  const row = `<node package="sh.paseo" content-desc="Auto Resume" bounds="[0,0][10,10]">${app("Auto Resume", "[0,0][10,10]")}</node>`;
  assert.equal(pillOf(uiTree(row)), null);
  assert.equal(pillOf(uiTree(SCREENS.newChat)), null);
});

test("captured screens are told apart by their test IDs", () => {
  assert.deepEqual(
    Object.keys(SCREENS).filter((name) => drawerOpen(uiTree(SCREENS[name]))),
    ["drawer"],
  );
  assert.deepEqual(
    Object.keys(SCREENS).filter((name) => approvalSheet(uiTree(SCREENS[name]))),
    ["sheet"],
  );
  const sheet = approvalSheet(uiTree(SCREENS.sheet));
  assert.deepEqual(
    [sheet.plugin, sheet.host],
    ["Usage Auto Resume (usage-auto-resume)", "localhost (srv_BBLsqN179e6i)"],
  );
  assert.equal(nodeById(uiTree(SCREENS.drawer), ROW).x, 540);
  assert.equal(labelled("A & B")(uiTree(app("A &amp; B", "[0,0][10,20]"))).y, 10);
});

test("a stalled system app is waited for, and a crash of Paseo is a failure", () => {
  assert.equal(
    systemDialog(uiTree(SCREENS.stalled), "Paseo").answer.resourceId,
    "android:id/aerr_wait",
  );
  assert.throws(() => systemDialog(uiTree(SCREENS.crashed), "Paseo"), AppCrashed);
  assert.equal(systemDialog(uiTree(SCREENS.conversation), "Paseo"), null);
});

test("only an answer from adb is tried again", () => {
  assert.equal(adbRefused(refused()), true);
  assert.equal(adbRefused({ code: null, killed: true }), true);
  assert.equal(adbRefused({ code: "ENOENT" }), false);
});

test("the app connects through its form and counts as open once its pill held for 8 seconds", async () => {
  const f = setup();
  await f.connect();
  assert.deepEqual(f.names(), FORM);
  assert(f.clock.now() - f.sent.at(-1).at >= 8_000);
});

test("the sheet for this plugin on this host is allowed once, and any other is refused", async () => {
  const f = setup({ expected: "required", afterConnect: "sheet" });
  f.device.on[ALLOW] = () => {
    f.device.screen = "conversation";
  };
  await f.connect();
  assert.deepEqual(f.names(), [...FORM, ALLOW]);
  assert.deepEqual(f.trail.pluginApprovals, [{ launch: "connect", outcome: "allowed" }]);

  const other = setup({ afterConnect: "sheet", host: "srv_other" });
  await assert.rejects(other.connect(), PluginApprovalError);
  assert.deepEqual(other.names(), FORM);
});

test("a required approval that never comes, or a sheet that stays, fails the approval", async () => {
  const never = setup({ expected: "required" });
  await assert.rejects(never.connect(), PluginApprovalError);
  assert.deepEqual(never.names(), FORM);
  const stays = setup({ afterConnect: "sheet" });
  await assert.rejects(stays.connect(), PluginApprovalError);
  assert.deepEqual(stays.names(), [...FORM, ALLOW]);
});

test("an app that may ask for approval is left alone for 30 seconds before the drawer is opened", async () => {
  const f = setup({ afterConnect: "newChat" });
  f.device.on["tap menu"] = () => {
    f.device.screen = "drawer";
  };
  f.device.on["tap row"] = () => {
    f.device.screen = "conversation";
  };
  await f.connect();
  assert.deepEqual(f.names(), [...FORM, "tap menu", "tap row"]);
  assert(f.sent.at(-2).at - f.sent.at(-3).at >= 30_000);
});

test("a drawer that stays is left before its row is tapped again, and a refused tap is made again", async () => {
  const f = setup();
  const phone = await f.connect();
  f.sent.length = 0;
  let rows = 0;
  f.device.on.launch = () => {
    f.device.screen = "drawer";
  };
  f.device.on["tap row"] = () => {
    rows += 1;
    if (rows === 1) throw refused();
    if (rows === 3) f.device.screen = "conversation";
  };
  await phone.reopen();
  assert.deepEqual(f.names(), ["launch", "tap row", "tap row", "back", "tap row"]);
});

test("another conversation is never opened in place of the wanted one", async () => {
  const f = setup({ afterConnect: "drawer", row: "sidebar-workspace-row-other" });
  await assert.rejects(f.connect(), WaitTimedOut);
  assert.deepEqual(f.names(), FORM);
});

test("another app in front is launched over, and an empty screen is waited out", async () => {
  const f = setup();
  const phone = await f.connect();
  f.sent.length = 0;
  const screens = ["conversation", "nothing", "nothing"];
  f.device.on.launch = () => {
    f.device.screen = f.names().length === 1 ? () => screens.shift() ?? "otherApp" : "conversation";
  };
  await phone.reopen();
  assert.deepEqual(f.names(), ["launch", "launch"]);
  assert(f.sent[1].at - f.sent[0].at >= 20_000);
});

test("a system dialog is answered before a check looks at the screen, and a crash ends the check", async () => {
  const f = setup();
  const phone = await f.connect();
  f.device.screen = "stalled";
  f.device.on["tap Wait"] = () => {
    f.device.screen = "conversation";
  };
  assert.equal((await phone.find(pillOf, "the pill")).label, "Resume 18:53");
  assert.deepEqual(f.trail.systemDialogs, ["System UI isn't responding"]);
  f.device.screen = "crashed";
  await assert.rejects(phone.find(pillOf, "the pill"), AppCrashed);
  f.device.screen = "newChat";
  await assert.rejects(phone.find(pillOf, "the pill", 5_000), WaitTimedOut);
});
