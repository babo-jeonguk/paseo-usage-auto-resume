import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runResources } from "../e2e/run-resources.mjs";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(pids: number[]) {
  for (const until = Date.now() + 10_000; pids.some(alive) && Date.now() < until;)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(pids.filter(alive), []);
}

async function fixture(
  t: TestContext,
  options: { connect?: (launch: number) => void; stubborn?: boolean; worker?: boolean } = {},
) {
  const log: string[] = [];
  const children: ChildProcess[] = [];
  const launch = (script: string) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    children.push(child);
    return child;
  };
  t.after(async () => {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await gone(children.map((child) => child.pid!));
  });
  let launches = 0,
    daemon: ChildProcess,
    worker: ChildProcess | undefined;
  const resources = runResources({
    launchHelper: (name: string) => {
      log.push(`helper ${name}`);
      return launch("setInterval(() => {}, 1000)");
    },
    launchDaemon: () => {
      launches += 1;
      if (options.worker) worker = launch("setInterval(() => {}, 1000)");
      log.push(`launch ${launches}`);
      return (daemon = launch(
        `process.on("message", () => { ${options.stubborn ? "" : "process.exit(0);"} }); process.on("SIGTERM", () => {}); process.send("up"); setInterval(() => {}, 1000)`,
      ));
    },
    connect: async (child: ChildProcess) => {
      const number = launches;
      await new Promise((resolve, reject) =>
        child
          .once("message", resolve)
          .once("exit", () => reject(new Error("ended before it was up"))),
      );
      options.connect?.(number);
      log.push(`connect ${number}`);
      return {
        number,
        close: async () => {
          log.push(`close ${number}`);
        },
      };
    },
    requestStop: async () => {
      log.push("request stop");
      daemon.send("stop", () => {});
    },
    workerPid: async () => {
      log.push("worker");
      if (!worker) throw new Error("no status");
      return worker.pid!;
    },
  });
  return {
    resources,
    log,
    pids: () => children.map((child) => child.pid!),
    daemon: () => daemon,
    worker: () => worker!,
  };
}

test("a daemon is stopped before it is started again, with the interval left to the scenario", async (t) => {
  const f = await fixture(t);
  await f.resources.use(async () => {
    f.resources.helper("model", []);
    await f.resources.start();
    assert.equal(f.resources.client.number, 1);
    const first = f.daemon();
    await f.resources.stop();
    assert.equal(first.exitCode, 0, "it ended on its own, not by force");
    assert.throws(() => f.resources.client, /daemon is not connected/);
    assert.ok(alive(f.pids()[0]!), "helpers outlive a restart");
    f.log.push("scenario");
    await f.resources.start();
    assert.equal(f.resources.client.number, 2);
  });
  assert.deepEqual(f.log, [
    "helper model",
    "launch 1",
    "connect 1",
    "close 1",
    "request stop",
    "scenario",
    "launch 2",
    "connect 2",
    "close 2",
    "request stop",
  ]);
  await gone(f.pids());
});

test("a crash ends the daemon without asking it to stop", async (t) => {
  const f = await fixture(t);
  await f.resources.use(async () => {
    await f.resources.start();
    await f.resources.crash();
    assert.notEqual(f.daemon().exitCode, 0);
    assert.deepEqual(f.log, ["launch 1", "connect 1", "worker", "close 1"]);
    await f.resources.start();
  });
  await gone(f.pids());
});

test("a crash takes the daemon's worker down with it", async (t) => {
  const f = await fixture(t, { worker: true });
  await f.resources.use(async () => {
    await f.resources.start();
    await f.resources.crash();
    await gone([f.worker().pid!, f.daemon().pid!]);
  });
});

test("a daemon that ended on its own gives way to the next, without its client", async (t) => {
  const f = await fixture(t, {
    connect: (launch) => {
      if (launch === 2) throw new Error("no connection");
    },
  });
  await f.resources.use(async () => {
    await f.resources.start();
    const ended = new Promise((resolve) => f.daemon().once("exit", resolve));
    f.daemon().send("stop");
    await ended;
    await assert.rejects(f.resources.start(), /no connection/);
    assert.throws(() => f.resources.client, /daemon is not connected/);
  });
  assert.ok(f.log.includes("close 1"));
});

test("whatever fails, everything started is ended and the failure is the one reported", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "e2e-resources-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const report = await fixture(t);
  await assert.rejects(
    report.resources.use(async () => {
      report.resources.helper("model", []);
      report.resources.helper("proxy", []);
      await report.resources.start();
      await writeFile(dir, "results");
    }),
    { code: /EISDIR|EPERM|EACCES/ },
  );
  await gone(report.pids());

  const start = await fixture(t, {
    connect: (launch) => {
      if (launch === 2) throw new Error("no connection");
    },
  });
  await assert.rejects(
    start.resources.use(async () => {
      await start.resources.start();
      await start.resources.stop();
      await assert.rejects(start.resources.start(), /no connection/);
      void start.resources.client;
    }),
    /daemon is not connected/,
  );
  assert.equal(start.log.filter((line) => line.startsWith("close")).length, 1);
  await gone(start.pids());
});

test("a daemon that will not stop is ended by force, and a scenario's result comes back", async (t) => {
  const f = await fixture(t, { stubborn: true });
  assert.equal(
    await f.resources.use(async () => {
      await f.resources.start();
      return "result";
    }),
    "result",
  );
  await gone(f.pids());
});

test(
  "a daemon a signal already ended counts as stopped",
  { skip: process.platform === "win32" },
  async (t) => {
    const f = await fixture(t);
    await f.resources.use(async () => {
      await f.resources.start();
      const ended = new Promise((resolve) => f.daemon().once("exit", resolve));
      f.daemon().kill("SIGKILL");
      await ended;
      const started = Date.now();
      await f.resources.stop();
      assert.ok(Date.now() - started < 5_000);
    });
  },
);
