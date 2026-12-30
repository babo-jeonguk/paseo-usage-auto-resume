import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { runResources } from "../../e2e/run-resources.mjs";
import { paseoHost } from "../../e2e/support/daemon.mjs";
import { PLUGIN } from "../../e2e/support/session.mjs";
import { iso, waitFor } from "../../e2e/support/waits.mjs";
import { connectAndroidConversation } from "./android-conversation.mjs";
import { androidDevice } from "./android-device.mjs";
import {
  PACKAGE,
  PILL_TITLE,
  drawerOpen,
  findNode,
  labelled,
  nodeById,
  pillOf,
} from "./android-ui.mjs";
import { nativeFixture, startFixture } from "./fixture.mjs";
import { observeResumeNow } from "./resume-wire.mjs";
import { attemptArgs, releaseRun, sha256 } from "./run.mjs";

const { args, requireInputs } = attemptArgs(
  { apk: "Paseo Android APK" },
  {
    sdk: process.env.ANDROID_HOME ?? join(homedir(), "Android", "Sdk"),
    // The full image starts dozens of apps after a wiped boot, and on two cores they stall for the whole run.
    "system-image": "system-images;android-34;google_atd;x86_64",
    port: "5584",
    "expect-plugin-approval": "optional",
  },
);
const cliDir = resolve(args.cli);
let device, observer, resources, host;

async function prepare() {
  requireInputs();
  assert.equal(process.platform, "linux", "The Android runner needs Linux with KVM");
  assert(
    ["optional", "required"].includes(args["expect-plugin-approval"]),
    "--expect-plugin-approval takes optional or required",
  );
  await access(args.apk);
}

async function use({ sandbox }, work) {
  device = await androidDevice({
    sandbox,
    sdk: resolve(args.sdk),
    systemImage: args["system-image"],
    port: Number(args.port),
  });
  host = await paseoHost({ cliDir, sandbox, clientId: "uar-native-android" });
  resources = runResources(host);
  await resources.use(
    async () => {
      await startFixture({ resources, sandbox, args });
      await work();
    },
    { deadlineMs: 60 * 60_000 },
  );
}

async function scenario({ sandbox, report, check, out }) {
  const trail = (report.trail = { systemDialogs: [], pluginApprovals: [] });
  const fixture = nativeFixture({
    resources,
    host,
    sandbox,
    args,
    report,
    daemonLog: sandbox.files.daemonLog,
  });
  const shot = (name) => device.screenshot(join(out, name + ".png"));
  const noPill = (tree) =>
    !drawerOpen(tree) && nodeById(tree, "message-input-root") !== null && pillOf(tree) === null;
  let phone, agent, job;
  const view = (tree) => nodeById(tree, "resume-conversation-" + agent.id);
  const popover = async () => {
    await phone.tap((tree) => pillOf(tree)?.node, "the pill");
    await phone.find(view, "the reservation sheet");
  };
  const resumeNow = async (expected) => {
    const asked = observer.answers.length;
    await phone.tap(labelled("Resume now"), "Resume now");
    await phone.tap(labelled("Send"), "Send");
    const answer = await waitFor(() => observer.answers[asked], "an answer to Resume now", 60_000);
    assert.deepEqual(answer, { id: job.id, result: expected });
  };

  await check("identity", async () => {
    report.build = { name: basename(args.apk), sha256: await sha256(args.apk) };
    await fixture.install();
    await fixture.patch(() => resources.client.reloadPlugin(PLUGIN));
    agent = await fixture.conversation("Native Android release");
    job = await fixture.limit(agent);
    const { android, sdk } = await device.boot();
    report.os = `Android ${android} (SDK ${sdk}) emulator`;
    await device.adb(["install", resolve(args.apk)], { timeout: 1_200_000 });
    const installed = await device.shell("dumpsys", "package", PACKAGE);
    report.paseo = {
      ...report.paseo,
      app: installed.match(/versionName=(\S+)/)?.[1] ?? null,
      daemon: host.version,
    };
    assert.equal(report.paseo.app, host.version, "the APK and --cli have the same version");
    const notifications = "android.permission.POST_NOTIFICATIONS";
    if (sdk >= 33 && installed.includes(notifications))
      await device.shell("pm", "grant", PACKAGE, notifications);
    return { plugin: report.plugin, paseo: report.paseo.app };
  });
  await check("allow", async () => {
    observer = await observeResumeNow({ cliDir, target: host.target });
    const port = host.target.split(":").at(-1);
    await device.adb(["reverse", `tcp:${port}`, `tcp:${observer.port}`]);
    phone = await connectAndroidConversation({
      adb: device.adb,
      port,
      row: agent.row,
      expected: args["expect-plugin-approval"],
      trail,
      subject: { plugin: PLUGIN, host: resources.client.getLastServerInfoMessage().serverId },
    });
    await shot("connected");
    return { approvals: trail.pluginApprovals };
  });
  await check("edit", async () => {
    await popover();
    await phone.tap(labelled("Delay 10 minutes"), "+10m");
    const dueAt = iso(Date.parse(job.dueAt) + 600_000);
    job = await waitFor(
      async () => {
        const now = await fixture.jobOf(agent);
        return now?.dueAt === dueAt ? now : null;
      },
      "the reservation to move",
      60_000,
    );
    await shot("sheet");
    return { dueAt };
  });
  const manual = fixture.newContinues("claude");
  await check("blocked", async () => {
    await fixture.setUsage({ usage: "limited", until: iso(Date.now() + 40 * 60_000) });
    await resumeNow("used_up");
    assert.deepEqual(await fixture.jobOf(agent), job);
    manual.none();
    return { continues: manual.count() };
  });
  await check("sent", async () => {
    await fixture.setUsage({});
    await resumeNow("sent");
    await manual.one();
    await fixture.settled(agent);
    await phone.find(noPill, "the conversation without the pill");
    assert.equal(await fixture.continuesIn(agent), 1);
    assert.deepEqual(
      (await fixture.history(agent)).map(({ outcome, trigger }) => [outcome, trigger]),
      [["continued", "manual"]],
    );
    return { continues: manual.count() };
  });
  await check("live", async () => {
    job = await fixture.limit(agent);
    const since = Date.now();
    // The app also reads the list every two minutes, which must not be what shows the pill.
    await phone.find(pillOf, "the pill in the open conversation", 60_000);
    return { shownAfterMs: Date.now() - since, dueAt: job.dueAt };
  });
  await check("history", async () => {
    await phone.tap((tree) => nodeById(tree, "menu-button"), "the menu");
    await phone.tap(
      (tree) =>
        drawerOpen(tree) &&
        findNode(tree, ({ pkg, text }) => pkg === PACKAGE && text === PILL_TITLE),
      "Auto Resume in the drawer",
    );
    await phone.tap(
      (tree) =>
        findNode(tree, ({ desc }) => desc.startsWith("Recent activity in the last 24 hours")),
      "Recent activity",
    );
    await phone.find(labelled("Continued · Resume now"), "the continue in Recent activity");
    await shot("history");
  });
  const automatic = fixture.newContinues("claude");
  await check("reopen", async () => {
    const before = await device.pid();
    assert(before, "the app runs");
    await device.shell("am", "force-stop", PACKAGE);
    assert.equal(await device.pid(), "");
    await phone.reopen();
    const after = await device.pid();
    assert(after && after !== before, "the app runs again as a new process");
    const { id, dueAt } = await fixture.jobOf(agent);
    assert.deepEqual({ id, dueAt }, { id: job.id, dueAt: job.dueAt });
    automatic.none();
    await shot("reopened");
    return { id, dueAt };
  });
  await check("due", async () => {
    await fixture.makeDue(job);
    await automatic.one();
    await fixture.settled(agent);
    await phone.find(noPill, "the conversation without the pill", 180_000);
    assert.equal(await fixture.continuesIn(agent), 2);
    assert.equal(
      (await fixture.history(agent)).filter(
        ({ outcome, trigger }) => outcome === "continued" && !trigger,
      ).length,
      1,
    );
    return { continues: automatic.count() };
  });
  await check("clean", async () => {
    const crashes = (await device.adb(["logcat", "-b", "crash", "-d"]))
      .split("\n")
      .filter((line) => line.includes(PACKAGE));
    assert.deepEqual(crashes, [], "the app crashed");
    await fixture.assertClean();
    return { systemDialogs: trail.systemDialogs };
  });
}

const report = await releaseRun({
  platform: "android-emulator",
  args,
  prepare,
  use,
  scenario,
  screenshot: async (path) => {
    await device?.screenshot(path);
  },
  clean: async () => {
    observer?.close();
    await device?.stop();
  },
});
// A scenario cut short by its deadline can still have waits open.
process.exit(report.result === "passed" ? 0 : 1);
