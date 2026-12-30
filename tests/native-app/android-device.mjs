import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { PACKAGE, adbRefused } from "./android-ui.mjs";
import { poll, realClock } from "./poll.mjs";

const execute = promisify(execFile);
const ended = (child) => child.exitCode !== null || child.signalCode !== null;

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

// An emulator of this run alone: its own AVD, SDK user folder and adb server, so no device already attached is reached.
export async function androidDevice({
  sandbox,
  sdk,
  systemImage,
  port,
  host = process.env,
  clock = realClock,
}) {
  assert(
    Number.isInteger(port) && port % 2 === 0 && port >= 5554 && port <= 5682,
    "Use an even --port from 5554 to 5682",
  );
  const tool = (...path) => join(sdk, ...path);
  const paths = {
    adb: tool("platform-tools", "adb"),
    emulator: tool("emulator", "emulator"),
    avdmanager: tool("cmdline-tools", "latest", "bin", "avdmanager"),
  };
  for (const path of Object.values(paths)) await access(path);
  const user = join(sandbox.root, "android"),
    avds = join(user, "avd"),
    adbPort = String(await freePort());
  await mkdir(avds, { recursive: true });
  const env = {
    ...sandbox.env,
    ...(host.JAVA_HOME ? { JAVA_HOME: host.JAVA_HOME } : {}),
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    ANDROID_USER_HOME: user,
    ANDROID_EMULATOR_HOME: user,
    ANDROID_AVD_HOME: avds,
    ANDROID_ADB_SERVER_PORT: adbPort,
  };
  const serial = `emulator-${port}`,
    avd = `usage-auto-resume-${randomUUID()}`;
  let emulator,
    confirmed = false;
  const ours = () => confirmed && !ended(emulator);
  const ask = async (args, { timeout = 60_000, encoding = "utf8" } = {}) =>
    (
      await execute(paths.adb, ["-P", adbPort, "-s", serial, ...args], {
        env,
        timeout,
        encoding,
        maxBuffer: 48 * 1024 * 1024,
      })
    ).stdout;
  // Whatever emulator holds the port answers to the serial, so only the name of this run's own device permits a command.
  const adb = async (args, options) => {
    assert(ours(), `${serial} is not confirmed to be the emulator of this run`);
    return ask(args, options);
  };
  const shell = (...args) => adb(["shell", ...args]);
  return {
    adb,
    shell,
    // `pidof` and a lost connection both end adb with 1, so the device itself says which it was.
    pid: async () =>
      (
        await poll(
          async () => {
            const [, pid, code] =
              (await shell(`pidof ${PACKAGE}; echo exit=$?`)).match(/^([\d\s]*)exit=(\d+)\s*$/) ??
              [];
            assert(code === "0" || code === "1", "pidof did not answer");
            return { pid: pid.trim() };
          },
          "the device to answer",
          30_000,
          { clock, retry: adbRefused, every: 1_000 },
        )
      ).pid,
    screenshot: async (path) =>
      writeFile(path, await adb(["exec-out", "screencap", "-p"], { encoding: "buffer" })),
    async boot() {
      const creating = execute(
        paths.avdmanager,
        ["create", "avd", "-n", avd, "-k", systemImage, "-d", "pixel_6"],
        { env, timeout: 300_000 },
      );
      // It can refuse without reading the answer, and its own error is the one to report.
      creating.child.stdin.on("error", () => {}).end("no\n");
      await creating;
      const log = openSync(join(sandbox.root, "emulator.log"), "w");
      try {
        emulator = spawn(
          paths.emulator,
          [
            "-avd",
            avd,
            "-port",
            String(port),
            "-wipe-data",
            "-no-window",
            "-no-audio",
            "-no-snapshot",
            "-no-boot-anim",
            "-gpu",
            "swiftshader_indirect",
            "-cores",
            "2",
            "-memory",
            "2048",
            "-no-metrics",
          ],
          { env, stdio: ["ignore", log, log], detached: true },
        );
      } finally {
        closeSync(log);
      }
      await once(emulator, "spawn");
      await poll(
        async () => {
          assert(!ended(emulator), "the emulator ended while it started; see emulator.log");
          assert.equal(
            (await ask(["emu", "avd", "name"])).split(/\r?\n/)[0].trim(),
            avd,
            `${serial} is another emulator; choose another --port`,
          );
          confirmed = true;
          return (await shell("getprop", "sys.boot_completed")).trim() === "1";
        },
        "the emulator to boot",
        600_000,
        { clock, retry: adbRefused, every: 1_000 },
      );
      // The test image boots with drawing off, which leaves every screenshot blank.
      await shell("setprop", "debug.hwui.drawing_enabled", "1");
      return {
        android: (await shell("getprop", "ro.build.version.release")).trim(),
        sdk: Number(await shell("getprop", "ro.build.version.sdk")),
      };
    },
    async stop() {
      if (emulator && !ended(emulator)) {
        const asked =
          ours() &&
          (await adb(["emu", "kill"]).then(
            () => true,
            () => false,
          ));
        if (asked) await poll(() => ended(emulator), "the emulator to end", 30_000).catch(() => {});
        if (!ended(emulator)) {
          try {
            process.kill(-emulator.pid, "SIGKILL");
          } catch {
            /* it ended by itself */
          }
        }
      }
      await execute(paths.adb, ["-P", adbPort, "kill-server"], { env, timeout: 30_000 }).catch(
        () => {},
      );
      if (emulator) await poll(() => ended(emulator), "the killed emulator to end", 15_000);
    },
  };
}
