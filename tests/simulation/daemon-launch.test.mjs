import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { paseoHost } from "../../e2e/support/daemon.mjs";
import { daemonSession } from "../../e2e/support/listener.mjs";

const line = (port) =>
  JSON.stringify({ msg: "Server listening on http://127.0.0.1:" + port, port }) + "\n";
const running = () => ({ exitCode: null, signalCode: null });
const folder = async (t) => {
  const path = await mkdtemp(join(tmpdir(), "uar-launch-"));
  t.after(() => rm(path, { recursive: true, force: true, maxRetries: 5 }));
  return path;
};

// A CLI whose daemon records what it was started with and says it took a port, and a client that connects to anything.
async function fakePaseo(t) {
  const home = await folder(t),
    cliDir = join(home, "cli"),
    daemonLog = join(home, "daemon.log"),
    launches = join(home, "launches");
  const files = {
    "package.json": '{"version":"0.0.0"}',
    "bin/paseo": `require('fs').appendFileSync(${JSON.stringify(launches)}, process.env.PASEO_LISTEN + '\\n');
      process.stdout.write(${JSON.stringify(line(49801))}); setInterval(() => {}, 1000);`,
    "node_modules/@getpaseo/client/internal/daemon-client.js":
      "exports.DaemonClient = class { constructor({ url }) { this.url = url; } async connect() {} async close() {} };",
    "node_modules/@getpaseo/server/daemon-control.js":
      "exports.readLocalCredentialForTarget = () => {};",
    "node_modules/ws/index.js": "",
  };
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(cliDir, name, ".."), { recursive: true });
    await writeFile(join(cliDir, name), text);
  }
  await writeFile(daemonLog, "");
  await writeFile(join(home, "config.json"), '{"daemon":{"listen":"127.0.0.1:0"},"other":42}');
  return {
    home,
    daemonLog,
    launches,
    options: {
      cliDir,
      sandbox: { home, env: process.env, files: { daemonLog } },
      clientId: "test",
    },
  };
}

test(
  "the CLI daemon asks for any free port on every launch and leaves the configuration alone",
  { timeout: 60_000 },
  async (t) => {
    const { home, launches, options } = await fakePaseo(t),
      host = await paseoHost(options);
    for (let launch = 0; launch < 2; launch += 1) {
      const child = host.launchDaemon();
      try {
        assert.equal((await host.connect(child)).url, "ws://127.0.0.1:49801/ws");
        assert.equal(host.target, "127.0.0.1:49801");
      } finally {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
    }
    assert.equal(await readFile(launches, "utf8"), "127.0.0.1:0\n127.0.0.1:0\n");
    assert.equal(
      await readFile(join(home, "config.json"), "utf8"),
      '{"daemon":{"listen":"127.0.0.1:0"},"other":42}',
    );
  },
);

test(
  "a host given its own launcher starts that one, on the address of the launch before",
  { timeout: 60_000 },
  async (t) => {
    const { daemonLog, options } = await fakePaseo(t),
      asked = [];
    let child;
    const host = await paseoHost({
      ...options,
      reuseListen: true,
      ready: async () => {},
      launch(listen) {
        asked.push(listen);
        appendFileSync(daemonLog, line(49802));
        return (child = running());
      },
    });
    for (let launch = 0; launch < 2; launch += 1) {
      await host.connect(host.launchDaemon());
      child.exitCode = 0;
    }
    assert.deepEqual(asked, ["127.0.0.1:0", "127.0.0.1:49802"]);
  },
);

const opened = (closed = () => {}) => ({ close: async () => closed() });
const deferred = () => {
  const it = {};
  it.promise = new Promise((resolve, reject) => Object.assign(it, { resolve, reject }));
  return it;
};
const started = async (t, options, before = "an earlier run\n") => {
  const home = await folder(t),
    daemonLog = join(home, "daemon.log");
  if (before !== null) await writeFile(daemonLog, before);
  const session = daemonSession({ home, daemonLog, launch: running, ...options });
  return {
    session,
    child: session.launchDaemon(),
    append: (text) => appendFileSync(daemonLog, text),
    daemonLog,
  };
};
const quick = { timeout: 10_000 };

for (const late of [false, true])
  test(
    `a client that connected ${late ? "after" : "before"} the app failed to start is closed`,
    quick,
    async (t) => {
      const closed = deferred(),
        opening = deferred(),
        app = deferred(),
        client = opened(closed.resolve);
      const { session, child, append } = await started(t, {
        openClient: () => opening.promise,
        ready: () => app.promise,
      });
      append(line(49801));
      const failed = assert.rejects(session.connect(child), /the app did not start/);
      if (!late) {
        opening.resolve(client);
        await new Promise(setImmediate);
      }
      app.reject(new Error("the app did not start"));
      await failed;
      if (late) opening.resolve(client);
      await closed.promise;
      assert.equal(session.target, null);
    },
  );

test("no more connections are tried once the app failed to start", quick, async (t) => {
  const app = deferred();
  let tries = 0;
  const { session, child, append } = await started(t, {
    openClient: async () => {
      tries += 1;
      return null;
    },
    ready: () => app.promise,
  });
  append(line(49801));
  const failed = assert.rejects(session.connect(child), /the app did not start/);
  app.reject(new Error("the app did not start"));
  await failed;
  await new Promise((done) => setTimeout(done, 1200));
  assert.equal(tries, 1);
});

test(
  "the address is given out only when both the client and the app are ready",
  quick,
  async (t) => {
    const opening = deferred(),
      app = deferred();
    const { session, child, append } = await started(t, {
      openClient: () => opening.promise,
      ready: () => app.promise,
    });
    append(line(49801));
    const connected = session.connect(child);
    assert.equal(session.target, null);
    opening.resolve(opened());
    await new Promise(setImmediate);
    assert.equal(session.target, null);
    app.resolve();
    await connected;
    assert.equal(session.target, "127.0.0.1:49801");
  },
);

for (const [what, waiting] of [
  ["client connected", "openClient"],
  ["app started", "ready"],
])
  for (const replaced of [false, true])
    test(
      `a daemon ${replaced ? "replaced" : "that ended"} while the ${what} is not handed over`,
      quick,
      async (t) => {
        const closed = deferred(),
          pending = deferred(),
          client = opened(closed.resolve);
        const { session, child, append } = await started(t, {
          openClient: async () => client,
          ready: async () => {},
          [waiting]: () => pending.promise,
        });
        append(line(49801));
        const failed = assert.rejects(session.connect(child), replaced ? /replaced/ : /exited/);
        await new Promise(setImmediate);
        if (replaced) session.launchDaemon();
        else child.exitCode = 1;
        pending.resolve(client);
        await failed;
        await closed.promise;
        assert.equal(session.target, null);
      },
    );

test("a line the last daemon left unfinished is not read as this daemon's", quick, async (t) => {
  const targets = [],
    old = line(49799);
  // The boundary falls just before the record, so what follows it would parse as a line of its own.
  const { session, child, append } = await started(
    t,
    {
      openClient: async (target) => {
        targets.push(target);
        return opened();
      },
    },
    "12:00 ",
  );
  append(old);
  const connected = session.connect(child);
  await new Promise(setImmediate);
  assert.deepEqual(targets, []);
  append(line(49801));
  await connected;
  assert.deepEqual(targets, ["127.0.0.1:49801"]);
});

test("a daemon that has not made its log yet is waited for", quick, async (t) => {
  const { session, child, append } = await started(t, { openClient: async () => opened() }, null);
  const connected = session.connect(child);
  append(line(49801));
  await connected;
  assert.equal(session.target, "127.0.0.1:49801");
});

for (const port of [0, -1, 65536])
  test(`port ${port} is refused`, quick, async (t) => {
    const { session, child, append } = await started(t, {
      openClient: () => assert.fail("connected"),
    });
    append(line(port));
    await assert.rejects(session.connect(child), /reported port/);
  });

test("a log that was replaced during the launch is not read as this daemon's", quick, async (t) => {
  const { session, child, daemonLog } = await started(
    t,
    { openClient: () => assert.fail("connected") },
    line(49801).repeat(3),
  );
  await writeFile(daemonLog, line(49802));
  await assert.rejects(session.connect(child), /was replaced/);
});
