import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { listeningPorts } from "../../e2e/support/daemon.mjs";
import { endOwnedProcesses } from "../../e2e/support/processes.mjs";
import { providerConfig, SELF_UPDATE_OFF } from "../../e2e/support/providers.mjs";
import { patchEntry } from "../../e2e/patch-plugin.mjs";
import { claimRoot, sandboxEnv } from "../../e2e/support/sandbox.mjs";
import { PROVIDERS } from "../providers/catalog.mjs";
import { DeadlinePassed, runResources } from "../../e2e/run-resources.mjs";

const folder = async (t) => {
  const path = await mkdtemp(join(tmpdir(), "uar-harness-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const gone = async (pid) => {
  for (const until = Date.now() + 10_000; alive(pid) && Date.now() < until;)
    await new Promise((done) => setTimeout(done, 20));
  assert.equal(alive(pid), false, `process ${pid} still runs`);
};
const accepts = (port) =>
  new Promise((done) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });

test("a run directory is emptied only when an earlier run made it", async (t) => {
  const parent = await folder(t);
  const root = join(parent, "run");
  await claimRoot(root);
  await writeFile(join(root, "left-over"), "x");
  await claimRoot(root);
  await assert.rejects(readFile(join(root, "left-over")), { code: "ENOENT" });

  const foreign = join(parent, "documents");
  await mkdir(foreign);
  await claimRoot(foreign);
  const used = join(parent, "used");
  await mkdir(used);
  await writeFile(join(used, "keep.txt"), "mine");
  await assert.rejects(claimRoot(used), /not made by an earlier run/);
  assert.equal(await readFile(join(used, "keep.txt"), "utf8"), "mine");
});

test("a sandbox takes its folders from the run and nothing else from the caller", () => {
  const host = {
    SystemRoot: "C:\\Windows",
    PATHEXT: ".EXE",
    HOME: "/real/home",
    USERPROFILE: "C:\\real",
    TEMP: "C:\\real\\temp",
    ANTHROPIC_API_KEY: "canary",
    CODEX_HOME: "/real/codex",
    GITHUB_TOKEN: "canary",
    HTTPS_PROXY: "canary",
    https_proxy: "canary",
    Http_Proxy: "canary",
    NO_PROXY: "canary",
    no_proxy: "canary",
  };
  for (const platform of ["linux", "win32"]) {
    const text = JSON.stringify(sandboxEnv({ root: join("run", "root"), platform, host }));
    assert.doesNotMatch(text, /canary|real/, platform);
  }
});

test("the port a daemon bound is read from its complete listening lines, newest last", () => {
  const line = (port, msg = `Server listening on http://127.0.0.1:${port}`) =>
    JSON.stringify({ level: 30, port, msg });
  assert.deepEqual(listeningPorts(""), []);
  assert.deepEqual(
    listeningPorts(
      `starting\n${line(4001)}\r\n${line(9, "connected")}\n{"port":\n${line(4002)}\n${line(4003)}`,
    ),
    [4001, 4002],
  );
});

const linuxOnly = {
  skip:
    process.platform !== "linux" && "only Linux lets a process read what another was started with",
};
const idle = (env) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    detached: true,
    env: { ...process.env, ...env },
  });
  return once(child, "spawn").then(() => child);
};

test(
  "what a daemon worker started ends with the run, though the worker is gone",
  linuxOnly,
  async (t) => {
    const dir = await folder(t),
      pidFile = join(dir, "pid"),
      env = { UAR_E2E_RUN: dir };
    // As Paseo does: a supervisor whose worker leads a group of its own, and a child the worker leaves behind.
    const left = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const worker = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(left)}], { stdio: 'ignore' }).once('spawn', () => process.exit())`;
    const daemon = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore', detached: true }).once('exit', () => process.exit())`;
    const resources = runResources({
      launchDaemon: () =>
        spawn(process.execPath, ["-e", daemon], {
          stdio: "ignore",
          detached: true,
          env: { ...process.env, ...env },
        }),
      connect: async () => ({ close: async () => {} }),
      requestStop: async () => {},
      endOwnedProcesses: () => endOwnedProcesses(env),
    });
    await resources.use(async () => {
      await resources.start();
      for (
        const until = Date.now() + 20_000;
        Date.now() < until && !(await readFile(pidFile, "utf8").catch(() => ""));
      )
        await new Promise((done) => setTimeout(done, 20));
    });
    assert.equal(alive(Number(await readFile(pidFile, "utf8"))), false);
  },
);

test("only a process started for this run is ended", linuxOnly, async (t) => {
  const own = await idle({ UAR_E2E_RUN: "run-1" }),
    others = [
      await idle({ UAR_E2E_RUN: "run-10" }),
      await idle({ NOTE: "UAR_E2E_RUN=run-1" }),
      await idle({}),
    ];
  t.after(() => {
    for (const child of [own, ...others]) child.kill("SIGKILL");
  });
  assert.deepEqual(endOwnedProcesses({ UAR_E2E_RUN: "run-1" }), [own.pid]);
  await gone(own.pid);
  assert.deepEqual(endOwnedProcesses({}), []);
  assert.deepEqual(
    others.map(({ pid }) => alive(pid)),
    [true, true, true],
  );
});

test(
  "a process of the run that the system refuses to end fails the run, but does not hide why the scenario failed",
  linuxOnly,
  async (t) => {
    const mark = { UAR_E2E_RUN: await folder(t) },
      own = await idle(mark);
    t.after(() => own.kill("SIGKILL"));
    const refusing = (code) => () =>
      runResources({
        leftoverMs: 50,
        endOwnedProcesses: () =>
          endOwnedProcesses(mark, () => {
            throw Object.assign(new Error(code), { code });
          }),
      });
    const refused = refusing("EPERM"),
      alreadyGone = refusing("ESRCH");
    await assert.rejects(
      refused().use(async () => {}),
      new RegExp(`processes ${own.pid} `),
    );
    await assert.rejects(
      refused().use(async () => {
        throw new Error("the scenario");
      }),
      /the scenario/,
    );
    await alreadyGone().use(async () => {});
  },
);

test("the daemon gives each CLI what keeps a pinned install from replacing itself", async (t) => {
  const providers = await providerConfig({
    root: await folder(t),
    suites: Object.keys(PROVIDERS),
    binaries: {},
    modelUrl: "http://127.0.0.1:1",
    proxyUrl: "http://127.0.0.1:2",
  });
  const given = (name, policy) =>
    Object.fromEntries(Object.keys(policy).map((key) => [key, providers[name].env[key]]));
  for (const [name, { selfUpdate }] of Object.entries(PROVIDERS)) {
    assert.equal(
      selfUpdate,
      SELF_UPDATE_OFF[name],
      `${name}: the catalog and the daemon share one policy`,
    );
    assert.deepEqual(given(name, selfUpdate), selfUpdate, name);
  }
  assert.deepEqual(given("claude-sub", SELF_UPDATE_OFF.claude), SELF_UPDATE_OFF.claude);
  for (const name of ["claude", "claude-sub"])
    assert.equal(providers[name].env.DISABLE_AUTOUPDATER, "1", name);
  assert.equal(providers.antigravity.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(providers.opencode.env.OPENCODE_DISABLE_AUTOUPDATE, "1");
});

test("each CLI gets the refusing proxy and the loopback exemption, in one spelling on Windows", async (t) => {
  const proxyUrl = "http://127.0.0.1:2",
    loopback = "127.0.0.1,localhost";
  const upper = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: loopback };
  const both = { ...upper, https_proxy: proxyUrl, http_proxy: proxyUrl, no_proxy: loopback };
  for (const [platform, expected] of Object.entries({ linux: both, darwin: both, win32: upper })) {
    const providers = await providerConfig({
      root: await folder(t),
      suites: Object.keys(PROVIDERS),
      binaries: {},
      modelUrl: "http://127.0.0.1:1",
      proxyUrl,
      platform,
    });
    assert.deepEqual(
      Object.keys(providers).sort(),
      [...Object.keys(PROVIDERS), "claude-sub"].sort(),
    );
    for (const [name, { env }] of Object.entries(providers)) {
      assert.deepEqual(
        Object.fromEntries(Object.entries(env).filter(([key]) => /_proxy$/i.test(key))),
        expected,
        `${platform} ${name}`,
      );
    }
  }
});

test("a helper takes a free port and gives it up with the run", async () => {
  let child, port;
  const resources = runResources({
    launchHelper: (script, args) =>
      (child = spawn(
        process.execPath,
        [fileURLToPath(new URL(`../../e2e/${script}`, import.meta.url)), ...args],
        {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      )),
  });
  await resources.use(async () => {
    [{ port }] = await once(resources.helper("fake-models.mjs", ["0", "", ""]), "message");
    assert.equal(await accepts(port), true);
  });
  assert.ok(
    child.exitCode !== null || child.signalCode !== null,
    "the run ended before its helper",
  );
  assert.equal(await accepts(port), false);
});

test("the fake model answers a prompt only after the claimed send is recorded", async (t) => {
  const root = await folder(t),
    sending = join(root, "sending"),
    log = join(root, "model.jsonl");
  const received = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter((line) => line.includes("/chat/completions")).length;
  const resources = runResources({
    launchHelper: (script, args) =>
      spawn(
        process.execPath,
        [fileURLToPath(new URL(`../../e2e/${script}`, import.meta.url)), ...args],
        {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          detached: process.platform !== "win32",
          windowsHide: true,
        },
      ),
  });
  await resources.use(
    async () => {
      const [{ port }] = await once(
        resources.helper("fake-models.mjs", ["0", "", log, sending]),
        "message",
      );
      const ask = (path) =>
        fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", body: "{}" }).then(
          (response) => response.status,
        );
      assert.equal(await ask("/chat/completions"), 200, "without a claimed send");
      await writeFile(sending, "");
      let answered = false;
      const continued = ask("/chat/completions").then((status) => {
        answered = true;
        return status;
      });
      while ((await received()) < 2) await new Promise((done) => setTimeout(done, 20));
      // Requests that do not wait come back meanwhile, so an answer that did not wait would be back as well.
      for (let i = 0; i < 5; i += 1) assert.equal(await ask("/other"), 404);
      assert.equal(answered, false, "answered before the send was recorded");
      await rm(sending);
      assert.equal(await continued, 200);
    },
    { deadlineMs: 15_000 },
  );
});

test("the installed test copy marks a claimed send until it is recorded, and a failing marker never fails the save", async (t) => {
  const root = await folder(t),
    sending = join(root, "sending"),
    marked = () => existsSync(sending);
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await mkdir(join(root, "server"));
  await writeFile(
    join(root, "server", "resumer.ts"),
    "export const createResumer = ({ store }) => ({ store, onTurnEnded: async () => {} });",
  );
  await writeFile(
    join(root, "server", "store.ts"),
    "export const createJobStore = () => ({ update: async (_agentId, change) => change(null) });",
  );
  await writeFile(
    join(root, "entry.ts"),
    patchEntry(
      `import { createResumer } from "./server/resumer";
import { createJobStore } from "./server/store";
const report = () => {};
export const resumer = createResumer({
    store: createJobStore(undefined),
});
export const contribute = (server) => {
  server.addHook("agent.turn.after", async (event, { paseo }) => {
      void resumer.onTurnEnded(event, paseo).catch(report);
  });
};`,
      { usage: join(root, "usage.json"), sending },
    ),
  );
  await writeFile(sending, "");
  const {
    resumer: { store },
  } = await import(pathToFileURL(join(root, "entry.ts")));
  const save = (agentId, state) => store.update(agentId, () => state && { state });
  assert.equal(marked(), false, "a marker an earlier daemon left");
  await save("a", "sending");
  await save("b", "sending");
  await save("a", "sent");
  assert.equal(marked(), true, "another send is still open");
  await save("b", null);
  assert.equal(marked(), false);

  await mkdir(sending);
  const errors = t.mock.method(console, "error", () => {});
  assert.deepEqual(await save("a", "sending"), { state: "sending" });
  assert.match(errors.mock.calls[0].arguments.join(" "), /send marker failed/);
});

test("a run past its deadline ends what it started, and starts nothing more", async () => {
  let child, late;
  const resources = runResources({
    launchHelper: () =>
      (child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
        detached: process.platform !== "win32",
        windowsHide: true,
      })),
  });
  await assert.rejects(
    resources.use(
      () => {
        resources.helper("model", []);
        return new Promise((done) => {
          late = done;
        });
      },
      { deadlineMs: 50 },
    ),
    DeadlinePassed,
  );
  await gone(child.pid);
  late();
  assert.throws(() => resources.helper("model", []), /the run has ended/);
  await assert.rejects(resources.start(), /the run has ended/);
});

const endedRun = async (during, act = () => {}) => {
  const script = `
    import { spawn } from 'node:child_process';
    import { runResources } from ${JSON.stringify(new URL("../../e2e/run-resources.mjs", import.meta.url).href)};
    const resources = runResources({ launchHelper: () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform !== 'win32' }) });
    await resources.use(async () => {
      console.log(resources.helper('model', []).pid);
      ${during}
      await new Promise((done) => setTimeout(done, 60000));
    });`;
  const run = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const [helper] = await once(run.stdout, "data");
  const ended = once(run, "exit");
  act(run);
  const [code] = await ended;
  assert.equal(code, 1);
  await gone(Number(helper));
};

test(
  "an interrupted run ends what it started and fails",
  { skip: process.platform === "win32" && "Windows cannot send a signal to another process" },
  () => endedRun("", (run) => run.kill("SIGINT")),
);

test("an error no scenario step awaits ends the run and what it started", () =>
  endedRun("void Promise.reject(new Error('a page handler failed'));"));
