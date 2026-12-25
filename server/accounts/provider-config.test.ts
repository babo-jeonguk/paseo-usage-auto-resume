import assert from "node:assert/strict";
import { test } from "node:test";
import type { DaemonConfig } from "../paseo/paseo";
import { accountDirectoryOverride, cliFor, providerLaunch } from "./provider-config";

// What a configured provider takes from the providers it extends.

const config = (providers: Record<string, unknown>) => ({ providers }) as unknown as DaemonConfig;

test("a provider runs the CLI its chain ends at, whatever else its entries hold", () => {
  const untouched = { get env() { throw new Error("read"); }, get command() { throw new Error("read"); } };
  const providers = config({
    child: Object.defineProperties({ extends: "middle" }, Object.getOwnPropertyDescriptors(untouched)),
    middle: { extends: "better-paseo-antigravity" },
    codex: { extends: "claude" },
    lookalike: { extends: "better-paseo-antigravity-2" },
  });
  assert.deepEqual(["child", "codex", "claude", "lookalike", "missing"].map((id) => cliFor(providers, id)),
    ["antigravity", "claude", "claude", null, null]);
});

test("a launch takes each variable and the whole command from the nearest provider that sets it", () => {
  const providers = {
    child: { extends: "middle", env: { NEAR: "child", EMPTY: "", MASKED: 1 } as Record<string, unknown> },
    middle: { extends: "claude", env: { NEAR: "middle", EMPTY: "middle", MASKED: "middle", MIDDLE: "middle" }, command: ["wrapper", "claude"] },
    claude: { env: { NEAR: "root", ROOT: "root" }, command: ["root-claude"] },
    bare: { command: [] },
  };
  const before = structuredClone(providers);
  assert.deepEqual(providerLaunch(config(providers), "child"), {
    env: { NEAR: "child", EMPTY: "", MIDDLE: "middle", ROOT: "root" }, command: ["wrapper", "claude"],
  });
  assert.deepEqual(providerLaunch(config(providers), "bare"), { env: {}, command: [] });
  assert.deepEqual(providers, before);
  const none = providerLaunch(config({ child: { extends: "claude" } }), "child");
  assert.deepEqual(none, { env: {} });
  assert.ok(!("command" in none));
});

test("a missing parent ends the chain; a cycle has no CLI and no launch, not even its nearest entry", () => {
  const near = { env: { CODEX_HOME: "/near" }, command: ["near"] };
  const providers = config({
    known: { extends: "codex", ...near }, unknown: { extends: "gone", ...near },
    a: { extends: "b", ...near }, b: { extends: "a" }, self: { extends: "self", ...near },
  });
  assert.deepEqual([cliFor(providers, "known"), cliFor(providers, "unknown")], ["codex", null]);
  for (const id of ["known", "unknown"]) assert.deepEqual(providerLaunch(providers, id), near);
  assert.deepEqual(providerLaunch(providers, "absent"), { env: {} });
  for (const id of ["a", "b", "self"]) {
    assert.equal(cliFor(providers, id), null);
    assert.throws(() => providerLaunch(providers, id), /Cyclic provider inheritance/);
    assert.throws(() => accountDirectoryOverride(providers, id, "codex", {}), /Cyclic provider inheritance/);
  }
});

test("an account directory comes from the provider, else the daemon; a value that is no path hides both", () => {
  const daemon = { CODEX_HOME: "/daemon/codex", CLAUDE_CONFIG_DIR: "/daemon/claude" };
  const directory = (env: Record<string, unknown>, parent: Record<string, unknown> = { CODEX_HOME: "/parent" }) =>
    accountDirectoryOverride(config({ child: { extends: "codex", env }, codex: { env: parent } }), "child", "codex", daemon);
  assert.equal(directory({ CODEX_HOME: "/child" }), "/child");
  assert.equal(directory({}), "/parent");
  assert.equal(directory({}, {}), "/daemon/codex");
  for (const unset of [null, undefined]) assert.equal(directory({ CODEX_HOME: unset }), "/daemon/codex");
  for (const unusable of ["", 0, false]) assert.equal(directory({ CODEX_HOME: unusable }), null);
  assert.equal(accountDirectoryOverride(config({}), "claude", "claude", daemon), "/daemon/claude");
  assert.equal(accountDirectoryOverride(config({}), "claude", "claude", {}), null);
});
