import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addCodexAccountFixtures } from "../../e2e/support/providers.mjs";
import { pluginSession } from "../../e2e/support/session.mjs";
import { accountInstances } from "../../e2e/support/account-instances.mjs";
import { expectedChecks } from "./suites.mjs";

test("only a host with account settings runs the two-seat decision on the native Codex lane", () => {
  for (const [paseo, provider, suite, included] of [
    ["0.18.2", "codex", "smoke", false],
    ["0.22.4", "codex", "full", false],
    ["0.23.0", "codex", "smoke", true],
    ["0.23.0", "codex", "full", true],
    ["0.23.0", "codex", "upgrade", false],
    ["0.23.0", "claude", "full", false],
  ]) {
    const checks = expectedChecks({ paseo, provider, suite });
    assert.equal(checks.includes("account-instances"), included);
    if (included)
      assert.ok(
        checks.indexOf("installed") < checks.indexOf("account-instances") &&
          checks.indexOf("account-instances") < checks.indexOf("limit-reserved"),
      );
  }
});

test("fixture credentials name a native workspace, not the daemon provider ID", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "uar-seats-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const providers = {},
    seats = await addCodexAccountFixtures(providers, root, "http://127.0.0.1:8081");
  const providerIds = Object.keys(providers);
  const natives = new Set();
  for (const s of seats) {
    assert.equal(providers[s.id].instanceSettings.codexHome.path, s.dir);
    const { tokens } = JSON.parse(await readFile(join(s.dir, "auth.json"), "utf8"));
    const claimOf = (token) =>
      JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"))[
        "https://api.openai.com/auth"
      ];
    assert.equal(tokens.account_id, s.workspace);
    assert.equal(claimOf(tokens.access_token).chatgpt_account_id, tokens.account_id);
    assert.equal(claimOf(tokens.id_token).chatgpt_account_id, tokens.account_id);
    assert.ok(!providerIds.includes(tokens.account_id));
    natives.add(tokens.account_id);
  }
  assert.equal(natives.size, 2);
});

test("native account fixture installs at the entry only and restores it after a scenario failure", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "uar-entry-only-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "index.server.ts");
  const original = await readFile(new URL("../../index.server.ts", import.meta.url), "utf8");
  await writeFile(entry, original);
  const reloads = [],
    reached = new Error("provider assertion reached");
  const s = pluginSession({
    resources: {
      client: {
        reloadPlugin: async () => {
          reloads.push(await readFile(entry, "utf8"));
        },
        invokePluginRpc: async (_plugin, method) => {
          if (method === "auto-resume.list") return { jobs: [] };
          if (method === "auto-resume.providers") throw reached;
          throw Error("unexpected RPC " + method);
        },
      },
    },
    paseo: async () => JSON.stringify({ path: root }),
    sandbox: {
      home: root,
      work: root,
      files: { usage: join(root, "usage"), sending: join(root, "sending") },
    },
    defaultMark: "fixture",
  });
  const seats = await addCodexAccountFixtures({}, root, "http://127.0.0.1:8081");
  await assert.rejects(accountInstances(s, seats, root), (error) => error === reached);
  assert.equal(reloads.length, 2);
  assert.notEqual(reloads[0], original);
  assert.equal(reloads[1], original);
  assert.equal(await readFile(entry, "utf8"), original);
});
