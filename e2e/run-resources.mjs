import { execFileSync } from "node:child_process";

const isWin = process.platform === "win32";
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
  if (isWin) {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {}
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {}
  }
};

export class Interrupted extends Error {
  name = "Interrupted";
  constructor(signal) {
    super(`interrupted by ${signal}`);
  }
}
export class DeadlinePassed extends Error {
  name = "DeadlinePassed";
  constructor(ms) {
    super(`the run did not end within ${ms} ms`);
  }
}

export function runResources(host) {
  const helpers = [];
  let daemon = null,
    client = null,
    released = false;
  const assertOpen = () => {
    if (released) throw new Error("the run has ended");
  };

  const disconnect = async () => {
    const last = client;
    client = null;
    try {
      await last?.close();
    } catch {}
  };
  const waitForExit = async () => {
    if (!(await endedWithin(daemon, 60000))) throw new Error("Timeout: daemon exit");
  };

  const release = async () => {
    await disconnect();
    if (daemon) {
      try {
        await host.requestStop();
      } catch {}
      if (!(await endedWithin(daemon, 1500))) {
        killTree(daemon, "SIGTERM");
        // The wait must not end early when the daemon itself has exited: other processes of its group may still need
        // the time before SIGKILL.
        if (!isWin) {
          await sleep(2000);
          killTree(daemon, "SIGKILL");
        }
      }
    }
    for (const child of helpers) if (!ended(child)) killTree(child, "SIGKILL");
    for (const child of helpers) await endedWithin(child, 5000);
    // Paseo's worker leads a group of its own, and what it started, such as a plugin compiler, can outlive it.
    let left = host.endOwnedProcesses?.() ?? [];
    for (const until = Date.now() + (host.leftoverMs ?? 5000); left.length && Date.now() < until;) {
      await sleep(100);
      left = host.endOwnedProcesses();
    }
    if (left.length) throw new Error(`processes ${left.join(", ")} of this run could not be ended`);
  };

  return {
    get client() {
      if (!client) throw new Error("daemon is not connected");
      return client;
    },
    helper(script, args) {
      assertOpen();
      const child = host.launchHelper(script, args);
      helpers.push(child);
      return child;
    },
    async start() {
      if (daemon && !ended(daemon)) throw new Error("daemon is still running");
      await disconnect();
      assertOpen();
      daemon = host.launchDaemon();
      const connected = await host.connect(daemon);
      if (released) {
        await connected.close();
        assertOpen();
      }
      client = connected;
    },
    async stop() {
      await disconnect();
      try {
        await host.requestStop();
      } catch {}
      await waitForExit();
    },
    async crash() {
      // The foreground `paseo daemon run` supervises a worker process, so the worker must be killed too, and on POSIX
      // the whole process group.
      const worker = await host.workerPid().catch(() => null);
      await disconnect();
      try {
        if (worker) process.kill(worker, "SIGKILL");
      } catch {}
      if (!ended(daemon)) {
        try {
          process.kill(-daemon.pid, "SIGKILL");
        } catch {
          try {
            daemon.kill("SIGKILL");
          } catch {}
        }
      }
      await waitForExit();
    },
    // A scenario cut short by a signal or the deadline cannot be stopped, so `released` keeps it from starting more.
    async use(scenario, { deadlineMs } = {}) {
      const signals = ["SIGINT", "SIGTERM"];
      let cut,
        interrupted = false,
        failed = true;
      const early = new Promise((_, reject) => {
        cut = reject;
      });
      const onSignal = (signal) => {
        if (interrupted) process.exit(130);
        interrupted = true;
        cut(new Interrupted(signal));
      };
      for (const signal of signals) process.on(signal, onSignal);
      process.on("uncaughtException", cut);
      const timer = deadlineMs && setTimeout(() => cut(new DeadlinePassed(deadlineMs)), deadlineMs);
      try {
        const result = await Promise.race([scenario(), early]);
        failed = false;
        return result;
      } finally {
        clearTimeout(timer);
        released = true;
        try {
          await release();
        } catch (error) {
          if (!failed) throw error;
          console.error(error);
        } finally {
          for (const signal of signals) process.off(signal, onSignal);
          process.off("uncaughtException", cut);
        }
      }
    },
  };
}
