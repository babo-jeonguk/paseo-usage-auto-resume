import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { androidDevice } from "./android-device.mjs";
import { poll } from "./poll.mjs";

const EMULATOR = 'echo $$ > "$SDK/child"\nexec sleep 60';
const CREATE = 'echo "$4" > "$SDK/avd"';
// Answers as adb does for one booted emulator, and keeps every command it was asked for.
const adbScript = ({
  name = 'cat "$SDK/avd"',
  pidof = "echo 4321; echo exit=0",
} = {}) => `[ "$3" = "-s" ] && shift 4
echo "$*" >> "$SDK/asked"
case "$*" in
  "emu avd name") ${name}; echo OK ;;
  "shell getprop sys.boot_completed") echo 1 ;;
  "shell getprop ro.build.version.release") echo 14 ;;
  "shell getprop ro.build.version.sdk") echo 34 ;;
  "shell pidof"*) ${pidof} ;;
  "emu kill") kill "$(cat "$SDK/child")" ;;
esac`;

async function machine(t, adb) {
  const root = await mkdtemp(join(tmpdir(), "uar-android-")),
    sdk = join(root, "sdk");
  t.after(() => rm(root, { recursive: true, force: true }));
  const tools = {
    "platform-tools/adb": adbScript(adb),
    "emulator/emulator": EMULATOR,
    "cmdline-tools/latest/bin/avdmanager": CREATE,
  };
  for (const [path, body] of Object.entries(tools)) {
    await mkdir(join(sdk, path, ".."), { recursive: true });
    await writeFile(join(sdk, path), `#!/bin/sh\nSDK="$ANDROID_HOME"\n${body}\n`);
    await chmod(join(sdk, path), 0o755);
  }
  let now = 0;
  const device = (folder) =>
    androidDevice({
      sandbox: { root: join(root, folder), env: { PATH: "/usr/bin:/bin" } },
      sdk,
      systemImage: "image",
      port: 5584,
      host: {},
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
      },
    });
  const read = (file) => readFile(join(sdk, file), "utf8").catch(() => "");
  const child = () =>
    poll(
      async () => {
        const record = await readFile(join(sdk, "child"), "utf8");
        if (!record.endsWith("\n")) return false;
        const pid = Number(record);
        assert(Number.isSafeInteger(pid) && pid > 0, "fake emulator wrote an invalid child PID");
        return pid;
      },
      "the fake emulator to write its child PID",
      5_000,
      { retry: (error) => error.code === "ENOENT" },
    );
  return {
    root,
    device,
    asked: async () => (await read("asked")).split("\n").filter(Boolean),
    child,
    avd: async () => (await read("avd")).trim(),
  };
}
const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const options = { skip: process.platform === "win32" && "the runner needs Linux" };

test(
  "another emulator on the port gets no command, and only the child of this run is ended",
  options,
  async (t) => {
    const { root, device, asked, child } = await machine(t, {
      name: "echo usage-auto-resume-release",
    });
    const phone = await device("run");
    await assert.rejects(phone.boot(), /is another emulator/);
    await assert.rejects(phone.screenshot(join(root, "failure.png")), /not confirmed/);
    await assert.rejects(phone.shell("am", "force-stop", "x"), /not confirmed/);
    let pid;
    try {
      pid = await child();
      assert(running(pid));
    } finally {
      await phone.stop();
    }
    assert.equal(running(pid), false);
    assert.deepEqual(
      (await asked()).filter(
        (command) =>
          command !== "emu avd name" &&
          command !== "kill-server" &&
          !command.endsWith("kill-server"),
      ),
      [],
    );
  },
);

test("each run has a virtual device of its own name", options, async (t) => {
  const { device, avd } = await machine(t);
  const names = [];
  for (const folder of ["one", "two"]) {
    const phone = await device(folder);
    await phone.boot();
    names.push(await avd());
    await phone.stop();
  }
  assert.notEqual(names[0], names[1]);
});

test(
  "an emulator that ended is asked nothing more, since its port may belong to another",
  options,
  async (t) => {
    const { device, asked } = await machine(t);
    const phone = await device("run");
    assert.deepEqual(await phone.boot(), { android: "14", sdk: 34 });
    await phone.stop();
    const before = (await asked()).length;
    await assert.rejects(phone.shell("getprop"), /not confirmed/);
    assert.equal((await asked()).length, before);
  },
);

test("only an answer from the device says that the app does not run", options, async (t) => {
  for (const [pidof, expected] of [
    ["echo 4321; echo exit=0", "4321"],
    ["echo exit=1", ""],
    ['if [ -e "$SDK/again" ]; then echo exit=1; else touch "$SDK/again"; exit 1; fi', ""],
  ]) {
    const phone = await (await machine(t, { pidof })).device("run");
    await phone.boot();
    try {
      assert.equal(await phone.pid(), expected, pidof);
    } finally {
      await phone.stop();
    }
  }
  const phone = await (
    await machine(t, { pidof: 'echo "error: device offline" >&2; exit 1' })
  ).device("run");
  await phone.boot();
  try {
    await assert.rejects(phone.pid(), /Timed out/);
  } finally {
    await phone.stop();
  }
});
