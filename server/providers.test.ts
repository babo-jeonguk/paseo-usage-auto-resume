import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cliHome } from "./cli-launch";
import { discoverGateway, discoverProviders } from "./providers";

// What the Settings screen learns about each provider, including the account it signs in as.

type Entry = { provider: string; label?: string; enabled?: boolean };
const discover = (entries: Entry[], providers: Record<string, unknown>) => discoverProviders({
  config: { get: async () => ({ config: { providers } }) },
  providers: { snapshot: async () => ({ entries }) },
} as unknown as Parameters<typeof discoverProviders>[0]);

const jwt = (claims: Record<string, unknown>) => ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");
const profile = (email: string) => ({ "https://api.openai.com/profile": { email } });

/** Homes holding what each CLI saves for its login; `text` is written as is. */
async function homes(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "providers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const save = async (name: string, file: string, text: string) => {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, file), text);
    return join(root, name);
  };
  return {
    claude: (name: string, saved: unknown) => save(name, ".claude.json", JSON.stringify(saved)),
    codex: (name: string, tokens: Record<string, unknown>) => save(name, "auth.json", JSON.stringify({ tokens })),
    text: save,
    missing: join(root, "missing"),
  };
}

test("each provider is shown with its own CLI, name and signed-in account", async (t) => {
  const home = await homes(t);
  const found = await discover([
    { provider: "claude-work", label: "Claude (work)" },
    { provider: "codex-work", enabled: false },
    { provider: "antigravity" },
    { provider: "opencode" },
    { provider: "gemini" },
  ], {
    "claude-work": { extends: "claude", env: { CLAUDE_CONFIG_DIR: await home.claude("claude", { oauthAccount: { emailAddress: "claude@example.com" } }) } },
    "codex-work": { extends: "codex", env: { CODEX_HOME: await home.codex("codex", { id_token: jwt({ email: "codex@example.com" }) }) } },
  });
  assert.deepEqual(found, [
    { id: "claude-work", label: "Claude (work)", cli: "claude", paseoEnabled: true, account: "claude@example.com" },
    { id: "codex-work", label: "codex-work", cli: "codex", paseoEnabled: false, account: "codex@example.com" },
    { id: "antigravity", label: "antigravity", cli: "antigravity", paseoEnabled: true, account: null },
    { id: "opencode", label: "opencode", cli: "opencode", paseoEnabled: true, account: null },
  ]);
});

test("a Codex account is named as Paseo names it: the access token first, its profile before its own email", async (t) => {
  const home = await homes(t);
  const id = jwt({ ...profile("id-profile@example.com"), email: "id@example.com" });
  const cases: Record<string, Record<string, unknown>> = {
    "access-profile": { access_token: jwt({ ...profile("access-profile@example.com"), email: "access@example.com" }), id_token: id },
    access: { access_token: jwt({ email: "access@example.com" }), id_token: id },
    "id-profile": { access_token: "opaque", id_token: id },
    id: { id_token: jwt({ email: "id@example.com" }) },
  };
  for (const [name, tokens] of Object.entries(cases)) {
    const [found] = await discover([{ provider: "codex" }], { codex: { env: { CODEX_HOME: await home.codex(name, tokens) } } });
    assert.equal(found?.account, `${name}@example.com`);
  }
});

test("a login that cannot be read leaves only its own provider without an account", async (t) => {
  const home = await homes(t);
  const found = await discover(["gone", "damaged", "empty", "signed-in"].map((provider) => ({ provider })), {
    gone: { extends: "claude", env: { CLAUDE_CONFIG_DIR: home.missing } },
    damaged: { extends: "codex", env: { CODEX_HOME: await home.text("damaged", "auth.json", "{") } },
    empty: { extends: "claude", env: { CLAUDE_CONFIG_DIR: await home.claude("empty", { oauthAccount: { emailAddress: "" } }) } },
    "signed-in": { extends: "claude", env: { CLAUDE_CONFIG_DIR: await home.claude("signed-in", { oauthAccount: { emailAddress: "me@example.com" } }) } },
  });
  assert.deepEqual(found.map(({ id, account }) => [id, account]), [["gone", null], ["damaged", null], ["empty", null], ["signed-in", "me@example.com"]]);
});

test("expanding one provider suggests only a usable Claude environment URL and never returns credentials", async () => {
  for (const [url, expected] of [
    ["http://localhost:8317/", "http://localhost:8317"],
    ["https://pool.example/tenant/v1", null],
    ["https://pool.example/v1/extra", null],
    ["https://pool.example/V1", null],
    ["https://pool.example/%76%31", null],
    ["https://POOL.example/v1/", "https://pool.example/v1"],
    ["https://user:secret@pool.example", null],
    ["https://pool.example/?token=secret", null],
    ["https://pool.example/#secret", null],
    ["https://pool.example/?", null],
    ["https://pool.example/#", null],
  ] as const) {
    const api = {
      config: { get: async () => ({ config: { providers: {
        work: { extends: "claude", env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: "secret",
          CLAUDE_CODE_USE_BEDROCK: "", CLAUDE_CODE_USE_VERTEX: "", CLAUDE_CODE_USE_FOUNDRY: "" } },
      } } }) },
      providers: { snapshot: async () => ({ entries: [{ provider: "work" }] }) },
    } as unknown as Parameters<typeof discoverProviders>[0];
    assert.deepEqual(await discoverGateway(api, { id: "work", cli: "claude" }), { url: expected });
  }
});

test("a gateway only the user's Claude settings file names is suggested, under the same path rule", async (t) => {
  const home = await homes(t);
  for (const [url, expected] of [
    ["https://POOL.example/v1/", "https://pool.example/v1"],
    ["https://pool.example/fixture-only-credential/v1", null],
  ] as const) {
    const directory = await home.text("claude-settings", "settings.json", JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }));
    const api = {
      config: { get: async () => ({ config: { providers: { work: { extends: "claude", env: { CLAUDE_CONFIG_DIR: directory, ANTHROPIC_BASE_URL: "" } } } } }) },
      providers: { snapshot: async () => ({ entries: [{ provider: "work" }] }) },
    } as unknown as Parameters<typeof discoverProviders>[0];
    assert.deepEqual(await discoverGateway(api, { id: "work", cli: "claude" }), { url: expected });
  }
});

test("Codex suggests only the selected custom provider's URL without sharing its secrets", async (t) => {
  const home = await homes(t);
  const api = {
    config: { get: async () => ({ config: { providers: { work: { extends: "codex", env: {
      CODEX_HOME: home.missing, OPENAI_BASE_URL: "", WORK_KEY: "secret",
    } } } } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "work" }] }) },
  } as unknown as Parameters<typeof discoverProviders>[0];
  const input = { id: "work", cli: "codex" } as const;
  let sentKey: string | undefined, cwd: string | undefined;
  const result = await discoverGateway(api, input, async (_cmd, _args, options) => {
    sentKey = options.env?.WORK_KEY;
    cwd = options.cwd;
    return { config: { model_provider: "pool", model_providers: {
      other: { base_url: "https://other.example/" },
      pool: { base_url: "https://POOL.example/backend-api/codex/", env_key: "WORK_KEY" },
    } } };
  });
  assert.deepEqual(result, { url: "https://pool.example/backend-api/codex" });
  assert.equal(sentKey, undefined);
  assert.equal(cwd, cliHome(process.env), "outside any project");
  assert.deepEqual(await discoverGateway(api, input, async () => ({
    config: { model_provider: "pool", model_providers: { pool: { base_url: "https://pool.example/private/backend-api/codex" } } },
  })), { url: null });
  assert.deepEqual(await discoverGateway(api, input, async () => ({
    config: { model_provider: "openai", model_providers: { openai: { base_url: "https://unsupported.example" } } },
  })), { url: null });
});

test("gateway discovery skips a stale provider selection, a command with arguments and an overriding Codex URL", async () => {
  const launched: string[] = [];
  for (const [entries, profile] of [
    [[], { extends: "codex" }],
    [[{ provider: "work" }], { extends: "claude" }],
    [[{ provider: "work" }], { extends: "codex", command: ["codex", "--profile", "other"] }],
    [[{ provider: "work" }], { extends: "codex", env: { OPENAI_BASE_URL: "https://override.example" } }],
  ] as const) {
    const api = {
      config: { get: async () => ({ config: { providers: { work: profile } } }) },
      providers: { snapshot: async () => ({ entries }) },
    } as unknown as Parameters<typeof discoverProviders>[0];
    const result = await discoverGateway(api, { id: "work", cli: "codex" }, async (cmd) => {
      launched.push(cmd);
      return {};
    });
    assert.deepEqual(result, { url: null });
  }
  assert.deepEqual(launched, []);
});

test("discovery never suggests a URL containing the provider's authentication token in its path", async () => {
  const token = "fixture-only-credential";
  const api = {
    config: { get: async () => ({ config: { providers: { claude: { env: {
      ANTHROPIC_BASE_URL: "https://pool.example/" + token + "/v1",
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CODE_USE_BEDROCK: "", CLAUDE_CODE_USE_VERTEX: "", CLAUDE_CODE_USE_FOUNDRY: "",
    } } } } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "claude" }] }) },
  } as unknown as Parameters<typeof discoverProviders>[0];
  assert.deepEqual(await discoverGateway(api, { id: "claude", cli: "claude" }), { url: null });
});
