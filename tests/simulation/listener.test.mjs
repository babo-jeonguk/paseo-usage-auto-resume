import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { daemonSession } from "../../e2e/support/listener.mjs";

const address = "127.0.0.1:49801";
const line = (port) =>
  JSON.stringify({ msg: "Server listening on http://127.0.0.1:" + port, port }) + "\n";

async function fixture(t, reuseListen = true) {
  const home = await mkdtemp(join(tmpdir(), "uar-listen-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const daemonLog = join(home, "daemon.log"),
    config = join(home, "config.json");
  await writeFile(
    config,
    JSON.stringify({ daemon: { listen: "127.0.0.1:0", relay: false }, other: 42 }),
  );
  await writeFile(daemonLog, "이전 실행\n" + line(49799));
  const launches = [],
    connections = [];
  const session = daemonSession({
    home,
    daemonLog,
    reuseListen,
    launch(listen) {
      launches.push({ listen, config: JSON.parse(readFileSync(config, "utf8")) });
      return { exitCode: null, signalCode: null };
    },
    async openClient(target) {
      connections.push(target);
      return { close: async () => {} };
    },
  });
  const append = (text) => appendFileSync(daemonLog, text);
  const child = session.launchDaemon();
  append(line(49801));
  await session.connect(child);
  assert.equal(session.target, address);
  child.exitCode = 0;
  return { session, launches, connections, append, child };
}

test(
  "a desktop restart waits for a fresh listener and asks for the same address in both launch inputs",
  { timeout: 10000 },
  async (t) => {
    const { session, launches, connections, append } = await fixture(t);
    const child = session.launchDaemon();
    assert.equal(session.target, null);
    assert.equal(launches[0].listen, "127.0.0.1:0");
    assert.deepEqual(launches[1], {
      listen: address,
      config: { daemon: { listen: address, relay: false }, other: 42 },
    });
    append(line(49801).trimEnd());
    const ready = session.connect(child);
    assert.deepEqual(connections, [address]);
    append("\n");
    await ready;
    assert.deepEqual(connections, [address, address]);
    assert.equal(session.target, address);
  },
);

test(
  "a different desktop listener fails before a connection even if the old address still answers",
  { timeout: 10000 },
  async (t) => {
    const { session, connections, append } = await fixture(t);
    const child = session.launchDaemon();
    append(line(49802));
    await assert.rejects(session.connect(child), /49801.*49802|49802.*49801/);
    assert.deepEqual(connections, [address]);
    assert.equal(session.target, null);
  },
);

test(
  "a CLI restart can change ports and a stale child cannot claim its listener",
  { timeout: 10000 },
  async (t) => {
    const { session, launches, connections, append, child } = await fixture(t, false);
    const next = session.launchDaemon();
    assert.equal(launches[1].listen, "127.0.0.1:0");
    append(line(49802));
    await assert.rejects(session.connect(child));
    await session.connect(next);
    assert.deepEqual(connections, [address, "127.0.0.1:49802"]);
  },
);
