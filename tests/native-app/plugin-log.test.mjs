import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pluginErrors, pluginSession } from "../../e2e/support/session.mjs";

const line = (entry) =>
  JSON.stringify({
    level: 30,
    pluginId: "usage-auto-resume",
    msg: "Plugin output",
    stream: "stdout",
    ...entry,
  });
const log = [
  line({ message: '[usage-auto-resume] e2e-outcome {"kind":"error"}' }),
  line({ message: "[usage-auto-resume] ready" }),
  line({ pluginId: "other", stream: "stderr", message: "other failed" }),
  "text usage-auto-resume failed",
  "",
  line({ stream: "stderr", message: "unexpected response" }),
  line({ message: "[usage-auto-resume] could not save" }),
  line({ output: "[usage-auto-resume] settings unreadable" }),
  "worker: [usage-auto-resume] hook failed",
].join("\r\n");
const errors = [
  "unexpected response",
  "[usage-auto-resume] could not save",
  "[usage-auto-resume] settings unreadable",
  "[usage-auto-resume] hook failed",
];

test("only the plugin's own failures count as plugin errors in a daemon log", () => {
  assert.deepEqual(pluginErrors(log), errors);
});

test("the simulation judges a log as the native runners do, and an unreadable log is not a clean one", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "uar-plugin-log-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const daemonLog = join(root, "daemon.log");
  const session = pluginSession({
    resources: {},
    paseo: async () => "",
    sandbox: { home: root, work: root, files: { daemonLog, modelLog: join(root, "model.jsonl") } },
    defaultMark: "Continue",
  });
  await assert.rejects(session.pluginErrors(), { code: "ENOENT" });
  await writeFile(daemonLog, log);
  assert.deepEqual((await session.pluginErrors()).bad, errors);
});
