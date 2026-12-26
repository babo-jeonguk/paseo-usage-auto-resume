import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, openSync, readFileSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { endOwnedProcesses } from './processes.mjs';
import { RUN_ID } from './sandbox.mjs';
import { refuseShallowSource } from './source.mjs';
import { waitFor } from './waits.mjs';

const e2eDir = dirname(dirname(fileURLToPath(import.meta.url)));
const isWin = process.platform === 'win32';

const logRecords = (text) => text.split('\n').slice(0, -1).flatMap((line) => {
  if (!line.startsWith('{')) return [];
  try { return [JSON.parse(line)]; } catch { return []; }
});
export const listeningPorts = (text) => logRecords(text)
  .filter(({ msg, port }) => typeof msg === 'string' && msg.startsWith('Server listening on http') && Number.isInteger(port)).map(({ port }) => port);

export async function startLocalServices(resources, files) {
  const listening = async (child, name) => {
    const [message] = await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error(`${name} did not start`); })]);
    return `http://127.0.0.1:${message.port}`;
  };
  const modelUrl = await listening(resources.helper('fake-models.mjs', ['0', files.modelControl, files.modelLog]), 'fake model server');
  const proxyUrl = await listening(resources.helper('blackhole-proxy.mjs', ['0', files.proxyLog]), 'refusing proxy');
  return { modelUrl, proxyUrl };
}

export async function writeDaemonHome(home, { providers, webUi = false, recoveryMark }) {
  await writeFile(join(home, 'config.json'), JSON.stringify({ version: 1, daemon: { listen: '127.0.0.1:0', relay: { enabled: false }, mcp: { enabled: false } }, pluginsEnabled: true,
    features: { webUi: { enabled: webUi }, dictation: { enabled: false }, voiceMode: { enabled: false } },
    agents: { providers, resumeOnStartup: false, resumePrompt: recoveryMark } }, null, 2));
}

// The host `runResources` drives. The daemon binds port 0 and its log says which port that was, so runs at the same time
// can neither take nor reach each other's.
export async function paseoHost({ cliDir, sandbox: { home, env, files }, webUi = false, clientId }) {
  const versionOf = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
  const tools = createRequire(join(cliDir, 'package.json'));
  const { DaemonClient } = await import(pathToFileURL(tools.resolve('@getpaseo/client/internal/daemon-client')));
  const { readLocalCredentialForTarget } = await import(pathToFileURL(tools.resolve('@getpaseo/server/daemon-control')));
  const { WebSocket } = tools('ws');
  let current = cliDir, version = versionOf(cliDir), target = null, logFrom = 0;
  const bin = () => join(current, 'bin', 'paseo');
  // `execFile` must not be replaced by its synchronous form: the Paseo client keeps its session by sending a heartbeat
  // from this event loop, and the daemon closes a socket that sends nothing for 45 s. A CLI call under load can take
  // longer than that.
  const run = promisify(execFile);
  const paseo = async (...a) => {
    if (a[0] === 'plugin' && a[1] === 'install') refuseShallowSource(a[2]);
    return (await run(process.execPath, [bin(), ...a, '--home', home], { encoding: 'utf8', timeout: 240000, windowsHide: true,
      env: { ...env, PASEO_HOME: home, ...(target ? { PASEO_LISTEN: target } : {}) } })).stdout;
  };
  return {
    run, paseo,
    get version() { return version; },
    get target() { return target; },
    switchTo(dir) { current = dir; version = versionOf(dir); },
    launchHelper: (script, a) => spawn(process.execPath, [join(e2eDir, script), ...a], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, detached: !isWin }),
    launchDaemon() {
      target = null;
      const fd = openSync(files.daemonLog, 'a');
      logFrom = statSync(files.daemonLog).size;
      try {
        return spawn(process.execPath, ['--no-maglev', bin(), 'daemon', 'run', '--home', home], {
          env: { ...env, PASEO_HOME: home, PASEO_LISTEN: '127.0.0.1:0', PASEO_RELAY_ENABLED: 'false', PASEO_WEB_UI_ENABLED: webUi ? 'true' : 'false' },
          stdio: ['ignore', fd, fd], detached: !isWin, windowsHide: true });
      } finally { closeSync(fd); }
    },
    connect: (daemon) => waitFor(async () => {
      if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error('daemon exited; see ' + files.daemonLog);
      const port = listeningPorts(readFileSync(files.daemonLog).subarray(logFrom).toString('utf8')).at(-1);
      if (!port) return null;
      target = `127.0.0.1:${port}`;
      // Until Paseo is ready it answers at once with 503. A shorter limit drops good connections on a busy host.
      const c = new DaemonClient({ url: `ws://${target}/ws`, clientId, clientType: 'cli', appVersion: version,
        localCredential: () => readLocalCredentialForTarget(home, target) ?? undefined,
        webSocketFactory: (url, options) => new WebSocket(url, options?.protocols, { headers: options?.headers }),
        reconnect: { enabled: false }, connectTimeoutMs: 30000 });
      try { await c.connect(); return c; } catch { await c.close().catch(() => {}); return null; }
    }, 'daemon connection', 240000),
    endOwnedProcesses: () => endOwnedProcesses({ [RUN_ID]: env[RUN_ID] }),
    requestStop: () => paseo('daemon', 'stop'),
    workerPid: async () => JSON.parse(await paseo('status', '--json')).pid ?? null,
  };
}
