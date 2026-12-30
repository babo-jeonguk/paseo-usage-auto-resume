import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { DaemonConfig } from "../paseo/paseo";
import { cliFor, providerLaunch } from "./provider-config";

const config = (providers: Record<string, unknown>) => ({ providers }) as unknown as DaemonConfig;

test("a provider runs the CLI its chain ends at, whatever else its entries hold", () => {
  const providers = config({
    child: { extends: "middle", env: { A: "1" }, command: ["other"] },
    middle: { extends: "better-paseo-antigravity" },
    codex: { extends: "claude" },
    work: { extends: "opencode" },
    unsupported: { extends: "pi" },
    lookalike: { extends: "better-paseo-antigravity-2" },
  });
  assert.deepEqual(
    [
      "child",
      "codex",
      "claude",
      "work",
      "opencode",
      "unsupported",
      "pi",
      "lookalike",
      "missing",
    ].map((id) => cliFor(providers, id)),
    ["antigravity", "claude", "claude", "opencode", "opencode", null, null, null, null],
  );
});

test("a launch takes each variable and the whole command from the nearest provider that sets it", () => {
  const providers = {
    child: {
      extends: "middle",
      env: { NEAR: "child", EMPTY: "", MASKED: 1 } as Record<string, unknown>,
    },
    middle: {
      extends: "claude",
      env: { NEAR: "middle", EMPTY: "middle", MASKED: "middle", MIDDLE: "middle" },
      command: ["wrapper", "claude"],
    },
    claude: { env: { NEAR: "root", ROOT: "root" }, command: ["root-claude"] },
    bare: { command: [] },
  };
  const before = structuredClone(providers);
  assert.deepEqual(providerLaunch(config(providers), "child", {}), {
    env: { NEAR: "child", EMPTY: "", MIDDLE: "middle", ROOT: "root" },
    command: ["wrapper", "claude"],
    emailDir: null,
  });
  assert.deepEqual(providerLaunch(config(providers), "bare", {}), {
    env: {},
    command: [],
    emailDir: null,
  });
  assert.deepEqual(providers, before);
  const none = providerLaunch(config({ child: { extends: "claude" } }), "child", {});
  assert.deepEqual(none, { env: {}, emailDir: null });
  assert.ok(!("command" in none));
});

test("a missing parent ends the chain; a cycle has no CLI and no launch, not even its nearest entry", () => {
  const near = { env: { CODEX_HOME: "/near" }, command: ["near"] };
  const providers = config({
    known: { extends: "codex", ...near },
    unknown: { extends: "gone", ...near },
    a: { extends: "b", ...near },
    b: { extends: "a" },
    self: { extends: "self", ...near },
  });
  assert.deepEqual([cliFor(providers, "known"), cliFor(providers, "unknown")], ["codex", null]);
  for (const id of ["known", "unknown"])
    assert.deepEqual(providerLaunch(providers, id, {}), { ...near, emailDir: "/near" });
  assert.deepEqual(providerLaunch(providers, "absent", {}), { env: {}, emailDir: null });
  for (const id of ["a", "b", "self"]) {
    assert.equal(cliFor(providers, id), null);
    assert.throws(() => providerLaunch(providers, id, {}), /Cyclic provider inheritance/);
  }
});

test("an account directory comes from the provider, else the daemon; a value that is no path hides both", () => {
  const daemon = { CODEX_HOME: "/daemon/codex", CLAUDE_CONFIG_DIR: "/daemon/claude" };
  const directory = (
    env: Record<string, unknown>,
    parent: Record<string, unknown> = { CODEX_HOME: "/parent" },
  ) =>
    providerLaunch(
      config({ child: { extends: "codex", env }, codex: { env: parent } }),
      "child",
      daemon,
    ).emailDir;
  assert.equal(directory({ CODEX_HOME: "/child" }), "/child");
  assert.equal(directory({}), "/parent");
  assert.equal(directory({}, {}), "/daemon/codex");
  for (const unset of [null, undefined])
    assert.equal(directory({ CODEX_HOME: unset }), "/daemon/codex");
  for (const unusable of ["", 0, false]) assert.equal(directory({ CODEX_HOME: unusable }), null);
  assert.equal(providerLaunch(config({}), "claude", daemon).emailDir, "/daemon/claude");
  assert.equal(providerLaunch(config({}), "claude", {}).emailDir, null);
});

test("an isolated provider loses ambient auth, applies its setting, then keeps its own environment", () => {
  const daemon = { PASEO_HOME: resolve("paseo"), HOME: resolve("daemon-home"), KEEP: "daemon" };
  for (const [cli, field, home, base, removed] of [
    [
      "claude",
      "configDir",
      "CLAUDE_CONFIG_DIR",
      "ANTHROPIC_BASE_URL",
      [
        "CLAUDE_SECURESTORAGE_CONFIG_DIR",
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "CLAUDE_CODE_USE_MANTLE",
        "CLAUDE_CODE_USE_ANTHROPIC_AWS",
        "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
      ],
    ],
    [
      "codex",
      "codexHome",
      "CODEX_HOME",
      "OPENAI_BASE_URL",
      ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
    ],
  ] as const) {
    const ambient = Object.fromEntries(removed.map((key) => [key, "do-not-use"]));
    const selected = { [field]: { mode: "managed" }, baseUrl: "  https://settings.invalid/v1  " };
    const providers = {
      [cli]: { env: { KEEP: "base", ...ambient }, command: ["wrapper"] },
      middle: {
        extends: cli,
        command: ["nearest"],
        instanceSettings: { credentialSource: "api_key" },
      },
      work: { extends: "middle", instanceSettings: selected },
    };
    const launch = providerLaunch(config(providers), "work", { ...daemon, ...ambient });
    assert.equal(launch.env[home], join(daemon.PASEO_HOME, "providers", "work"));
    assert.equal(launch.env[base], "https://settings.invalid/v1");
    assert.equal(launch.env.KEEP, "base");
    assert.deepEqual(launch.command, ["nearest"]);
    assert.ok(removed.every((key) => !Object.hasOwn(launch.env, key)));
    const work = {
      ...providers.work,
      env: { [home]: "~/literal", [base]: "", [removed[0]]: "own", PASEO_HOME: "not-the-daemon" },
    };
    const overridden = providerLaunch(config({ ...providers, work }), "work", daemon);
    assert.equal(overridden.env[home], "~/literal");
    assert.equal(overridden.env[base], "");
    assert.equal(overridden.env[removed[0]], "own");
    const sibling = providerLaunch(
      config({ ...providers, sibling: { extends: "middle" } }),
      "sibling",
      daemon,
    );
    assert.equal(sibling.account, undefined);
    assert.equal(sibling.env[removed[0]], "do-not-use");
    const select = (path: string) =>
      providerLaunch(
        config({ work: { extends: cli, instanceSettings: { [field]: { mode: "custom", path } } } }),
        "work",
        daemon,
      ).env[home];
    assert.equal(select("~"), daemon.HOME);
    assert.equal(select("~/a"), join(daemon.HOME, "a"));
    assert.equal(select("relative"), resolve("relative"));
    assert.equal(select("~other"), resolve("~other"));
    assert.equal(
      providerLaunch(config(providers), "work", {}).env[home],
      join(homedir(), ".paseo", "providers", "work"),
    );
    const ambientLogin = providerLaunch(
      config({ work: { extends: cli, instanceSettings: {}, env: { [home]: "folder" } } }),
      "work",
      ambient,
    );
    assert.equal(ambientLogin.env[home], "folder");
    assert.equal(ambientLogin.env[removed[0]], "do-not-use");
  }
});

test("a refused launch cannot resolve to the default login; empty own overrides are conditional on selection", () => {
  for (const [cli, field, key] of [
    ["claude", "configDir", "CLAUDE_CONFIG_DIR"],
    ["claude", "configDir", "CLAUDE_SECURESTORAGE_CONFIG_DIR"],
    ["codex", "codexHome", "CODEX_HOME"],
  ] as const) {
    const run = (settings: unknown, env = {}) =>
      providerLaunch(
        config({ work: { extends: cli, instanceSettings: settings, env } }),
        "work",
        {},
      );
    for (const bad of [
      null,
      [],
      { [field]: { mode: "typo" } },
      { [field]: { mode: "custom", path: "" } },
      { credentialSource: "typo" },
      { baseUrl: 42 },
      { shareStaticConfig: "true" },
    ])
      assert.throws(() => run(bad));
    assert.throws(() => run({ [field]: { mode: "managed" } }, { [key]: "" }));
    assert.equal(run({}, { [key]: "" }).env[key], "");
  }
  assert.throws(() =>
    providerLaunch(
      config({ work: { extends: "codex", instanceSettings: { credentialSource: "oauth_token" } } }),
      "work",
      {},
    ),
  );
});
