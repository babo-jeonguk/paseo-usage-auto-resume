import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PACKAGE, adbRefused } from './android-ui.mjs';
import { poll } from './poll.mjs';

const execute = promisify(execFile);
const AVD = 'usage-auto-resume-release';
const ended = (child) => child.exitCode !== null || child.signalCode !== null;

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

// An emulator of this run alone: its own AVD, SDK user folder and adb server, so no device already attached is reached.
export async function androidDevice({ sandbox, sdk, systemImage, port, host = process.env }) {
  assert(Number.isInteger(port) && port % 2 === 0 && port >= 5554 && port <= 5682, 'Use an even --port from 5554 to 5682');
  const tool = (...path) => join(sdk, ...path);
  const paths = { adb: tool('platform-tools', 'adb'), emulator: tool('emulator', 'emulator'), avdmanager: tool('cmdline-tools', 'latest', 'bin', 'avdmanager') };
  for (const path of Object.values(paths)) await access(path);
  const user = join(sandbox.root, 'android'), avds = join(user, 'avd'), adbPort = String(await freePort());
  await mkdir(avds, { recursive: true });
  const env = { ...sandbox.env, ...(host.JAVA_HOME ? { JAVA_HOME: host.JAVA_HOME } : {}), ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk,
    ANDROID_USER_HOME: user, ANDROID_EMULATOR_HOME: user, ANDROID_AVD_HOME: avds, ANDROID_ADB_SERVER_PORT: adbPort };
  const serial = `emulator-${port}`;
  const adb = async (args, { timeout = 60_000, encoding = 'utf8' } = {}) =>
    (await execute(paths.adb, ['-P', adbPort, '-s', serial, ...args], { env, timeout, encoding, maxBuffer: 48 * 1024 * 1024 })).stdout;
  const shell = (...args) => adb(['shell', ...args]);
  let emulator;
  return {
    adb, shell,
    pid: async () => (await shell('pidof', PACKAGE).catch(() => '')).trim(),
    screenshot: async (path) => writeFile(path, await adb(['exec-out', 'screencap', '-p'], { encoding: 'buffer' })),
    async boot() {
      const creating = execute(paths.avdmanager, ['create', 'avd', '-n', AVD, '-k', systemImage, '-d', 'pixel_6'], { env, timeout: 300_000 });
      creating.child.stdin.end('no\n');
      await creating;
      const log = openSync(join(sandbox.root, 'emulator.log'), 'w');
      try {
        emulator = spawn(paths.emulator, ['-avd', AVD, '-port', String(port), '-wipe-data', '-no-window', '-no-audio', '-no-snapshot', '-no-boot-anim',
          '-gpu', 'swiftshader_indirect', '-cores', '2', '-memory', '2048', '-no-metrics'], { env, stdio: ['ignore', log, log], detached: true });
      } finally { closeSync(log); }
      await once(emulator, 'spawn');
      await poll(async () => {
        assert(!ended(emulator), 'the emulator ended while it started; see emulator.log');
        // Another emulator on this port would answer to the same serial.
        assert.equal((await adb(['emu', 'avd', 'name'])).split(/\r?\n/)[0].trim(), AVD, `${serial} is another emulator; choose another --port`);
        return (await shell('getprop', 'sys.boot_completed')).trim() === '1';
      }, 'the emulator to boot', 600_000, { retry: adbRefused, every: 1_000 });
      // The test image boots with drawing off, which leaves every screenshot blank.
      await shell('setprop', 'debug.hwui.drawing_enabled', '1');
      return { android: (await shell('getprop', 'ro.build.version.release')).trim(), sdk: Number(await shell('getprop', 'ro.build.version.sdk')) };
    },
    async stop() {
      if (emulator && !ended(emulator)) {
        await adb(['emu', 'kill']).catch(() => {});
        await poll(() => ended(emulator), 'the emulator to end', 30_000).catch(() => { try { process.kill(-emulator.pid, 'SIGKILL'); } catch { /* it ended by itself */ } });
      }
      await execute(paths.adb, ['-P', adbPort, 'kill-server'], { env, timeout: 30_000 }).catch(() => {});
      if (emulator) await poll(() => ended(emulator), 'the killed emulator to end', 15_000);
    },
  };
}
