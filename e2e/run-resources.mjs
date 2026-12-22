// The processes one end-to-end run starts: helpers, a daemon and the client connected to it. A scenario
// says when the daemon stops, crashes or starts again; whatever happens in it, `use` ends them all.
import { execFileSync } from 'node:child_process';

const isWin = process.platform === 'win32';
// A signal leaves exitCode null and sets signalCode.
const ended = (child) => child.exitCode !== null || child.signalCode !== null;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const endedWithin = async (child, ms) => {
  for (const until = Date.now() + ms; !ended(child) && Date.now() < until;) await sleep(100);
  return ended(child);
};
// POSIX children lead a group of their own (they are started detached), so what they started goes with them.
// Only for a child that was still running: the system may give the number of one that ended to another process.
const killTree = (child, signal) => {
  if (isWin) { try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} return; }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
};

/**
 * `host` starts and reaches the real things; see run-resources.d.mts. One transition runs at a time.
 */
export function runResources(host) {
  const helpers = [];
  let daemon = null, client = null;

  const disconnect = async () => {
    const last = client;
    client = null;
    try { await last?.close(); } catch {}
  };
  const waitForExit = async () => { if (!await endedWithin(daemon, 60000)) throw new Error('Timeout: daemon exit'); };

  const release = async () => {
    await disconnect();
    if (daemon) {
      try { await host.requestStop(); } catch {}
      if (!await endedWithin(daemon, 1500)) {
        killTree(daemon, 'SIGTERM');
        // The rest of the group gets the whole wait, also when the daemon itself ends sooner.
        if (!isWin) { await sleep(2000); killTree(daemon, 'SIGKILL'); }
      }
    }
    for (const child of helpers) if (!ended(child)) killTree(child, 'SIGKILL');
  };

  return {
    get client() {
      if (!client) throw new Error('daemon is not connected');
      return client;
    },
    helper(script, args) { helpers.push(host.launchHelper(script, args)); },
    async start() {
      if (daemon && !ended(daemon)) throw new Error('daemon is still running');
      await disconnect();
      daemon = host.launchDaemon();
      client = await host.connect(daemon);
    },
    async stop() {
      await disconnect();
      try { await host.requestStop(); } catch {}
      await waitForExit();
    },
    async crash() {
      // The foreground `paseo daemon run` supervises a worker; kill both and the process group.
      const worker = await host.workerPid().catch(() => null);
      await disconnect();
      try { if (worker) process.kill(worker, 'SIGKILL'); } catch {}
      if (!ended(daemon)) { try { process.kill(-daemon.pid, 'SIGKILL'); } catch { try { daemon.kill('SIGKILL'); } catch {} } }
      await waitForExit();
    },
    async use(scenario) {
      try { return await scenario(); } finally { await release(); }
    },
  };
}
