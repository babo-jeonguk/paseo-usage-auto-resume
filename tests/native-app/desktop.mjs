import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { runResources } from "../../e2e/run-resources.mjs";
import { paseoHost } from "../../e2e/support/daemon.mjs";
import { iso, waitFor } from "../../e2e/support/waits.mjs";
import { PILL_LABEL, PILL_TITLE } from "./android-ui.mjs";
import { awaitDesktopReady, desktopScreen } from "./desktop-start.mjs";
import { nativeFixture, startFixture } from "./fixture.mjs";
import { attemptArgs, releaseRun, sha256 } from "./run.mjs";

const execute = promisify(execFile);
const isWin = process.platform === "win32";
const { args, requireInputs } = attemptArgs(
  { app: "extracted Paseo app directory" },
  { "expect-platform": process.platform },
);
const platform = new Map([
  ["linux", "desktop-linux"],
  ["win32", "desktop-windows"],
]).get(args["expect-platform"]);
assert(platform, "The desktop runner covers linux and win32; sign off macOS by hand");
const cliDir = resolve(args.cli);
let chromium, appDir;

async function prepare() {
  requireInputs();
  assert.equal(
    process.platform,
    args["expect-platform"],
    "Run this with the Node of the system under test",
  );
  assert(
    isWin || process.env.DISPLAY || process.env.WAYLAND_DISPLAY,
    "No display: run under xvfb-run",
  );
  assert(
    process.env.PW_ROOT,
    "Set PW_ROOT to the node_modules directory that holds playwright-core",
  );
  ({ chromium } = createRequire(join(resolve(process.env.PW_ROOT), "_.cjs"))("playwright-core"));
  appDir = await realpath(args.app);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

function desktopApp({ sandbox, report, appProxy }) {
  const userData = join(sandbox.root, "electron"),
    devTools = join(userData, "DevToolsActivePort");
  let child,
    browser,
    page,
    launches = 0;
  const instance = async () => JSON.parse(await readFile(join(sandbox.home, "paseo.pid"), "utf8"));
  const executableOf = async (pid) =>
    isWin
      ? (
          await execute(
            "powershell.exe",
            ["-NoProfile", "-Command", `(Get-Process -Id ${Number(pid)}).Path`],
            { timeout: 30_000, windowsHide: true },
          )
        ).stdout.trim()
      : readlink(`/proc/${pid}/exe`);
  // Another program can take the number of a daemon that ended.
  const owns = async (pid) =>
    alive(pid) && (await executableOf(pid).catch(() => "")).startsWith(appDir + sep);
  const app = {
    get page() {
      return page;
    },
    quit: false,
    instance,
    executableOf,
    launch(listen) {
      app.quit = false;
      const log = openSync(join(sandbox.root, `app-${++launches}.log`), "w");
      const display = Object.fromEntries(
        ["DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"]
          .filter((name) => process.env[name])
          .map((name) => [name, process.env[name]]),
      );
      // The app would download its own update, so its network goes to the refusing proxy. The daemon needs GitHub.
      const flags = `--proxy-server=${appProxy()} --proxy-bypass-list=localhost;127.0.0.1;[::1] --lang=en-US`;
      try {
        // Playwright's Electron launcher adds --inspect, which the app rejects.
        child = spawn(
          join(appDir, isWin ? "Paseo.exe" : "Paseo"),
          ["--no-sandbox", "--remote-debugging-port=0"],
          {
            cwd: sandbox.root,
            stdio: ["ignore", log, log],
            detached: !isWin,
            // Without a UTF-8 locale Chromium cannot read this run's path, and the app's storage does not open.
            env: {
              ...sandbox.env,
              ...display,
              ...(isWin ? {} : { LC_ALL: "C.UTF-8" }),
              PASEO_HOME: sandbox.home,
              PASEO_LISTEN: listen,
              PASEO_RELAY_ENABLED: "false",
              PASEO_ELECTRON_USER_DATA_DIR: userData,
              PASEO_ELECTRON_FLAGS: flags,
            },
          },
        );
      } finally {
        closeSync(log);
      }
      return child;
    },
    async ready() {
      const running = () =>
        assert(
          child.exitCode === null && child.signalCode === null,
          "the desktop app ended while it started",
        );
      const port = await waitFor(
        async () => {
          running();
          return Number((await readFile(devTools, "utf8").catch(() => "")).split("\n")[0]);
        },
        "the app's DevTools port",
        120_000,
      );
      browser = await waitFor(
        async () => {
          running();
          return chromium
            .connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 })
            .catch(() => null);
        },
        "the app's DevTools",
        120_000,
      );
      page = await waitFor(
        () =>
          browser
            .contexts()
            .flatMap((context) => context.pages())
            .find((tab) => tab.url().startsWith("paseo://")),
        "the app window",
        120_000,
      );
      page.setDefaultTimeout(60_000);
      page.on("pageerror", (error) => report.pageErrors.push(error.message));
      await awaitDesktopReady(desktopScreen(page), {
        retries: 3,
        errors: report.startupErrors,
        until: (read) => waitFor(read, "the desktop app to be ready", 240_000),
      });
      const skip = page.getByText("Skip setup", { exact: true });
      if (await skip.isVisible()) await skip.click();
    },
    // Closes the window as a user does. By default the app's daemon ends with it.
    async close() {
      const daemon = await instance().catch(() => null),
        window = page,
        connection = browser;
      page = browser = undefined;
      try {
        if (!window) return;
        await window.evaluate(() => {
          setTimeout(() => window.close(), 0);
        });
        await waitFor(
          () => child.exitCode !== null || child.signalCode !== null,
          "the app to quit",
          60_000,
          100,
        );
        await waitFor(() => !daemon || !alive(daemon.pid), "the app's daemon to end", 60_000, 100);
        app.quit = true;
      } finally {
        await connection?.close().catch(() => {});
        if (daemon && (await owns(daemon.pid))) {
          if (isWin)
            await execute("taskkill", ["/PID", String(daemon.pid), "/T", "/F"], {
              windowsHide: true,
            }).catch(() => {});
          else process.kill(daemon.pid, "SIGKILL");
        }
        // A port file left behind would name a port the next launch does not have.
        await rm(devTools, { force: true });
      }
    },
  };
  return app;
}

let app, resources, host, daemonLog, appProxyLog;

async function use({ sandbox, report }, work) {
  Object.assign(report, { pageErrors: [], startupErrors: [], approvals: 0 });
  daemonLog = join(sandbox.home, "daemon.log");
  appProxyLog = join(sandbox.root, "app-proxy.log");
  for (const path of [daemonLog, appProxyLog]) await writeFile(path, "");
  // The app reads its PATH from a login shell, whose message of the day breaks on a home with spaces.
  if (!isWin) await writeFile(join(sandbox.env.HOME, ".hushlogin"), "");
  let proxy;
  app = desktopApp({ sandbox, report, appProxy: () => proxy });
  // The app remembers its daemon's address, and for a user that address stays the same.
  host = await paseoHost({
    cliDir,
    sandbox: { ...sandbox, files: { ...sandbox.files, daemonLog } },
    clientId: "uar-native-desktop",
    launch: app.launch,
    ready: app.ready,
    reuseListen: true,
  });
  resources = runResources({
    launchHelper: host.launchHelper,
    launchDaemon: host.launchDaemon,
    connect: host.connect,
    requestStop: app.close,
    workerPid: async () => (await app.instance()).pid,
  });
  await resources.use(
    async () => {
      const [{ port }] = await once(
        resources.helper("blackhole-proxy.mjs", ["0", appProxyLog]),
        "message",
      );
      proxy = `http://127.0.0.1:${port}`;
      await startFixture({ resources, sandbox, args });
      await work();
    },
    { deadlineMs: 30 * 60_000 },
  );
}

async function scenario({ sandbox, report, check, out }) {
  const fixture = nativeFixture({ resources, host, sandbox, args, report, daemonLog });
  const button = (name, scope = app.page) =>
    scope.getByRole("button", { name, exact: typeof name === "string" });
  const pill = () => button(PILL_TITLE).filter({ hasText: PILL_LABEL });
  const sidebarItem = () => button(PILL_TITLE).first();
  const shot = (name) => app.page.screenshot({ path: join(out, name + ".png") });
  const open = (agent) => app.page.getByTestId(agent.row).click();
  // Paseo 0.19 and later show nothing of a plugin until it is allowed in this app.
  const allow = async () => {
    const answer = app.page.getByTestId("plugin-execution-approval-allow");
    await answer.or(sidebarItem()).first().waitFor();
    if (!(await answer.isVisible())) return;
    await answer.click();
    await answer.waitFor({ state: "hidden" });
    report.approvals += 1;
    await sidebarItem().waitFor();
  };
  const restart = async () => {
    await resources.stop();
    assert(app.quit, "the app and its daemon end when the window closes");
    await resources.start();
    await allow();
  };
  const popover = async (agent) => {
    const view = app.page.getByTestId("resume-conversation-" + agent.id);
    if (!(await view.isVisible())) await pill().click();
    await view.waitFor();
    return view;
  };
  const resumeNow = async (agent, toast) => {
    const view = await popover(agent);
    await button("Resume now", view).click();
    await button("Send", view).click();
    await app.page
      .getByText(toast, { exact: typeof toast === "string" })
      .waitFor({ timeout: 30_000 });
  };
  let agent, job;

  await check("identity", async () => {
    const daemon = await app.instance(),
      executable = await app.executableOf(daemon.pid);
    assert.equal(daemon.desktopManaged, true);
    assert(executable.startsWith(appDir + sep), `the daemon runs from ${executable}`);
    const version = (await host.paseo("daemon", "status", "--json")).match(
      /"daemonVersion":\s*"([^"]+)"/,
    )?.[1];
    assert.equal(version, host.version, "the app's daemon and --cli have the same version");
    report.paseo = { ...report.paseo, app: version, daemon: version };
    report.build = {
      name: `Paseo ${version} ${process.platform}-${process.arch} app.asar`,
      sha256: await sha256(join(appDir, "resources", "app.asar")),
    };
    await fixture.install();
    return { plugin: report.plugin, paseo: version };
  });
  await check("allow", async () => {
    await fixture.patch(restart);
    await shot("allowed");
    return { approvals: report.approvals };
  });
  await check("live", async () => {
    agent = await fixture.conversation("Native desktop release");
    await open(agent);
    await app.page.getByTestId("resume-conversation-" + agent.id).waitFor({ state: "hidden" });
    assert.equal(await pill().count(), 0);
    job = await fixture.limit(agent);
    const since = Date.now();
    // The app also reads the list every two minutes, which must not be what shows the pill.
    await pill().waitFor({ timeout: 30_000 });
    return { shownAfterMs: Date.now() - since, dueAt: job.dueAt };
  });
  await check("edit", async () => {
    await button("Delay 10 minutes", await popover(agent)).click();
    const dueAt = iso(Date.parse(job.dueAt) + 600_000);
    job = await waitFor(
      async () => {
        const now = await fixture.jobOf(agent);
        return now?.dueAt === dueAt ? now : null;
      },
      "the reservation to move",
      30_000,
    );
    await shot("popover");
    return { dueAt };
  });
  const manual = fixture.newContinues("claude");
  await check("blocked", async () => {
    await fixture.setUsage({ usage: "limited", until: iso(Date.now() + 40 * 60_000) });
    await resumeNow(agent, /^Usage is still used up until /);
    assert.deepEqual(await fixture.jobOf(agent), job);
    manual.none();
    return { continues: manual.count() };
  });
  await check("sent", async () => {
    await fixture.setUsage({});
    await resumeNow(agent, "Continue sent");
    await manual.one();
    await fixture.settled(agent);
    await pill().waitFor({ state: "hidden" });
    assert.equal(await fixture.continuesIn(agent), 1);
    assert.deepEqual(
      (await fixture.history(agent)).map(({ outcome, trigger }) => [outcome, trigger]),
      [["continued", "manual"]],
    );
    return { continues: manual.count() };
  });
  await check("history", async () => {
    await sidebarItem().click();
    await button(/^Recent activity in the last 24 hours/).click();
    await app.page.getByText("Continued · Resume now", { exact: true }).waitFor();
    await shot("history");
  });
  const automatic = fixture.newContinues("claude");
  await check("reopen", async () => {
    job = await fixture.limit(agent);
    const before = await app.instance();
    await restart();
    assert.notEqual((await app.instance()).pid, before.pid);
    const { id, dueAt } = await fixture.jobOf(agent);
    assert.deepEqual({ id, dueAt }, { id: job.id, dueAt: job.dueAt });
    await open(agent);
    await pill().waitFor();
    automatic.none();
    await shot("reopened");
    return { id, dueAt };
  });
  await check("due", async () => {
    await fixture.makeDue(job);
    await automatic.one();
    await fixture.settled(agent);
    await pill().waitFor({ state: "hidden", timeout: 150_000 });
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
    await resources.stop();
    assert(app.quit, "the app quits when its window closes");
    const cache = isWin ? sandbox.env.LOCALAPPDATA : join(sandbox.env.HOME, ".cache");
    const cached = await readdir(cache, { recursive: true }).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    assert.deepEqual(
      cached.filter(
        (name) => /updater/i.test(name) && /\.(?:exe|AppImage|deb|rpm|zip)$/i.test(name),
      ),
      [],
      "the app downloaded an update",
    );
    assert.deepEqual(report.pageErrors, []);
    await fixture.assertClean();
    return {
      refusedAppConnections: (await readFile(appProxyLog, "utf8")).split("\n").filter(Boolean)
        .length,
    };
  });
}

const report = await releaseRun({
  platform,
  args,
  prepare,
  use,
  scenario,
  screenshot: async (path) => {
    await app?.page?.screenshot({ path, timeout: 10_000 });
  },
});
// A scenario cut short by its deadline can still have waits open.
process.exit(report.result === "passed" ? 0 : 1);
