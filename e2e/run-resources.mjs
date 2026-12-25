import { execFileSync } from 'node:child_process';

const isWin = process.platform === 'win32';
// A signal leaves exitCode null and sets signalCode.
const ended = (child) => child.exitCode !== null || child.signalCode !== null;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const endedWithin = async (child, ms) => {
  for (const until = Date.now() + ms; !ended(child) && Date.now() < until;) await sleep(100);
  return ended(child);
};
// On POSIX a child leads its own process group (it is started detached), so the signal must go to the group to reach
// what the child started there. The first signal may only go to a child that still runs: the system may give the number
// of an ended one to another process.
const killTree = (child, signal) => {
  if (isWin) { try { execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} return; }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
};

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
        // The wait must not end early when the daemon itself has exited: other processes of its group may still need
        // the time before SIGKILL.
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
      // The foreground `paseo daemon run` supervises a worker process, so the worker must be killed too, and on POSIX
      // the whole process group.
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
