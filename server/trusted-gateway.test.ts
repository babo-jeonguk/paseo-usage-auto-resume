import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DaemonConfig } from "./paseo";
import { routeFingerprint } from "./session-launch";
import { managedSettings } from "./test-home";
import { claudeBaseUrl, codexLbUsage, codexLbUsageUrl, codexRoute, openedClaudeRoute } from "./trusted-gateway";

// Which gateway a Claude session's requests go to, and what a codex-lb usage response says.

const A = "https://a.example", B = "https://b.example";

async function claudeFiles(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "claude-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "config"), cwd = join(root, "repo");
  await mkdir(home, { recursive: true });
  await mkdir(join(cwd, ".claude"), { recursive: true });
  const put = (path: string, env: Record<string, string>) => writeFile(path, JSON.stringify({ model: "opus", env }));
  return {
    cwd, env: (extra: Record<string, string> = {}) => ({ CLAUDE_CONFIG_DIR: home, ...extra }),
    user: (env: Record<string, string>) => put(join(home, "settings.json"), env),
    project: (env: Record<string, string>) => put(join(cwd, ".claude", "settings.json"), env),
    local: (env: Record<string, string>) => put(join(cwd, ".claude", "settings.local.json"), env),
    /** The user file as these exact bytes. */
    bytes: (contents: string | Buffer) => writeFile(join(home, "settings.json"), contents),
    /** A user file that is there but cannot be read. */
    unreadable: async () => { await rm(join(home, "settings.json"), { force: true }); await mkdir(join(home, "settings.json")); },
  };
}

// Observed with Claude Code 2.1.354 against two local servers: a user or project settings file's
// `env` wins over the process environment, and `auth status` shows neither URL.
test("Claude's settings files outrank the environment's base URL, the closest file last", async (t) => {
  const files = await claudeFiles(t);
  assert.equal(await claudeBaseUrl(files.env(), files.cwd), undefined);
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), A);
  await files.user({ ANTHROPIC_BASE_URL: B });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), B);
  await files.project({ ANTHROPIC_BASE_URL: "https://project.example" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), "https://project.example");
  await files.local({ ANTHROPIC_BASE_URL: "https://local.example" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), "https://local.example");
  await files.local({ CLAUDE_CODE_USE_BEDROCK: "1" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), undefined, "a cloud switch ignores the base URL");
  await files.unreadable();
  await assert.rejects(claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), "a file that cannot be read says nothing");
});

test("outside any project only the user's own settings file counts", async (t) => {
  const files = await claudeFiles(t);
  await files.project({ ANTHROPIC_BASE_URL: "https://project.example" });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A })), A);
  await files.user({ ANTHROPIC_BASE_URL: B });
  assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A })), B);
});

// It also proves, on the platform it runs on, that `test-home` redirects the path read here: a path it
// does not know would leave the tests to the machine's own file, and this one without its URL.
test("an administrator's settings file outranks every other one, in a project or outside", async (t) => {
  const files = await claudeFiles(t);
  t.after(() => rm(managedSettings, { force: true }));
  await files.user({ ANTHROPIC_BASE_URL: B });
  await files.local({ ANTHROPIC_BASE_URL: B });
  await writeFile(managedSettings, JSON.stringify({ env: { ANTHROPIC_BASE_URL: A } }));
  for (const cwd of [files.cwd, undefined]) assert.equal(await claudeBaseUrl(files.env(), cwd), A);
});

// Observed with Claude Code 2.1.354 against two local servers: a byte order mark is accepted, and a
// file it cannot parse is passed over as a whole, so requests go to the environment's URL.
test("a settings file counts exactly when Claude itself can parse it", async (t) => {
  const files = await claudeFiles(t);
  const named = JSON.stringify({ env: { ANTHROPIC_BASE_URL: B } });
  for (const [name, contents, expected] of [
    ["byte order mark", `\ufeff${named}`, B],
    ["UTF-16", Buffer.from(`\ufeff${named}`, "utf16le"), B],
    ["empty", "", A],
    ["cut off", named.slice(0, -1), A],
    ["comment", `// note\n${named}`, A],
  ] as const) {
    await files.bytes(contents);
    assert.equal(await claudeBaseUrl(files.env({ ANTHROPIC_BASE_URL: A }), files.cwd), expected, name);
  }
});

test("an opened session records its own base URL, else the provider's, as a one-way fingerprint", async (t) => {
  const files = await claudeFiles(t);
  const config = (env: Record<string, string>, base = "claude") =>
    ({ providers: { work: { extends: base, env: files.env(env) } } }) as unknown as DaemonConfig;
  const opened = (configured: Record<string, string>, session: Record<string, string>, base?: string) =>
    openedClaudeRoute(config(configured, base), { provider: "work", cwd: files.cwd, env: session });
  assert.equal(await opened({ ANTHROPIC_BASE_URL: `${A}/` }, {}), routeFingerprint(A));
  assert.equal(await opened({ ANTHROPIC_BASE_URL: A }, { ANTHROPIC_BASE_URL: B }), routeFingerprint(B), "the session's own value wins");
  assert.equal(await opened({}, { ANTHROPIC_BASE_URL: B }), routeFingerprint(B));
  assert.equal(await opened({ ANTHROPIC_BASE_URL: "" }, {}), undefined);
  await files.user({ ANTHROPIC_BASE_URL: B });
  assert.equal(await opened({ ANTHROPIC_BASE_URL: "" }, {}), routeFingerprint(B), "a settings file alone can name it");
  await files.user({});
  assert.equal(await opened({ ANTHROPIC_BASE_URL: A }, {}, "codex"), undefined, "only Claude has this route");
  const secret = await opened({}, { ANTHROPIC_BASE_URL: "https://user:private@a.example" });
  assert.ok(secret, "a URL that can never be trusted is still known to be a base URL");
  assert.equal(secret, await opened({}, { ANTHROPIC_BASE_URL: "https://b.example/?key=private" }), "and nothing of it is kept");
  assert.doesNotMatch(String(await opened({ ANTHROPIC_BASE_URL: A }, {})), /example/);
});

// `opening` is saved with reservations, so its exact text must stay what earlier versions wrote. It is
// written out here as they did: the base URL's fingerprint, then the model provider's.
const AT_A = "5224b8d23cc5bb9b85488acd4a74c927d6608ec0af7a8ca25a306e9c995dcee5";
const AT_B = "b9b554a1a63bdbba0b4fb46444c5124ecf8e49611e1c2e816e687a90515e3e9a";
const NOWHERE = "2dfd2d52735b1678a87a74efd47bc8dd478f3e7abe11e307e7283bc4d6fdcca7";
const OPENAI = "b0d1ba25ac7d83c2d2d6655b1ffa942919cdfc10c0e826c7b85d63945dd1a727";
const POOL = "bc536059e567e32763fed9d34c36481af0d8d08c5ecf1f80dd7b84590b3d860a";
const SPARE = "6a4d7f6ee735967d4604dd9696a241c3e1cf99f591141e3f1872051c31f47014";
test("a Codex configuration names one route, which sessions opened by earlier versions still match", () => {
  const native = { kind: "builtin", baseUrl: undefined, opening: "native", excludesLogin: false };
  const openai = (fields: Record<string, unknown>, top: Record<string, unknown> = {}) => ({ ...top, model_providers: { openai: fields } });
  const pool = (name: string, fields: Record<string, unknown>) => ({ model_provider: name, model_providers: { [name]: fields, other: { base_url: B } } });
  const cases: Array<[label: string, config: Record<string, unknown>, route: object]> = [
    ["nothing selected", {}, native],
    ["the built-in provider", { model_provider: "openai", model_providers: { pool: { base_url: A } } }, native],
    ["a base URL only ChatGPT itself uses", { chatgpt_base_url: A }, native],
    ["a top-level base URL", { openai_base_url: A }, { ...native, baseUrl: A, opening: `${AT_A}:${OPENAI}` }],
    ["the built-in entry's base URL first", openai({ base_url: `${B}/` }, { openai_base_url: A }),
      { ...native, baseUrl: `${B}/`, opening: `${AT_B}:${OPENAI}`, excludesLogin: true }],
    ["the built-in provider with a key of its own", openai({ env_key: "KEY" }), { ...native, excludesLogin: true }],
    ["a selection that is no name", { model_provider: 7 }, { ...native, excludesLogin: true }],
    ["a custom provider", pool("pool", { base_url: A, env_key: "KEY" }), { kind: "custom", name: "pool", baseUrl: A, envKey: "KEY", opening: `${AT_A}:${POOL}` }],
    ["another one at the same address", pool("spare", { base_url: A }), { kind: "custom", name: "spare", baseUrl: A, envKey: undefined, opening: `${AT_A}:${SPARE}` }],
    ["a custom provider without an address", { model_provider: "pool", openai_base_url: A }, { kind: "custom", name: "pool", baseUrl: undefined, envKey: undefined, opening: `${NOWHERE}:${POOL}` }],
  ];
  for (const [label, config, route] of cases) assert.deepEqual(codexRoute(config), route, label);
});

// The shape of codex-lb's GET /v1/usage (Soju06/codex-lb 8fed204, `v1_usage` in app/modules/proxy/api.py).
const limit = (fields: Record<string, unknown>) => ({
  limit_type: "credits", limit_window: "5h", max_value: 100, current_value: 10, remaining_value: 90,
  model_filter: null, reset_at: "2026-12-23T05:00:00Z", source: "api_key_limit", ...fields,
});
const full = { current_value: 100, remaining_value: 0 };

test("every codex-lb limit that applies counts, whatever order the response lists them in", () => {
  const shared = limit({ limit_type: "total_tokens", ...full });
  const own = limit({ limit_type: "total_tokens", model_filter: "gpt-a" });
  const tokens = limit({ limit_type: "total_tokens" }), cost = limit({ limit_type: "cost_usd", ...full });
  for (const limits of [[shared, own], [own, shared], [tokens, cost], [cost, tokens]]) {
    const check = codexLbUsage({ limits }, "id", "gpt-a");
    assert.equal(check.status, "limited", JSON.stringify(limits));
    assert.equal(check.windows?.length, 2);
    assert.equal(new Set(check.windows?.map((window) => window.id)).size, 2);
  }
  assert.equal(codexLbUsage({ limits: [tokens, limit({ limit_type: "total_tokens", model_filter: "gpt-b", ...full })] }, "id", "gpt-a").status, "ready",
    "another model's limit does not apply");
});

test("codex-lb's pool counts beside the key's own limits, and once when it is mirrored", () => {
  const pool = limit({ source: "aggregate", ...full });
  const own = limit({});
  assert.equal(codexLbUsage({ limits: [own], upstream_limits: [pool] }, "id", "gpt-a").status, "limited", "the key has room but its pool does not");
  const mirrored = codexLbUsage({ limits: [pool], upstream_limits: [pool] }, "id", "gpt-a");
  assert.deepEqual([mirrored.status, mirrored.windows?.length], ["limited", 1]);
  assert.equal(codexLbUsage({ limits: [pool] }, "id", "gpt-a").status, "limited", "an older response has only the mirror");
});

test("a used-up monthly pool window of other accounts does not hold a pool with weekly capacity", () => {
  const weekly = limit({ source: "aggregate", limit_window: "7d" });
  const monthly = limit({ source: "aggregate", limit_window: "monthly", ...full });
  assert.equal(codexLbUsage({ limits: [], upstream_limits: [weekly, monthly] }, "id", "gpt-a").status, "ready");
  assert.equal(codexLbUsage({ limits: [], upstream_limits: [monthly] }, "id", "gpt-a").status, "limited");
  assert.equal(codexLbUsage({ limits: [limit({ limit_window: "monthly", ...full })], upstream_limits: [weekly] }, "id", "gpt-a").status, "limited",
    "the key's own monthly limit does");
});

test("only codex-lb's Codex path has a usage endpoint, on the same origin", () => {
  assert.equal(codexLbUsageUrl("http://codex-lb:2455/backend-api/codex"), "http://codex-lb:2455/v1/usage");
  assert.equal(codexLbUsageUrl("https://host/lb/backend-api/codex"), "https://host/lb/v1/usage");
  assert.equal(codexLbUsageUrl("https://gateway.example/v1"), null);
});
