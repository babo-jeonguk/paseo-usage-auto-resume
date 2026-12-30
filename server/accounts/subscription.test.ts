import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { PaseoAgent } from "../paseo/paseo-types";
import { stalledBody } from "./test-responses";
import type { SessionRoute } from "../session/session-freshness";
import {
  captureLaunch,
  captureTokens,
  routed,
  routeFingerprint,
  type LaunchContext,
  type LaunchTokens,
} from "../session/session-launch";
import type { TrustedGateways } from "../../shared/settings";
import { readOpenedRoute } from "./opened-route";
import type { AccountRequest } from "./account-request";
import { createSubscriptionReader } from "./subscription";
import { nowhere } from "./test-home";
import { scriptedPaseo } from "../paseo/test-paseo";

const at = new Date("2026-10-16T10:24:00Z");
const until = "2026-10-16T14:14:22Z";
const model = "gpt-6-astra";
const baseUsage = {
  account_id: "business-workspace",
  rate_limit: {
    allowed: false,
    limit_reached: true,
    primary_window: { used_percent: 100, reset_at: 1792160062 },
  },
  credits: { has_credits: false },
  spend_control: { reached: false },
  rate_limit_reached_type: { type: "workspace_member_credits_depleted" },
};
const agent = (provider: string, selectedModel = model) =>
  ({ id: "a", provider, cwd: nowhere, model: selectedModel }) as PaseoAgent;
const api = (providers: Record<string, unknown> = {}) =>
  scriptedPaseo({ configuration: [{ config: { providers } }] });
const route = (launch: LaunchContext | undefined, tokens?: LaunchTokens): SessionRoute => ({
  launch,
  tokens,
});
const opened = (request: Parameters<typeof captureLaunch>[0]) => route(captureLaunch(request));
const response = (data: unknown) =>
  Promise.resolve(new Response(JSON.stringify(data), { status: 200 }));

async function savedCodexCheck(t: TestContext, usage: Record<string, unknown>) {
  const home = await mkdtemp(join(tmpdir(), "resume-auth-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "test-token", account_id: "business-workspace" },
    }),
  );
  const read = createSubscriptionReader({
    codex: async () => ({
      account: { account: { type: "chatgpt" } },
      config: { config: { model_provider: "openai" } },
      authStatus: { authMethod: "chatgpt" },
    }),
    fetch: () => response({ account_id: "business-workspace", ...usage }),
  });
  return read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: opened({ env: { CODEX_HOME: home, OPENAI_BASE_URL: "" } }),
  });
}

function savedClaudeCheck(usage: Record<string, unknown>, selectedModel: string) {
  const read = createSubscriptionReader({
    run: async () =>
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        orgId: "org-a",
        email: "me@example.invalid",
      }),
    readClaudeCredentials: async () => ({
      accessToken: "test-token",
      expiresAt: at.getTime() + 60_000,
    }),
    fetch: (url) =>
      response(
        String(url).endsWith("/profile")
          ? {
              account: { uuid: "account-a", email: "me@example.invalid" },
              organization: { uuid: "org-a" },
            }
          : usage,
      ),
  });
  return read({
    paseo: api(),
    agent: agent("claude", selectedModel),
    source: "claude",
    at,
    session: opened({ env: { ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "" } }),
  });
}

test("a workspace out of credits waits for its used-up five-hour window, as the live Team response shows", async (t) => {
  const check = await savedCodexCheck(t, baseUsage);
  assert.equal(check.status, "limited");
  assert.deepEqual(
    check.windows,
    [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-16T14:14:22.000Z" }],
    "Codex names a reset in seconds",
  );
  const renewed = await savedCodexCheck(t, {
    ...baseUsage,
    rate_limit: {
      allowed: false,
      limit_reached: false,
      primary_window: { used_percent: 3, reset_at: 1792178062 },
    },
  });
  assert.equal(renewed.status, "ready", "credits alone never hold a continue");
});

test("the observed exact model availability supplies its own reset and recovery", async (t) => {
  const blocked = await savedCodexCheck(t, {
    ...baseUsage,
    model_usage: { [model]: { available: false, available_at: until } },
  });
  assert.equal(blocked.status, "limited");
  assert.equal(blocked.windows?.[0]?.resetAt, "2026-10-16T14:14:22.000Z");
  const ready = await savedCodexCheck(t, {
    ...baseUsage,
    model_usage: { [model]: { available: true } },
  });
  assert.equal(ready.status, "ready");
  assert.equal(
    (
      await savedCodexCheck(t, {
        ...baseUsage,
        model_usage: { "another-model": { available: true } },
      })
    ).status,
    "limited",
  );
});

test("a spending cap never decides readiness, and missing windows never read as ready", async (t) => {
  assert.equal(
    (
      await savedCodexCheck(t, {
        ...baseUsage,
        spend_control: { reached: true },
        model_usage: { [model]: { available: true } },
      })
    ).status,
    "ready",
  );
  const { identity } = await savedCodexCheck(t, baseUsage);
  assert.ok(identity);
  for (const usage of [
    { rate_limit: { primary_window: null }, spend_control: null },
    { rate_limit: { allowed: true, limit_reached: false } },
  ]) {
    const check = await savedCodexCheck(t, usage);
    assert.equal(check.status, "unknown", JSON.stringify(usage));
    assert.equal(check.identity, identity, "the account was read; only its windows are missing");
  }
});

test("stale exhausted windows are still limited even after their timestamp passes", async (t) => {
  const check = await savedCodexCheck(t, {
    rate_limit: { limit_reached: true, primary_window: { used_percent: 100, reset_at: 1 } },
  });
  assert.equal(check.status, "limited");
});

test("Claude applies the selected model's weekly quota, not another model's", async () => {
  const usage = {
    five_hour: { utilization: 10, resets_at: until },
    seven_day: { utilization: 20 },
    seven_day_opus: { utilization: 100 },
  };
  assert.equal((await savedClaudeCheck(usage, "claude-sonnet-4-6")).status, "ready");
  assert.equal((await savedClaudeCheck(usage, "claude-opus-4-6")).status, "limited");
  const { identity } = await savedClaudeCheck(usage, "sonnet");
  assert.ok(identity);
  for (const unreadable of [
    { five_hour: null, seven_day: null },
    { ...usage, limits: [{ kind: "unknown-new-budget" }] },
  ]) {
    const check = await savedClaudeCheck(unreadable, "sonnet");
    assert.equal(check.status, "unknown", JSON.stringify(unreadable));
    assert.equal(check.identity, identity, "the account was read; only its windows are missing");
  }
});

test("the current Claude limits array preserves global and applicable model quotas", async () => {
  const usage = {
    limits: [
      { kind: "session", percent: 100, resets_at: until, scope: null, is_active: true },
      {
        kind: "weekly_all",
        percent: 91,
        resets_at: "2026-10-19T19:00:00Z",
        scope: null,
        is_active: false,
      },
      { kind: "weekly_scoped", percent: 100, scope: { model: { display_name: "Sonnet" } } },
    ],
  };
  const opus = await savedClaudeCheck(usage, "claude-opus-4-6");
  assert.equal(opus.status, "limited");
  assert.equal(opus.windows?.length, 2);
  assert.equal(
    (
      await savedClaudeCheck(
        { limits: usage.limits.map((w) => ({ ...w, percent: 10 })) },
        "claude-opus-4-6",
      )
    ).status,
    "ready",
  );
});

test("a usage answer whose body never arrives ends at the time limit and keeps the account", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stalled = stalledBody();
  const read = createSubscriptionReader({
    run: async () =>
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        orgId: "org-a",
        email: "me@example.invalid",
      }),
    readClaudeCredentials: async () => ({
      accessToken: "test-token",
      expiresAt: at.getTime() + 60_000,
    }),
    fetch: async (url, options) =>
      String(url).endsWith("/profile")
        ? response({
            account: { uuid: "account-a", email: "me@example.invalid" },
            organization: { uuid: "org-a" },
          })
        : stalled.answer(options),
  });
  const pending = read({
    paseo: api(),
    agent: agent("claude", "claude-opus-4-6"),
    source: "claude",
    at,
    session: opened({ env: { ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "" } }),
  });
  await stalled.reading;
  t.mock.timers.tick(15_000);
  assert.ok(stalled.aborted(), "the time limit covers the body too");
  const check = await pending;
  assert.equal(check.status, "unknown");
  assert.equal(
    check.identity,
    (await savedClaudeCheck({ five_hour: { utilization: 1 } }, "claude-opus-4-6")).identity,
  );
});

test("custom wrappers and explicit API environments are never probed as subscriptions", async () => {
  let probes = 0;
  const read = createSubscriptionReader({
    run: async () => {
      probes++;
      throw new Error("must not execute");
    },
  });
  assert.equal(
    (
      await read({
        paseo: api({ claude: { command: ["wrapper", "claude"] } }),
        agent: agent("claude"),
        source: "claude",
        at,
        session: opened({ env: {} }),
      })
    ).auth,
    "unknown",
  );
  const launch = captureLaunch({ env: { ANTHROPIC_AUTH_TOKEN: "gateway" } });
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("claude"),
        source: "claude",
        at,
        session: route(launch),
      })
    ).auth,
    "api",
  );
  assert.equal(probes, 0);
});

test("Claude API keys and cloud switches are judged from auth status, which an unreadable report leaves unknown", async () => {
  let report: Record<string, unknown> | null = {
    loggedIn: true,
    authMethod: "api_key",
    apiProvider: "firstParty",
  };
  const envs: NodeJS.ProcessEnv[] = [];
  const read = createSubscriptionReader({
    run: async (_command, _args, options) => {
      envs.push(options.env);
      if (!report) throw new Error("unreadable");
      return JSON.stringify(report);
    },
    fetch: async () => {
      throw new Error("an API route never reads subscription endpoints");
    },
  });
  const launch = captureLaunch({
    env: { ANTHROPIC_API_KEY: "key", CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN },
  });
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("claude"),
        source: "claude",
        at,
        session: route(launch),
      })
    ).auth,
    "api",
  );
  report = { loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" };
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("claude"),
        source: "claude",
        at,
        session: opened({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }),
      })
    ).auth,
    "api",
  );
  report = null;
  assert.deepEqual(
    await read({
      paseo: api(),
      agent: agent("claude"),
      source: "claude",
      at,
      session: route(launch),
    }),
    { auth: "unknown", status: "unknown" },
  );
  await read({
    paseo: api(),
    agent: agent("claude"),
    source: "claude",
    at,
    session: opened({ env: { CLAUDE_CODE_USE_BEDROCK: "0" } }),
  });
  assert.equal(
    envs.at(-1)?.CLAUDE_CODE_USE_BEDROCK,
    "0",
    "the CLI sees a switch's own value, so an off value stays off",
  );
});

test("saved ChatGPT auth cannot override the resolved Codex API provider", async () => {
  let fetches = 0;
  const read = createSubscriptionReader({
    codex: async () => ({
      account: { account: { type: "chatgpt" } },
      config: { config: { model_provider: "custom-api" } },
      authStatus: { authMethod: "chatgpt" },
    }),
    fetch: async () => {
      fetches++;
      throw new Error("must not fetch subscription");
    },
  });
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: opened({ env: {} }),
      })
    ).auth,
    "api",
  );
  assert.equal(fetches, 0);
});

test("read-only Codex status and usage bind workspace/model identity without refreshing auth", async () => {
  const home = await mkdtemp(join(tmpdir(), "resume-auth-"));
  const auth = JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "test-token", account_id: "business-workspace" },
  });
  await writeFile(join(home, "auth.json"), auth);
  try {
    let fetches = 0;
    let payload: Record<string, unknown> = {
      ...baseUsage,
      model_usage: { [model]: { available: false, available_at: until } },
    };
    const read = createSubscriptionReader({
      codex: async () => ({
        account: { account: { type: "chatgpt" } },
        config: { config: { model_provider: "openai" } },
        authStatus: { authMethod: "chatgpt" },
      }),
      fetch: async (url, options) => {
        fetches++;
        assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
        assert.equal(options?.redirect, "error");
        return response(payload);
      },
    });
    const launch = captureLaunch({ env: { CODEX_HOME: home } });
    const bound = await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(launch),
      mode: "identity",
    });
    assert.equal(bound.auth, "subscription");
    assert.equal(bound.status, "unknown", "identity alone is not usage readiness");
    assert.ok(bound.identity);
    assert.equal(fetches, 0, "binding an account must not call the usage endpoint");
    const first = await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(launch),
    });
    assert.equal(first.identity, bound.identity);
    assert.equal(first.status, "limited");
    payload = { ...baseUsage, model_usage: { [model]: { available: true } } };
    const recovered = await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(launch),
    });
    assert.equal(recovered.status, "ready");
    assert.equal(first.identity, recovered.identity);
    assert.notEqual(
      (
        await read({
          paseo: api(),
          agent: agent("codex", "another-model"),
          source: "codex",
          at,
          session: route(launch),
        })
      ).identity,
      first.identity,
    );
    payload = { ...payload, account_id: "different-workspace" };
    assert.equal(
      (
        await read({
          paseo: api(),
          agent: agent("codex"),
          source: "codex",
          at,
          session: route(launch),
        })
      ).auth,
      "unknown",
    );
    assert.equal(
      await (await import("node:fs/promises")).readFile(join(home, "auth.json"), "utf8"),
      auth,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("an uncaptured session is checked as the daemon and provider configuration launch it", async () => {
  const home = await mkdtemp(join(tmpdir(), "resume-auth-"));
  await writeFile(
    join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "test-token", account_id: "business-workspace" },
    }),
  );
  const saved = process.env.ANTHROPIC_API_KEY;
  try {
    const read = createSubscriptionReader({
      codex: async () => ({
        account: { account: { type: "chatgpt" } },
        config: { config: { model_provider: "openai" } },
        authStatus: { authMethod: "chatgpt" },
      }),
      fetch: async () =>
        response({
          ...baseUsage,
          model_usage: { [model]: { available: false, available_at: until } },
        }),
      // Like Claude, an API key the CLI is launched with is what auth status reports.
      run: async (_command, _args, options) =>
        JSON.stringify(
          options.env.ANTHROPIC_API_KEY
            ? { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty" }
            : { loggedIn: false },
        ),
    });
    const check = await read({
      paseo: api({ "codex-sub": { extends: "codex", env: { CODEX_HOME: home } } }),
      agent: agent("codex-sub"),
      source: "codex",
      at,
    });
    assert.equal(check.auth, "subscription");
    assert.equal(check.status, "limited");
    process.env.ANTHROPIC_API_KEY = "daemon-key";
    assert.equal(
      (await read({ paseo: api(), agent: agent("claude"), source: "claude", at })).auth,
      "api",
    );
  } finally {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
    await rm(home, { recursive: true, force: true });
  }
});

test("Antigravity never probes agy and returns subscription ready unless an API route env is set", async () => {
  let spawns = 0;
  const read = createSubscriptionReader({
    run: async () => {
      spawns++;
      throw new Error("must not spawn agy");
    },
  });
  const configured = api({ antigravity: { command: ["/opt/agy", "acp"] } });
  assert.deepEqual(
    await read({
      paseo: configured,
      agent: agent("antigravity", "gemini-pro"),
      source: "antigravity",
      at,
      session: opened({ env: {} }),
      mode: "identity",
    }),
    { auth: "subscription", status: "ready" },
  );
  assert.deepEqual(
    await read({
      paseo: configured,
      agent: agent("antigravity", "gemini-pro"),
      source: "antigravity",
      at,
      session: opened({ env: {} }),
      mode: "usage",
    }),
    { auth: "subscription", status: "ready" },
  );
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("antigravity", "gemini-pro"),
        source: "antigravity",
        at,
        session: opened({ env: { GEMINI_API_KEY: "key" } }),
      })
    ).auth,
    "api",
  );
  assert.equal(spawns, 0, "Antigravity never runs agy -p /usage");
});

test("Codex's login is read from the home it reports, before the inferred one", async () => {
  const reported = await mkdtemp(join(tmpdir(), "resume-auth-"));
  const inferred = await mkdtemp(join(tmpdir(), "resume-auth-"));
  await writeFile(
    join(reported, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "test-token", account_id: "business-workspace" },
    }),
  );
  await writeFile(
    join(inferred, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "other-token", account_id: "other-workspace" },
    }),
  );
  try {
    const tokens: string[] = [];
    const read = createSubscriptionReader({
      codex: async () => ({
        account: { account: { type: "chatgpt" } },
        config: { config: { model_provider: "openai" } },
        home: reported,
        authStatus: { authMethod: "chatgpt" },
      }),
      fetch: async (_url, options) => {
        tokens.push((options?.headers as Record<string, string>).Authorization);
        return response({ ...baseUsage, model_usage: { [model]: { available: true } } });
      },
    });
    const check = await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: opened({ env: { CODEX_HOME: inferred } }),
    });
    assert.equal(check.status, "ready");
    assert.deepEqual(tokens, ["Bearer test-token"]);
  } finally {
    await rm(reported, { recursive: true, force: true });
    await rm(inferred, { recursive: true, force: true });
  }
});

test("Claude credentials are looked up where the CLI reports its configuration", async () => {
  const seen: Array<string | undefined> = [];
  const read = createSubscriptionReader({
    run: async () =>
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        orgId: "org-a",
        email: "me@example.invalid",
        configDirectory: "C:\\Users\\me\\.claude",
      }),
    readClaudeCredentials: async (_env, configDirectory) => {
      seen.push(configDirectory);
      return null;
    },
  });
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("claude", "claude-sonnet-4-6"),
        source: "claude",
        at,
      })
    ).auth,
    "unknown",
  );
  assert.deepEqual(seen, ["C:\\Users\\me\\.claude"]);
});

// Synthetic contract fixtures. The 403 body follows the measured shape of a real Team-plan
// setup token; no value here is a capture.
const SETUP_TOKEN = "sk-ant-oat01-fixture-setup-token";
const scopeDenied = {
  type: "error",
  error: {
    type: "permission_error",
    message: "OAuth token does not meet scope requirement",
    details: { error_code: "oauth_scope_insufficient" },
  },
};
const setupStatus = JSON.stringify({
  loggedIn: true,
  authMethod: "oauth_token",
  apiProvider: "firstParty",
  loginExpiresAt: null,
});

function setupTokenReader(answer: (url: string) => Response | Promise<Response>) {
  const calls: Array<{ url: string; authorization: string }> = [];
  const read = createSubscriptionReader({
    run: async () => setupStatus,
    readClaudeCredentials: async () => {
      throw new Error("a setup token never reads a saved login");
    },
    fetch: async (url, options) => {
      calls.push({
        url: String(url),
        authorization: (options?.headers as Record<string, string>).Authorization,
      });
      return answer(String(url));
    },
  });
  return { read, calls };
}
const setupLaunch = (value = SETUP_TOKEN) => {
  const request = { env: { CLAUDE_CODE_OAUTH_TOKEN: value } };
  return { launch: captureLaunch(request), tokens: captureTokens(request) };
};

test("a Claude setup token whose scope cannot read the profile follows the notice, bound to that token", async () => {
  const { read, calls } = setupTokenReader(
    () => new Response(JSON.stringify(scopeDenied), { status: 403 }),
  );
  const { launch, tokens } = setupLaunch();
  const check = await read({
    paseo: api(),
    agent: agent("claude", "claude-opus-4-6"),
    source: "claude",
    at,
    session: route(launch, tokens),
  });
  assert.equal(check.auth, "subscription");
  assert.equal(check.status, "ready");
  assert.equal(check.windows, undefined);
  assert.ok(check.identity);
  assert.deepEqual(
    calls,
    [
      {
        url: "https://api.anthropic.com/api/oauth/profile",
        authorization: `Bearer ${SETUP_TOKEN}`,
      },
    ],
    "only the profile is requested, with the session's own token",
  );
  const identity = await read({
    paseo: api(),
    agent: agent("claude", "claude-opus-4-6"),
    source: "claude",
    at,
    session: route(launch, tokens),
    mode: "identity",
  });
  assert.equal(identity.identity, check.identity);
  const replaced = setupLaunch("sk-ant-oat01-fixture-replacement");
  assert.notEqual(
    (
      await read({
        paseo: api(),
        agent: agent("claude", "claude-opus-4-6"),
        source: "claude",
        at,
        session: replaced,
      })
    ).identity,
    check.identity,
  );
  assert.notEqual(
    (
      await read({
        paseo: api(),
        agent: agent("claude", "claude-sonnet-4-6"),
        source: "claude",
        at,
        session: route(launch, tokens),
      })
    ).identity,
    check.identity,
  );
});

test("a Claude setup token that can read the profile is verified like a claude.ai login", async () => {
  const { read, calls } = setupTokenReader(
    (url) =>
      new Response(
        JSON.stringify(
          url.endsWith("/profile")
            ? {
                account: { uuid: "account-a", email: "someone@example.invalid" },
                organization: { uuid: "org-a" },
              }
            : { five_hour: { utilization: 100, resets_at: until }, seven_day: { utilization: 10 } },
        ),
        { status: 200 },
      ),
  );
  const { launch, tokens } = setupLaunch();
  const check = await read({
    paseo: api(),
    agent: agent("claude", "claude-opus-4-6"),
    source: "claude",
    at,
    session: route(launch, tokens),
  });
  assert.equal(check.auth, "subscription");
  assert.equal(check.status, "limited");
  assert.ok(check.identity);
  assert.deepEqual(
    calls.map((call) => call.url),
    ["https://api.anthropic.com/api/oauth/profile", "https://api.anthropic.com/api/oauth/usage"],
  );
});

for (const [label, answer] of [
  [
    "a revoked token (401)",
    () =>
      new Response(JSON.stringify({ type: "error", error: { type: "authentication_error" } }), {
        status: 401,
      }),
  ],
  [
    "another 403",
    () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: { type: "permission_error", details: { error_code: "account_disabled" } },
        }),
        { status: 403 },
      ),
  ],
  ["a server error", () => new Response("unavailable", { status: 503 })],
  [
    "a network failure",
    () => {
      throw new TypeError("fetch failed");
    },
  ],
] as const) {
  test(`a Claude setup token with ${label} is unknown authentication`, async () => {
    const { read } = setupTokenReader(answer);
    const { launch, tokens } = setupLaunch();
    assert.deepEqual(
      await read({
        paseo: api(),
        agent: agent("claude", "claude-opus-4-6"),
        source: "claude",
        at,
        session: route(launch, tokens),
      }),
      { auth: "unknown", status: "unknown" },
    );
  });
}

test("a Claude setup token known only by its flag is unknown authentication, without a request", async () => {
  const { read, calls } = setupTokenReader(
    () => new Response(JSON.stringify(scopeDenied), { status: 403 }),
  );
  const { launch } = setupLaunch();
  assert.deepEqual(
    await read({
      paseo: api(),
      agent: agent("claude", "claude-opus-4-6"),
      source: "claude",
      at,
      session: route(launch),
    }),
    { auth: "unknown", status: "unknown" },
  );
  const legacy = { env: {}, authEnv: { CLAUDE_CODE_OAUTH_TOKEN: true } };
  assert.deepEqual(
    await read({
      paseo: api(),
      agent: agent("claude", "claude-opus-4-6"),
      source: "claude",
      at,
      session: route(legacy, { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN }),
    }),
    { auth: "unknown", status: "unknown" },
    "a saved flag without a fingerprint never accepts a token",
  );
  assert.deepEqual(calls, []);
});

// Synthetic contract fixtures shaped after the Codex 0.167.0 app-server schema;
// no real access token was available.
const ACCESS_TOKEN = "at-fixture-access-token";
const reset = (iso: string) => Date.parse(iso) / 1000;
const accountRead = (overrides: Record<string, unknown> = {}) => ({
  account: { type: "chatgpt", email: null, planType: "business" },
  userId: "user-a",
  workspaceRouting: { chatgptAccountId: "workspace-a" },
  requiresOpenaiAuth: true,
  ...overrides,
});
const rateLimits = (overrides: Record<string, unknown> = {}) => ({
  accountId: "workspace-a",
  ordinaryUsageAllowed: null,
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: reset(until) },
    secondary: {
      usedPercent: 40,
      windowDurationMins: 10080,
      resetsAt: reset("2026-10-20T00:00:00Z"),
    },
    credits: { hasCredits: true, unlimited: false },
    planType: "business",
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {},
  ...overrides,
});

function accessTokenReader(snapshot: () => Record<string, unknown>) {
  const envs: NodeJS.ProcessEnv[] = [];
  const read = createSubscriptionReader({
    codex: async (_command, _args, options) => {
      envs.push(options.env);
      return {
        account: accountRead(),
        config: { config: { model_provider: "openai" } },
        authStatus: { authMethod: "personalAccessToken", authToken: null },
        rateLimits: rateLimits(),
        ...snapshot(),
      };
    },
    fetch: async () => {
      throw new Error("an access token is never sent by the plugin");
    },
  });
  return { read, envs };
}
const accessLaunch = (value = ACCESS_TOKEN) => {
  const request = { env: { CODEX_ACCESS_TOKEN: value, CODEX_HOME: "/nonexistent/codex-home" } };
  return { launch: captureLaunch(request), tokens: captureTokens(request) };
};

test("a Codex access token is planned on the rate limits Codex reads for it, bound to its seat", async () => {
  let snapshot: Record<string, unknown> = {};
  const { read, envs } = accessTokenReader(() => snapshot);
  const { launch, tokens } = accessLaunch();
  const limited = await read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: route(launch, tokens),
  });
  assert.equal(limited.auth, "subscription");
  assert.equal(limited.status, "limited");
  assert.equal(
    limited.windows?.find((window) => window.usedPct === 100)?.resetAt,
    "2026-10-16T14:14:22.000Z",
  );
  assert.ok(limited.identity);
  assert.equal(envs[0]?.CODEX_ACCESS_TOKEN, ACCESS_TOKEN, "Codex attaches the session's own token");
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch, tokens),
        mode: "identity",
      })
    ).identity,
    limited.identity,
  );

  const rotated = accessLaunch("at-fixture-rotated-token");
  assert.equal(
    (await read({ paseo: api(), agent: agent("codex"), source: "codex", at, session: rotated }))
      .identity,
    limited.identity,
    "rotating the token for the same seat keeps the reservation",
  );
  snapshot = { account: accountRead({ userId: "user-b" }) };
  assert.notEqual(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch, tokens),
      })
    ).identity,
    limited.identity,
  );
  snapshot = {
    authStatus: { authMethod: "agentIdentity", authToken: null },
    account: accountRead({ workspaceRouting: null }),
  };
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch, tokens),
      })
    ).status,
    "limited",
    "a legacy agent identity is read the same way",
  );
});

test("Codex's explicit usage permission decides when given; otherwise the stopped model's windows do", async () => {
  let snapshot: Record<string, unknown> = {};
  const { read } = accessTokenReader(() => snapshot);
  const { launch, tokens } = accessLaunch();
  const check = () =>
    read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(launch, tokens),
    });
  snapshot = { rateLimits: rateLimits({ ordinaryUsageAllowed: true }) };
  assert.equal((await check()).status, "ready");
  snapshot = {
    rateLimits: rateLimits({
      ordinaryUsageAllowed: false,
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 20, resetsAt: reset(until) },
        secondary: null,
      },
    }),
  };
  assert.equal((await check()).status, "limited");
  snapshot = {
    rateLimits: rateLimits({
      rateLimits: {
        limitId: "codex",
        primary: { usedPercent: 10, resetsAt: reset(until) },
        secondary: null,
      },
    }),
  };
  assert.equal((await check()).status, "ready");
  snapshot = {
    rateLimits: rateLimits({
      rateLimitsByLimitId: {
        codex_astra: {
          limitId: "codex_astra",
          normalModelSlug: model,
          primary: { usedPercent: 100, resetsAt: reset("2026-10-17T00:00:00Z") },
          secondary: null,
        },
      },
    }),
  };
  const specific = await check();
  assert.equal(specific.status, "limited");
  assert.deepEqual(
    specific.windows?.map((window) => window.resetAt),
    ["2026-10-17T00:00:00.000Z"],
    "the stopped model's bucket wins",
  );
  snapshot = {
    rateLimits: rateLimits({
      ordinaryUsageAllowed: false,
      rateLimitsByLimitId: {
        codex_astra: {
          limitId: "codex_astra",
          normalModelSlug: model,
          primary: { usedPercent: 10, resetsAt: reset("2026-10-17T00:00:00Z") },
          secondary: null,
        },
      },
    }),
  };
  const refused = await check();
  assert.equal(refused.status, "limited");
  assert.ok(
    refused.windows?.some(
      (window) => window.usedPct === 100 && window.resetAt === "2026-10-16T14:14:22.000Z",
    ),
    "a refusal renews with whichever bucket is used up, even the shared one",
  );
  snapshot = {
    rateLimits: rateLimits({
      rateLimits: {
        limitId: "codex",
        primary: null,
        secondary: null,
        credits: { hasCredits: true },
      },
    }),
  };
  assert.equal((await check()).status, "unknown", "credits alone never mean ready");
});

for (const [label, snapshot] of [
  ["an RPC error", { rateLimits: undefined }],
  ["a missing accountId", { rateLimits: rateLimits({ accountId: null }) }],
  [
    "an accountId other than the routed workspace",
    { rateLimits: rateLimits({ accountId: "workspace-b" }) },
  ],
  ["a missing userId", { account: accountRead({ userId: null }) }],
] as const) {
  test(`Codex access-token usage with ${label} is unknown`, async () => {
    const { read } = accessTokenReader(() => snapshot);
    const { launch, tokens } = accessLaunch();
    const check = await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(launch, tokens),
    });
    assert.equal(check.status, "unknown");
    assert.notEqual(check.auth, "api");
  });
}

async function fakeCodex(t: TestContext, replies: Record<number, unknown>) {
  const dir = await mkdtemp(join(tmpdir(), "fake codex "));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const script = join(dir, "codex.cjs"),
    transcript = join(dir, "transcript.jsonl");
  await writeFile(transcript, "");
  await writeFile(
    script,
    `
    const replies = ${JSON.stringify(replies)}, waiting = [];
    const answer = (id) => JSON.stringify({ id, ...(replies[id] ?? { result: {} }) }) + "\\n";
    require("node:fs").appendFileSync(${JSON.stringify(transcript)}, JSON.stringify(process.argv.slice(2)) + "\\n");
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      require("node:fs").appendFileSync(${JSON.stringify(transcript)}, line + "\\n");
      const { id } = JSON.parse(line);
      if (id === 1 || id === 5) process.stdout.write(answer(id));
      if (id >= 2 && id <= 4 && waiting.unshift(id) === 3) process.stdout.write('not json\\n{"method":"account/updated"}\\n' + waiting.map(answer).join(""));
    });
  `,
  );
  const onWindows = process.platform === "win32";
  const command = join(dir, onWindows ? "codex.cmd" : "codex");
  await writeFile(
    command,
    onWindows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  return {
    command,
    sent: async () =>
      (await readFile(transcript, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}
const CODEX_REQUESTS = [
  ["app-server", "--stdio"],
  {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "usage_auto_resume_status", version: "1.0" } },
  },
  { method: "initialized" },
  { id: 2, method: "account/read", params: { refreshToken: false } },
  { id: 3, method: "config/read", params: { cwd: tmpdir(), includeLayers: false } },
  { id: 4, method: "getAuthStatus", params: { includeToken: false, refreshToken: false } },
];
const RATE_LIMITS_REQUEST = { id: 5, method: "account/rateLimits/read" };
const refused = { error: { code: -32601, message: "refused" } };

test("a running Codex is asked for its login in one session, and for rate limits only with an access token", async (t) => {
  const here = { ...agent("codex"), cwd: tmpdir() } as PaseoAgent;
  const answers = {
    2: { result: accountRead() },
    3: { result: { config: { model_provider: "openai" } } },
    4: { result: { authMethod: "personalAccessToken", authToken: null } },
    5: { result: rateLimits() },
  };
  const check = async (
    replies: Record<number, unknown>,
    {
      launch,
      tokens,
    }: { launch: ReturnType<typeof captureLaunch>; tokens?: ReturnType<typeof captureTokens> },
  ) => {
    const codex = await fakeCodex(t, replies);
    const read = createSubscriptionReader({ fetch: async () => response(baseUsage) });
    const result = await read({
      paseo: api({ codex: { command: [codex.command] } }),
      agent: here,
      source: "codex",
      at,
      session: route(launch, tokens),
    });
    return { result, sent: await codex.sent() };
  };

  const access = accessLaunch();
  const injected = await accessTokenReader(() => ({})).read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: access,
  });
  assert.equal(injected.status, "limited");
  for (const authMethod of ["personalAccessToken", "agentIdentity"]) {
    const token = await check(
      { ...answers, 4: { result: { authMethod, authToken: null } } },
      access,
    );
    assert.deepEqual(token.result, injected, authMethod);
    assert.deepEqual(token.sent, [...CODEX_REQUESTS, RATE_LIMITS_REQUEST]);
  }

  const unread = await check({ ...answers, 5: refused }, access);
  assert.deepEqual(unread.result, { auth: "subscription", status: "unknown" });
  assert.deepEqual(unread.sent, [...CODEX_REQUESTS, RATE_LIMITS_REQUEST]);

  const saved = await codexLogin(t);
  const launch = {
    ...saved!,
    env: { ...saved!.env, CODEX_HOME: join(saved!.env.CODEX_HOME!, "missing") },
  };
  const login = await check(
    {
      1: { result: { codexHome: saved!.env.CODEX_HOME } },
      2: { result: { account: { type: "chatgpt" } } },
      3: { result: { config: {} } },
      4: { result: { authMethod: "chatgpt" } },
    },
    { launch },
  );
  assert.equal(login.result.status, "limited");
  assert.ok(login.result.identity);
  assert.deepEqual(login.sent, CODEX_REQUESTS);

  // Codex may refuse `getAuthStatus` (request 4).
  for (const refusal of [
    { 4: refused },
    { 2: refused, 4: { result: { authMethod: "chatgpt" } } },
  ]) {
    const { result, sent } = await check({ ...answers, ...refusal }, access);
    assert.deepEqual(result, UNBOUND);
    assert.deepEqual(sent, CODEX_REQUESTS);
  }
});

test("Codex's own auth status decides the route; CODEX_API_KEY, which its app-server ignores, does not", async () => {
  let authStatus: unknown = { authMethod: "apikey", authToken: null };
  let probes = 0;
  const read = createSubscriptionReader({
    codex: async () => {
      probes++;
      return {
        account: { account: { type: "chatgpt", planType: "plus" } },
        config: { config: { model_provider: "openai" } },
        authStatus,
      };
    },
    fetch: async () => {
      throw new Error("must not fetch");
    },
  });
  const launch = captureLaunch({
    env: { CODEX_API_KEY: "unused-by-app-server", CODEX_HOME: "/nonexistent/codex-home" },
  });
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch),
      })
    ).auth,
    "api",
  );
  authStatus = { authMethod: null, authToken: null };
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch),
      })
    ).auth,
    "unknown",
  );
  authStatus = undefined;
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch),
      })
    ).auth,
    "unknown",
  );
  authStatus = { authMethod: "chatgpt", authToken: null };
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch),
      })
    ).auth,
    "unknown",
    "a ChatGPT login is read from its saved login, which is absent here",
  );
  assert.equal(probes, 4);
  const flagOnly = captureLaunch({ env: { CODEX_ACCESS_TOKEN: ACCESS_TOKEN } });
  assert.deepEqual(
    await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(flagOnly),
    }),
    { auth: "unknown", status: "unknown" },
  );
  assert.equal(probes, 4, "an unavailable token is not probed");
});

test("a session the plugin never saw is checked with the token its daemon and provider configuration launch it with", async () => {
  const { read, calls } = setupTokenReader(
    () => new Response(JSON.stringify(scopeDenied), { status: 403 }),
  );
  const check = await read({
    paseo: api({
      "claude-ci": { extends: "claude", env: { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN } },
    }),
    agent: agent("claude-ci", "claude-opus-4-6"),
    source: "claude",
    at,
  });
  assert.equal(check.status, "ready");
  assert.equal(
    check.identity,
    (
      await read({
        paseo: api(),
        agent: agent("claude", "claude-opus-4-6"),
        source: "claude",
        at,
        session: setupLaunch(),
      })
    ).identity,
    "bound to that token, as a captured session with it would be",
  );
  assert.equal(calls[0]?.authorization, `Bearer ${SETUP_TOKEN}`);
});

const CLOSED = () => new Error("Daemon client closed");
const UNBOUND = { auth: "unknown", status: "unknown" };

async function codexLogin(t: TestContext, accountId = "business-workspace") {
  const home = await mkdtemp(join(tmpdir(), "resume-auth-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(
    join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "test-token", account_id: accountId },
    }),
  );
  return captureLaunch({ env: { CODEX_HOME: home } });
}
const codexStatus = {
  account: { account: { type: "chatgpt" } },
  config: { config: {} },
  authStatus: { authMethod: "chatgpt" },
};

test("a saved Codex login keeps its account when usage cannot be read, but not when usage names another", async (t) => {
  const calls: string[] = [];
  let usage: () => Promise<Response> = () => response(baseUsage);
  const read = createSubscriptionReader({
    codex: async () => {
      calls.push("status");
      return codexStatus;
    },
    fetch: async () => {
      calls.push("usage");
      return usage();
    },
  });
  const launch = await codexLogin(t);
  const bound = await read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: route(launch),
    mode: "identity",
  });
  assert.deepEqual(calls, ["status"]);
  const cases: Array<[() => Promise<Response>, object]> = [
    [() => Promise.reject(new TypeError("fetch failed")), bound],
    [() => Promise.resolve(new Response("{}", { status: 500 })), bound],
    [() => Promise.resolve(new Response("not json", { status: 200 })), bound],
    [() => response({ account_id: "business-workspace" }), bound],
    [() => response({ ...baseUsage, account_id: "another" }), UNBOUND],
    [() => response(null), UNBOUND],
  ];
  for (const [answer, expected] of cases) {
    usage = answer;
    calls.length = 0;
    assert.deepEqual(
      await read({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: route(launch),
      }),
      expected,
    );
    assert.deepEqual(calls, ["status", "usage"], "nothing is asked twice");
  }
});

test("a saved Claude login has an account only once its profile confirms it", async () => {
  const calls: string[] = [];
  let expiresAt = at.getTime() + 1;
  let profile: () => Promise<Response> = () =>
    response({
      account: { uuid: "account-a", email: "a@example.invalid" },
      organization: { uuid: "org-a" },
    });
  const good = profile;
  const read = createSubscriptionReader({
    run: async () => {
      calls.push("status");
      return JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        orgId: "org-a",
        email: "a@example.invalid",
      });
    },
    readClaudeCredentials: async () => {
      calls.push("credentials");
      return { accessToken: "test-token", expiresAt };
    },
    fetch: async (url) => {
      const step = String(url).endsWith("/profile") ? "profile" : "usage";
      calls.push(step);
      return step === "profile" ? profile() : new Response("unavailable", { status: 503 });
    },
  });
  const check = async (mode: "identity" | "usage", expected: string[]) => {
    calls.length = 0;
    const result = await read({
      paseo: api(),
      agent: agent("claude", "claude-opus-4-6"),
      source: "claude",
      at,
      session: opened({ env: {} }),
      mode,
    });
    assert.deepEqual(calls, expected);
    return result;
  };
  const bound = await check("identity", ["status", "credentials", "profile"]);
  assert.ok(bound.identity);
  assert.deepEqual(bound, { auth: "subscription", status: "unknown", identity: bound.identity });
  assert.deepEqual(await check("usage", ["status", "credentials", "profile", "usage"]), bound);
  for (const answer of [
    () => Promise.reject(new TypeError("fetch failed")),
    () =>
      response({
        account: { uuid: "account-a", email: "b@example.invalid" },
        organization: { uuid: "org-a" },
      }),
    () =>
      response({
        account: { uuid: "account-a", email: "a@example.invalid" },
        organization: { uuid: "org-b" },
      }),
  ]) {
    profile = answer;
    assert.deepEqual(await check("usage", ["status", "credentials", "profile"]), UNBOUND);
  }
  profile = good;
  expiresAt = at.getTime();
  assert.deepEqual(
    await check("usage", ["status", "credentials"]),
    UNBOUND,
    "a login is expired at its expiry time",
  );
});

test("a closed daemon connection leaves the check as it is, before or after the account is known", async (t) => {
  const launch = await codexLogin(t);
  const closed = CLOSED();
  const same = (error: unknown) => error === closed;
  const lost = scriptedPaseo({
    configuration: [
      () => {
        throw closed;
      },
    ],
  });
  for (const source of ["codex", "claude", "antigravity", "opencode"] as const) {
    await assert.rejects(
      createSubscriptionReader()({ paseo: lost, agent: agent(source), source, at }),
      same,
    );
  }
  const status = createSubscriptionReader({
    codex: async () => {
      throw closed;
    },
    run: async () => {
      throw closed;
    },
  });
  await assert.rejects(
    status({ paseo: api(), agent: agent("codex"), source: "codex", at, session: route(launch) }),
    same,
  );
  await assert.rejects(
    status({
      paseo: api(),
      agent: agent("claude"),
      source: "claude",
      at,
      session: opened({ env: {} }),
    }),
    same,
  );
  const usage = createSubscriptionReader({
    codex: async () => codexStatus,
    fetch: async () => {
      throw closed;
    },
  });
  await assert.rejects(
    usage({ paseo: api(), agent: agent("codex"), source: "codex", at, session: route(launch) }),
    same,
  );
});

test("two checks at once never lend each other an account", async (t) => {
  const [first, second] = [await codexLogin(t), await codexLogin(t, "")];
  let fail!: (error: Error) => void;
  let asked!: () => void;
  const waiting = new Promise<void>((resolve) => {
    asked = resolve;
  });
  const read = createSubscriptionReader({
    codex: async () => codexStatus,
    fetch: () =>
      new Promise<Response>((_resolve, reject) => {
        fail = reject;
        asked();
      }),
  });
  const expected = await read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: route(first),
    mode: "identity",
  });
  const slow = read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: route(first),
  });
  await waiting;
  assert.deepEqual(
    await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(second),
    }),
    UNBOUND,
  );
  fail(new TypeError("fetch failed"));
  assert.deepEqual(await slow, expected);
});

test("a Codex access token names its seat and quota in one native check, whichever is asked", async () => {
  let checks = 0;
  const { read } = accessTokenReader(() => {
    checks += 1;
    return {};
  });
  const { launch, tokens } = accessLaunch();
  const identity = await read({
    paseo: api(),
    agent: agent("codex"),
    source: "codex",
    at,
    session: route(launch, tokens),
    mode: "identity",
  });
  assert.equal(identity.status, "limited");
  assert.deepEqual(
    await read({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: route(launch, tokens),
    }),
    identity,
  );
  assert.equal(checks, 2);
});

test("an inherited command with arguments cannot be probed, except by the CLIs that are not", async () => {
  let probes = 0;
  const probe = async () => {
    probes += 1;
    throw new Error("not reached");
  };
  const read = createSubscriptionReader({ run: probe, codex: probe, fetch: probe });
  const wrapped = (cli: string) =>
    api({ child: { extends: "parent" }, parent: { extends: cli, command: ["wrapper", cli] } });
  const gateway = captureLaunch({
    env: { OPENAI_BASE_URL: "http://localhost", ANTHROPIC_BASE_URL: "http://localhost" },
  });
  for (const cli of ["codex", "claude"] as const)
    assert.deepEqual(
      await read({
        paseo: wrapped(cli),
        agent: agent("child"),
        source: cli,
        at,
        session: route(gateway),
      }),
      UNBOUND,
    );
  assert.deepEqual(
    await read({
      paseo: wrapped("antigravity"),
      agent: agent("child"),
      source: "antigravity",
      at,
      session: route(gateway),
    }),
    { auth: "subscription", status: "ready" },
  );
  assert.equal(probes, 0);
});

const GATEWAY = "https://gateway.example";
const OPUS = "claude-opus-4-6";
async function claudeHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "resume-gateway-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}
const trust = (provider: string, cli: "claude" | "codex", ...urls: string[]): TrustedGateways => ({
  [provider]: { cli, urls },
});
const openedOn = (url: string | null, env: Record<string, string> = {}) =>
  url === null ? captureLaunch({ env }) : routed(captureLaunch({ env }), routeFingerprint(url));

async function claudeGateway(t: TestContext) {
  const home = await claudeHome(t);
  let probes = 0;
  const read = createSubscriptionReader({
    run: async () => {
      probes++;
      throw new Error("a trusted gateway is not probed as a saved login");
    },
    fetch: async () => {
      probes++;
      throw new Error("a Claude gateway has no usage endpoint");
    },
  });
  const claude = { ...agent("claude", OPUS), cwd: home };
  return {
    home,
    probes: () => probes,
    check: (
      url: string | undefined,
      launch: ReturnType<typeof captureLaunch> | undefined,
      trusted: TrustedGateways | undefined,
      mode: "identity" | "usage" = "usage",
      env: Record<string, string> = {},
      who: PaseoAgent = claude,
    ) =>
      read({
        paseo: api({
          claude: {
            env: {
              CLAUDE_CONFIG_DIR: home,
              ANTHROPIC_AUTH_TOKEN: "fixture-gateway-key",
              ...(url === undefined ? { ANTHROPIC_BASE_URL: "" } : { ANTHROPIC_BASE_URL: url }),
              ...env,
            },
          },
        }),
        agent: { ...who, cwd: home },
        source: "claude",
        at,
        session: route(launch),
        mode,
        trustedGateways: trusted,
      }),
  };
}

test("an opted-in Claude gateway follows its notice, bound to its exact URL and model", async (t) => {
  const g = await claudeGateway(t);
  const trusted = trust("claude", "claude", GATEWAY);
  const check = await g.check(`${GATEWAY}/`, openedOn(GATEWAY), trusted);
  assert.ok(check.identity);
  assert.deepEqual(check, {
    auth: "subscription",
    status: "ready",
    identity: check.identity,
    gateway: check.identity,
  });
  assert.deepEqual(await g.check(GATEWAY, openedOn(GATEWAY), trusted, "identity"), {
    ...check,
    status: "unknown",
  });
  assert.notEqual(
    (
      await g.check(
        GATEWAY,
        openedOn(GATEWAY),
        trusted,
        "usage",
        {},
        agent("claude", "claude-sonnet-4-6"),
      )
    ).identity,
    check.identity,
  );
  const local = "http://127.0.0.1:8080";
  assert.equal(
    (await g.check(`${local}/`, openedOn(local), trust("claude", "claude", local))).auth,
    "subscription",
  );
  assert.equal(g.probes(), 0);
});

test("without trust for this provider and URL a base URL stays API billing", async (t) => {
  const g = await claudeGateway(t);
  for (const trusted of [
    undefined,
    {},
    trust("claude", "claude"),
    trust("claude", "claude", "https://other.example"),
    trust("claude", "claude", `${GATEWAY}/v1`),
    trust("claude-sub", "claude", GATEWAY),
    trust("claude", "codex", GATEWAY),
  ]) {
    assert.deepEqual(
      await g.check(GATEWAY, openedOn(GATEWAY), trusted),
      { auth: "api", status: "unknown" },
      JSON.stringify(trusted),
    );
  }
  const bedrock = createSubscriptionReader({
    run: async () =>
      JSON.stringify({ loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" }),
  });
  assert.equal(
    (
      await bedrock({
        paseo: api({
          claude: {
            env: {
              CLAUDE_CONFIG_DIR: g.home,
              ANTHROPIC_BASE_URL: GATEWAY,
              CLAUDE_CODE_USE_BEDROCK: "1",
            },
          },
        }),
        agent: { ...agent("claude", OPUS), cwd: g.home },
        source: "claude",
        at,
        session: route(openedOn(null)),
        mode: "usage",
        trustedGateways: trust("claude", "claude", GATEWAY),
      })
    ).auth,
    "api",
  );
});

test("a profile built on a trusted Claude provider does not inherit its trust", async (t) => {
  const home = await claudeHome(t);
  const read = createSubscriptionReader();
  const config = api({
    claude: { env: { CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: GATEWAY } },
    "claude-sub": { extends: "claude" },
  });
  const check = (provider: string) =>
    read({
      paseo: config,
      agent: { ...agent(provider, OPUS), cwd: home },
      source: "claude",
      at,
      session: route(openedOn(GATEWAY)),
      mode: "usage",
      trustedGateways: trust("claude", "claude", GATEWAY),
    });
  assert.equal((await check("claude")).status, "ready");
  assert.equal((await check("claude-sub")).auth, "api");
});

test("a Claude session's own base URL decides, never the provider's trusted one", async (t) => {
  const g = await claudeGateway(t);
  const other = "https://session.example";
  const own = (url: string) => openedOn(url, { ANTHROPIC_BASE_URL: url });
  assert.equal(
    (await g.check(GATEWAY, own(other), trust("claude", "claude", GATEWAY))).auth,
    "api",
    "the session goes to an untrusted URL",
  );
  const expected = await g.check(other, openedOn(other), trust("claude", "claude", other));
  assert.deepEqual(
    await g.check(GATEWAY, own(other), trust("claude", "claude", GATEWAY, other)),
    expected,
    "both trusted, only the session's is bound",
  );
  assert.deepEqual(
    await g.check(undefined, own(other), trust("claude", "claude", other)),
    expected,
    "a URL only the session has can be trusted",
  );
  const { fingerprints: _own, ...presence } = openedOn(null, { ANTHROPIC_BASE_URL: other });
  assert.deepEqual(
    await g.check(GATEWAY, presence, trust("claude", "claude", GATEWAY)),
    UNBOUND,
    "a saved session that only recorded having a URL proves nothing",
  );
});

test("a Claude gateway is proven only while the session and the current route agree", async (t) => {
  const g = await claudeGateway(t);
  const next = "https://next.example";
  const trusted = trust("claude", "claude", GATEWAY, next);
  const now = (await g.check(GATEWAY, openedOn(GATEWAY), trusted)).identity;
  assert.deepEqual(
    await g.check(GATEWAY, openedOn(next), trusted),
    { ...UNBOUND, gateway: now },
    "the provider changed under an open session",
  );
  assert.deepEqual(
    await g.check(GATEWAY, openedOn(null), trusted),
    { ...UNBOUND, gateway: now },
    "the session was not seen to use it",
  );
  assert.deepEqual(
    await g.check(GATEWAY, undefined, trusted),
    { ...UNBOUND, gateway: now },
    "no session was seen",
  );
  assert.equal(
    (await g.check(GATEWAY, openedOn("https://untrusted.example"), trusted)).auth,
    "api",
  );
  const gone = await g.check(undefined, openedOn(GATEWAY), trusted, "usage", {
    ANTHROPIC_AUTH_TOKEN: "",
  });
  assert.equal(
    gone.identity,
    undefined,
    "the open session still uses the gateway its provider no longer names",
  );
  assert.ok(gone.gateway && gone.gateway !== now);
  assert.equal(g.probes(), 0);
});

test("a Claude settings file that sends requests elsewhere overrides a trusted environment URL", async (t) => {
  const g = await claudeGateway(t);
  const settings = (value: string) => writeFile(join(g.home, "settings.json"), value);
  const trusted = trust("claude", "claude", GATEWAY);
  await settings(JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://elsewhere.example" } }));
  assert.equal((await g.check(GATEWAY, openedOn(GATEWAY), trusted)).auth, "api");
  await settings("{");
  assert.equal(
    (await g.check(GATEWAY, openedOn(GATEWAY), trusted)).status,
    "ready",
    "Claude passes over a file it cannot parse",
  );
  await settings(JSON.stringify({ env: { ANTHROPIC_BASE_URL: GATEWAY } }));
  assert.equal((await g.check(GATEWAY, openedOn(GATEWAY), trusted)).status, "ready");
  await rm(join(g.home, "settings.json"));
  await mkdir(join(g.home, "settings.json"));
  assert.deepEqual(
    await g.check(GATEWAY, openedOn(GATEWAY), trusted),
    UNBOUND,
    "an unreadable file is not a removed trust",
  );
});

const codexGateway =
  (baseUrl: string, options: { envKey?: string; authMethod?: string | null } = {}) =>
  async () => ({
    account: { account: { type: "chatgpt" } },
    config: {
      config: {
        model_provider: "custom",
        model_providers: {
          custom: { base_url: baseUrl, ...(options.envKey ? { env_key: options.envKey } : {}) },
        },
      },
    },
    authStatus: { authMethod: options.authMethod === undefined ? "chatgpt" : options.authMethod },
  });
const CODEX_LB = "http://codex-lb:2455/backend-api/codex";

test("a trusted Codex gateway reads codex-lb pooled usage with its configured key", async () => {
  const requests: Array<{ url: string; headers: Record<string, string>; redirect?: string }> = [];
  const credits = (
    limit_window: string,
    max_value: number,
    current_value: number,
    reset_at: string,
  ) => ({
    limit_type: "credits",
    limit_window,
    max_value,
    current_value,
    remaining_value: max_value - current_value,
    reset_at,
    model_filter: null,
    source: "aggregate",
  });
  let limits = [
    credits("5h", 450, 56, "2026-12-21T18:40:08Z"),
    credits("7d", 15120, 1739, "2026-12-27T13:55:38Z"),
  ];
  const read = createSubscriptionReader({
    codex: codexGateway(`${CODEX_LB}/`, { envKey: "CODEX_LB_API_KEY" }),
    fetch: async (url, options) => {
      requests.push({
        url: String(url),
        headers: options?.headers as Record<string, string>,
        redirect: options?.redirect,
      });
      return response({ limits, upstream_limits: limits });
    },
  });
  const config = api({
    codex: { env: { CODEX_LB_API_KEY: "fixture-gateway-key" } },
    "codex-sub": { extends: "codex" },
  });
  const check = (
    mode: "identity" | "usage",
    who = agent("codex"),
    trusted: TrustedGateways | undefined = trust("codex", "codex", CODEX_LB),
  ) =>
    read({
      paseo: config,
      agent: who,
      source: "codex",
      at,
      session: opened({ env: {} }),
      mode,
      trustedGateways: trusted,
    });
  const identity = await check("identity");
  assert.ok(identity.identity);
  assert.deepEqual(identity, {
    auth: "subscription",
    status: "unknown",
    identity: identity.identity,
    gateway: identity.identity,
  });
  assert.equal(requests.length, 0, "identity binding must not read gateway usage");
  const ready = await check("usage");
  assert.deepEqual(
    [ready.auth, ready.status, ready.identity, ready.gateway],
    ["subscription", "ready", identity.identity, identity.identity],
  );
  assert.deepEqual(requests, [
    {
      url: "http://codex-lb:2455/v1/usage",
      headers: { Authorization: "Bearer fixture-gateway-key", Accept: "application/json" },
      redirect: "error",
    },
  ]);
  assert.deepEqual(
    ready.windows?.map(({ usedPct, resetAt }) => [usedPct, resetAt]),
    [
      [(56 / 450) * 100, "2026-12-21T18:40:08.000Z"],
      [(1739 / 15120) * 100, "2026-12-27T13:55:38.000Z"],
    ],
  );
  limits = [credits("5h", 450, 450, "2026-12-21T18:40:08Z")];
  assert.equal((await check("usage")).status, "limited");
  assert.notEqual(
    (await check("usage", agent("codex", "another-model"))).identity,
    identity.identity,
  );
  assert.equal(
    (await check("usage", agent("codex-sub"))).auth,
    "api",
    "a profile built on it starts without trust",
  );
});

test("removing trust is API billing whatever login Codex reports, while an unreadable configuration waits", async () => {
  const check = (
    codex: () => Promise<never> | ReturnType<ReturnType<typeof codexGateway>>,
    trusted?: TrustedGateways,
  ) =>
    createSubscriptionReader({ codex })({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: opened({ env: {} }),
      trustedGateways: trusted,
    });
  for (const authMethod of ["chatgpt", "personalAccessToken", null, "something-new"]) {
    const codex = codexGateway("https://gateway.example/api", { authMethod });
    assert.equal(
      (await check(codex, trust("codex", "codex", "https://gateway.example/api"))).status,
      "ready",
      String(authMethod),
    );
    for (const trusted of [
      undefined,
      {},
      trust("codex", "claude", "https://gateway.example/api"),
    ]) {
      assert.deepEqual(
        await check(codex, trusted),
        { auth: "api", status: "unknown" },
        String(authMethod),
      );
    }
  }
  assert.deepEqual(
    await check(async () => {
      throw new Error("no status");
    }, {}),
    UNBOUND,
  );
  assert.deepEqual(
    await check(async () => ({ account: {}, config: {}, authStatus: undefined }) as never, {}),
    UNBOUND,
  );
});

test("a trusted gateway without readable usage or key still follows the notice", async () => {
  let fetches = 0;
  const check = (base: string, envKey: string | undefined, env: Record<string, string>) =>
    createSubscriptionReader({
      codex: codexGateway(base, { envKey }),
      fetch: async () => {
        fetches++;
        return new Response("unavailable", { status: 503 });
      },
    })({
      paseo: api({ codex: { env } }),
      agent: agent("codex"),
      source: "codex",
      at,
      session: opened({ env: {} }),
      trustedGateways: trust("codex", "codex", base),
    });
  for (const [base, envKey, env, expected] of [
    ["https://gateway.example/api", "GATEWAY_KEY", { GATEWAY_KEY: "fixture-key" }, 0],
    [CODEX_LB, undefined, {}, 0],
    [CODEX_LB, "CODEX_LB_API_KEY", {}, 0],
    [CODEX_LB, "CODEX_LB_API_KEY", { CODEX_LB_API_KEY: "fixture-key" }, 1],
  ] as const) {
    fetches = 0;
    const result = await check(base, envKey, env);
    assert.ok(result.identity);
    assert.deepEqual(result, {
      auth: "subscription",
      status: "ready",
      identity: result.identity,
      gateway: result.identity,
    });
    assert.equal(fetches, expected, base);
  }
});

test("a Codex gateway is one base URL under one model provider name", async () => {
  const trusted = trust("codex", "codex", GATEWAY);
  const check = async (provider: string) =>
    (
      await createSubscriptionReader({
        codex: async () => ({
          account: {},
          config: {
            config: {
              model_provider: provider,
              model_providers: { [provider]: { base_url: GATEWAY } },
            },
          },
        }),
      })({
        paseo: api(),
        agent: agent("codex"),
        source: "codex",
        at,
        session: opened({ env: { OPENAI_BASE_URL: "" } }),
        trustedGateways: trusted,
      })
    ).identity;
  assert.ok(await check("one"));
  assert.equal(await check("one"), await check("one"));
  assert.notEqual(await check("one"), await check("two"));
});

test("a Claude session seen opening on a base URL is not a login after its trust and configuration are gone", async () => {
  const read = createSubscriptionReader({
    run: async () => {
      throw new Error("not probed");
    },
  });
  const launch = routed(
    captureLaunch({ env: { ANTHROPIC_BASE_URL: "", ANTHROPIC_AUTH_TOKEN: "" } }),
    routeFingerprint(GATEWAY),
  );
  assert.equal(
    (
      await read({
        paseo: api(),
        agent: agent("claude", OPUS),
        source: "claude",
        at,
        session: route(launch),
      })
    ).auth,
    "api",
  );
});

test("a gateway only Claude's settings files name is not taken for a login by a provider that trusts one", async (t) => {
  const g = await claudeGateway(t);
  await writeFile(
    join(g.home, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: GATEWAY } }),
  );
  const check = await g.check(
    undefined,
    openedOn(null),
    trust("claude", "claude", GATEWAY),
    "usage",
    { ANTHROPIC_AUTH_TOKEN: "" },
  );
  assert.deepEqual([check.auth, check.identity], ["unknown", undefined]);
  assert.equal(
    (
      await g.check(
        undefined,
        openedOn(null),
        trust("claude", "claude", "https://other.example"),
        "usage",
        { ANTHROPIC_AUTH_TOKEN: "" },
      )
    ).auth,
    "api",
  );
  assert.equal(g.probes(), 0);
});

test("a gateway only Claude's settings files name is API billing until it is trusted, even when the opening was missed", async (t) => {
  const g = await claudeGateway(t);
  const check = (launch: ReturnType<typeof captureLaunch> | undefined) =>
    g.check(undefined, launch, undefined, "usage", { ANTHROPIC_AUTH_TOKEN: "" });
  await writeFile(
    join(g.home, "settings.json"),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: GATEWAY } }),
  );
  for (const launch of [undefined, openedOn(null), openedOn(GATEWAY)])
    assert.deepEqual(await check(launch), { auth: "api", status: "unknown" });
  assert.equal(g.probes(), 0);
  await writeFile(join(g.home, "settings.json"), "");
  await check(undefined);
  assert.equal(g.probes(), 1);
});

test("a base URL set for Codex's built-in provider is never a native login, nor a gateway", async () => {
  const check = (config: Record<string, unknown>, trusted?: TrustedGateways) =>
    createSubscriptionReader({
      codex: async () => ({
        account: { account: { type: "chatgpt" } },
        config: { config },
        authStatus: { authMethod: "chatgpt" },
      }),
    })({
      paseo: api(),
      agent: agent("codex"),
      source: "codex",
      at,
      session: opened({ env: { OPENAI_BASE_URL: "" } }),
      trustedGateways: trusted,
    });
  // Codex 0.179.0 reports `openai_base_url` beside the provider, sends requests there, and ignores
  // a `base_url` under `model_providers.openai`.
  const topLevel = { model_provider: "openai", openai_base_url: GATEWAY };
  for (const config of [
    topLevel,
    { openai_base_url: GATEWAY },
    { model_provider: "openai", model_providers: { openai: { base_url: GATEWAY } } },
  ]) {
    for (const trusted of [undefined, trust("codex", "codex", GATEWAY)]) {
      assert.deepEqual(
        await check(config, trusted),
        { auth: "api", status: "unknown" },
        JSON.stringify(config),
      );
    }
  }
});

test("a Codex configuration that leaves its own service in any way is no native login, once a login is reported", async (t) => {
  const launch = await codexLogin(t);
  let fetches = 0;
  const check = (config: Record<string, unknown>, authMethod: string | undefined) =>
    createSubscriptionReader({
      codex: async () => ({
        ...codexStatus,
        config: { config },
        authStatus: authMethod && { authMethod },
      }),
      fetch: () => {
        fetches += 1;
        return response(baseUsage);
      },
    })({ paseo: api(), agent: agent("codex"), source: "codex", at, session: route(launch) });
  const builtin = (fields: Record<string, unknown>) => ({ model_providers: { openai: fields } });
  for (const config of [
    { model_provider: "" },
    { model_provider: 7 },
    builtin({ base_url: { url: GATEWAY } }),
    builtin({ env_key: "KEY" }),
    builtin({ experimental_bearer_token: "fixture" }),
    builtin({ auth: {} }),
    builtin({ requires_openai_auth: false }),
    { model_provider: "pool" },
    { model_provider: "pool", model_providers: { pool: { env_key: "KEY" } } },
  ]) {
    const label = JSON.stringify(config);
    assert.deepEqual(await check(config, undefined), UNBOUND, label);
    assert.deepEqual(await check(config, "chatgpt"), { auth: "api", status: "unknown" }, label);
  }
  assert.equal(fetches, 0, "no usage is read for any of them");
  for (const config of [
    {},
    { model_provider: "openai", model_providers: { pool: { base_url: GATEWAY } } },
    { openai_base_url: 7, chatgpt_base_url: GATEWAY },
  ]) {
    assert.ok((await check(config, "chatgpt")).identity, JSON.stringify(config));
  }
  assert.equal(fetches, 3);
});

const instancePaseo = (
  cli: "claude" | "codex",
  settings: Record<string, unknown>,
  env: Record<string, string> = {},
  status: Record<string, boolean> | null = { oauthToken: true, apiKey: true },
  provider = "work",
  view: { provider?: string; values?: Record<string, unknown> } = {},
) =>
  scriptedPaseo({
    configuration: [
      { config: { providers: { [provider]: { extends: cli, env, instanceSettings: settings } } } },
    ],
    providers: [
      {
        entries: [
          {
            provider: view.provider ?? provider,
            ...(status
              ? { instanceSettings: { values: view.values ?? settings, secretStatus: status } }
              : {}),
          },
        ],
      },
    ],
  });

async function instanceRequest(
  paseo: ReturnType<typeof instancePaseo>,
  cli: "claude" | "codex",
  {
    who = agent("work"),
    env = {},
    trustedGateways = {},
  }: { who?: PaseoAgent; env?: Record<string, string>; trustedGateways?: TrustedGateways } = {},
): Promise<AccountRequest> {
  const { config } = await paseo.configuration();
  const evidence = await readOpenedRoute(
    Promise.resolve({ config, cli, paseo, request: { provider: who.provider, cwd: who.cwd, env } }),
    async () => ({ trustedGateways }),
    async () => ({ config: { model_provider: "openai" } }),
  );
  const launch = { ...captureLaunch({ env }), ...evidence };
  return {
    paseo,
    agent: who,
    source: cli,
    at,
    trustedGateways,
    session: { launch, tokens: captureTokens({ env }) },
  };
}

test("both native login probes and their quota requests use the selected folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "uar-two-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const cli of ["claude", "codex"] as const) {
    for (const name of ["one", "two"]) {
      const dir = join(root, cli + name),
        email = name + "@example.invalid";
      await mkdir(dir);
      await writeFile(
        join(dir, "auth.json"),
        JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: name, access_token: name } }),
      );
      const asked: string[] = [];
      const read = createSubscriptionReader({
        run: async (_bin, _args, { env }) => {
          asked.push(String(env.CLAUDE_CONFIG_DIR));
          return JSON.stringify({
            loggedIn: true,
            authMethod: "claude.ai",
            apiProvider: "firstParty",
            subscriptionType: "max",
            orgId: name,
            email,
          });
        },
        readClaudeCredentials: async (env) => {
          asked.push(String(env.CLAUDE_CONFIG_DIR));
          return { accessToken: name, expiresAt: at.getTime() + 60_000 };
        },
        codex: async (_bin, _args, { env }) => {
          asked.push(String(env.CODEX_HOME));
          return {
            account: { account: { type: "chatgpt", email } },
            authStatus: { authMethod: "chatgpt" },
            config: { config: {} },
          };
        },
        fetch: async (url, init) => {
          asked.push(new Headers(init?.headers).get("authorization") ?? "no bearer");
          if (String(url).endsWith("/profile"))
            return response({ account: { uuid: name, email }, organization: { uuid: name } });
          return response(
            cli === "claude"
              ? { five_hour: { utilization: name === "one" ? 100 : 10, resets_at: until } }
              : {
                  account_id: name,
                  rate_limit: {
                    primary_window: { used_percent: name === "one" ? 100 : 10, reset_at: until },
                  },
                },
          );
        },
      });
      const field = cli === "claude" ? "configDir" : "codexHome";
      const result = await read(
        await instanceRequest(instancePaseo(cli, { [field]: { mode: "custom", path: dir } }), cli),
      );
      assert.equal(result.status, name === "one" ? "limited" : "ready");
      assert.deepEqual(
        asked,
        cli === "claude" ? [dir, dir, "Bearer " + name, "Bearer " + name] : [dir, "Bearer " + name],
      );
    }
  }
});

test("only a positively matched hidden token may supply the notice identity", async (t) => {
  const dir = await claudeHome(t);
  const slot = { credentialSource: "oauth_token", configDir: { mode: "custom", path: dir } };
  let probes = 0;
  const denied = async (): Promise<never> => {
    probes++;
    throw Error("unexpected native transport");
  };
  const read = createSubscriptionReader({
    run: denied,
    codex: denied,
    fetch: denied,
    readClaudeCredentials: denied,
  });
  const p = instancePaseo("claude", slot);
  const req = await instanceRequest(p, "claude");
  const ok = await read(req);
  assert.deepEqual(
    [ok.auth, ok.status, ok.windows, ok.noticeSlot],
    ["subscription", "ready", undefined, true],
  );
  assert.match(ok.identity!, /^[a-f0-9]{64}$/);
  assert.deepEqual(await read({ ...req, mode: "identity" }), { ...ok, status: "unknown" });
  const same = instancePaseo("claude", { ...slot, oauthToken: "ignored-do-not-send" });
  assert.equal((await read({ ...req, paseo: same })).identity, ok.identity);
  for (const change of [
    { session: undefined },
    { session: { ...req.session!, uncertain: true as const } },
    { paseo: instancePaseo("claude", slot, {}, null) },
    { paseo: instancePaseo("claude", slot, {}, { oauthToken: false }) },
    { paseo: instancePaseo("claude", { ...slot, configDir: { mode: "typo" } }) },
    { gatewayContext: { for: "delivery" as const, holds: () => true, identity: undefined } },
    { gatewayContext: { for: "planning" as const, holds: () => true, observed: false } },
  ]) {
    const got = await read({ ...req, ...change });
    assert.deepEqual([got.auth, got.status, got.identity], ["unknown", "unknown", undefined]);
  }
  for (const other of [
    await instanceRequest(
      instancePaseo("claude", { ...slot, configDir: { mode: "custom", path: dir + "-other" } }),
      "claude",
    ),
    await instanceRequest(
      instancePaseo("claude", slot, { CLAUDE_SECURESTORAGE_CONFIG_DIR: dir + "-store" }),
      "claude",
    ),
    await instanceRequest(p, "claude", { who: agent("work", "another-model") }),
    await instanceRequest(
      instancePaseo("claude", slot, {}, { oauthToken: true }, "other"),
      "claude",
      { who: agent("other") },
    ),
  ]) {
    const got = await read(other);
    assert.ok(got.identity);
    assert.notEqual(got.identity, ok.identity);
  }
  const untrusted = await instanceRequest(
    instancePaseo("claude", { ...slot, baseUrl: GATEWAY }),
    "claude",
  );
  assert.equal((await read(untrusted)).auth, "api");
  assert.equal(probes, 0);
  const visible = setupTokenReader(
    () => new Response(JSON.stringify(scopeDenied), { status: 403 }),
  );
  const real = await visible.read(
    await instanceRequest(p, "claude", { env: { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN } }),
  );
  assert.equal(real.status, "ready");
  assert.notEqual(real.identity, ok.identity);
  assert.deepEqual(
    visible.calls.map((call) => call.authorization),
    ["Bearer " + SETUP_TOKEN],
  );
  const oldInput = await instanceRequest(
    instancePaseo("claude", slot, { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN }),
    "claude",
  );
  const changed = await visible.read({
    ...oldInput,
    paseo: instancePaseo("claude", slot, { CLAUDE_CODE_OAUTH_TOKEN: SETUP_TOKEN + "-other" }),
  });
  assert.equal(changed.identity, undefined);
  assert.equal(
    visible.calls.length,
    1,
    "do not verify an old opening with the replacement explicit token",
  );
});

test("direct and trusted stored credentials need a matching public snapshot on each check", async (t) => {
  const dir = await claudeHome(t);
  let probes = 0;
  const denied = async (): Promise<never> => {
    probes++;
    throw Error("unexpected transport");
  };
  const read = createSubscriptionReader({
    run: denied,
    codex: denied,
    fetch: denied,
    readClaudeCredentials: denied,
  });
  for (const [source, baseUrl] of [
    ["oauth_token", ""],
    ["oauth_token", GATEWAY],
    ["api_key", GATEWAY],
  ] as const) {
    const settings = {
      credentialSource: source,
      configDir: { mode: "custom", path: dir },
      baseUrl,
    };
    const bits = { apiKey: true, oauthToken: true };
    const req = await instanceRequest(instancePaseo("claude", settings, {}, bits), "claude", {
      trustedGateways: trust("work", "claude", GATEWAY),
    });
    const bound = await read(req);
    assert.ok(bound.identity);
    assert.equal(bound.status, "ready");
    if (baseUrl) assert.equal(bound.gateway, bound.identity);
    for (const [name, p] of [
      [
        "another provider",
        instancePaseo("claude", settings, {}, bits, "work", { provider: "other" }),
      ],
      [
        "another source",
        instancePaseo("claude", settings, {}, bits, "work", {
          values: { ...settings, credentialSource: "cli_login" },
        }),
      ],
      [
        "another folder",
        instancePaseo("claude", settings, {}, bits, "work", {
          values: { ...settings, configDir: { mode: "custom", path: dir + "-other" } },
        }),
      ],
      [
        "another URL",
        instancePaseo("claude", settings, {}, bits, "work", {
          values: { ...settings, baseUrl: "https://b.example" },
        }),
      ],
      ["no view", instancePaseo("claude", settings, {}, null)],
      [
        "missing selected bit",
        instancePaseo(
          "claude",
          settings,
          {},
          { apiKey: source !== "api_key", oauthToken: source !== "oauth_token" },
        ),
      ],
    ] as const)
      for (const mode of ["identity", "usage"] as const) {
        const got = await read({
          ...req,
          paseo: p,
          mode,
          gatewayContext: {
            for: "delivery",
            identity: bound.identity,
            stopSelection: req.session!.launch!.selection,
            holds: () => true,
          },
        });
        assert.deepEqual(
          [got.auth, got.status, got.identity, got.gateway],
          ["unknown", "unknown", undefined, undefined],
          name,
        );
      }
  }
  assert.equal(probes, 0);
});

test("a trusted URL cannot replace missing, blank or shadowed credential evidence", async (t) => {
  const dir = await claudeHome(t),
    file = join(dir, "settings.json");
  let probes = 0;
  const denied = async (): Promise<never> => {
    probes++;
    throw Error("unexpected transport");
  };
  const read = createSubscriptionReader({
    run: denied,
    codex: denied,
    fetch: denied,
    readClaudeCredentials: denied,
  });
  const trustedGateways = trust("work", "claude", GATEWAY);
  for (const source of ["oauth_token", "api_key"] as const) {
    const key = source === "oauth_token" ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY";
    const settings = {
      credentialSource: source,
      configDir: { mode: "custom", path: dir },
      baseUrl: GATEWAY,
    };
    const emptyFile = () => writeFile(file, "{}");
    await emptyFile();
    const p = instancePaseo("claude", settings);
    const clean = await instanceRequest(p, "claude", { trustedGateways });
    const good = await read(clean);
    assert.equal(good.status, "ready");
    assert.ok(good.identity);
    const deniedInBothModes = async (req: AccountRequest) => {
      assert.equal(req.session?.launch?.route, routeFingerprint(GATEWAY));
      for (const mode of ["identity", "usage"] as const) {
        const got = await read({
          ...req,
          mode,
          gatewayContext: {
            for: "delivery",
            identity: good.identity,
            stopSelection: req.session!.launch!.selection,
            holds: () => true,
          },
        });
        assert.equal(got.auth, "unknown");
        assert.equal(got.identity, undefined);
      }
    };
    for (const shadow of ["", "file-fixture"])
      for (const field of [key, "ANTHROPIC_AUTH_TOKEN"]) {
        await writeFile(file, JSON.stringify({ env: { [field]: shadow } }));
        if (field !== key && !shadow) {
          assert.equal(
            (await read(await instanceRequest(p, "claude", { trustedGateways }))).status,
            "ready",
            "an empty unrelated variable does not erase the selected credential",
          );
        } else {
          await deniedInBothModes(await instanceRequest(p, "claude", { trustedGateways }));
          await deniedInBothModes(clean);
        }
      }
    await emptyFile();
    await deniedInBothModes(
      await instanceRequest(instancePaseo("claude", settings, { [key]: "" }), "claude", {
        trustedGateways,
      }),
    );
    await deniedInBothModes(
      await instanceRequest(p, "claude", { trustedGateways, env: { [key]: "" } }),
    );
    const withOwn = await instanceRequest(p, "claude", {
      trustedGateways,
      env: { [key]: "fixture-override" },
    });
    await deniedInBothModes({
      ...withOwn,
      session: { launch: withOwn.session!.launch, tokens: undefined },
    });
    if (source === "oauth_token") {
      await deniedInBothModes(withOwn);
      await deniedInBothModes(
        await instanceRequest(
          instancePaseo("claude", settings, { ANTHROPIC_API_KEY: "other" }),
          "claude",
          { trustedGateways },
        ),
      );
    } else {
      const ownKey = await instanceRequest(
        instancePaseo("claude", settings, { ANTHROPIC_API_KEY: "other" }, null),
        "claude",
        { trustedGateways },
      );
      assert.equal(
        (await read(ownKey)).status,
        "ready",
        "a known overriding gateway key does not borrow the stored bit",
      );
    }
  }
  assert.equal(probes, 0);
});

test("the API-key selector and base URL take precedence; gateway trust belongs to the Claude provider", async () => {
  let probes = 0;
  const denied = async (): Promise<never> => {
    probes++;
    throw Error("unexpected transport");
  };
  const read = createSubscriptionReader({
    run: denied,
    codex: denied,
    fetch: denied,
    readClaudeCredentials: denied,
  });
  for (const cli of ["claude", "codex"] as const) {
    for (const source of ["api_key", "cli_login"])
      for (const url of [GATEWAY, "https://b.example"]) {
        const p = instancePaseo(cli, { credentialSource: source, baseUrl: GATEWAY });
        const req = await instanceRequest(p, cli, { trustedGateways: trust("work", cli, url) });
        assert.equal(
          (await read(req)).auth,
          cli === "claude" && url === GATEWAY ? "subscription" : "api",
        );
      }
    for (const mode of ["identity", "usage"] as const) {
      const p = instancePaseo(cli, { credentialSource: "api_key" });
      assert.deepEqual(await read({ ...(await instanceRequest(p, cli)), mode }), {
        auth: "api",
        status: "unknown",
      });
    }
  }
  assert.equal(probes, 0);
});

const savedIdentity = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

test("older gateway and typed-slot bindings use their historical identity inputs, not the current reader's answer", async (t) => {
  const dir = resolve(await claudeHome(t));
  let probes = 0;
  const forbidden = async (): Promise<never> => {
    probes++;
    throw Error("unexpected native transport");
  };
  const read = createSubscriptionReader({
    run: forbidden,
    fetch: forbidden,
    readClaudeCredentials: forbidden,
  });
  const routeAtGateway = savedIdentity(
    "usage-auto-resume/token",
    "ANTHROPIC_BASE_URL",
    "https://gateway.example",
  );
  const gatewayIdentity = savedIdentity(
    "trusted-gateway",
    "claude",
    "https://gateway.example",
    "gpt-6-astra",
    null,
  );
  const legacyLaunch = (url: string) => ({
    env: {},
    authEnv: {},
    cli: "claude" as const,
    ...(url ? { route: routeAtGateway } : {}),
  });
  const deliver = (identity: string | undefined) => ({
    for: "delivery" as const,
    identity,
    holds: () => true,
  });

  // A released ordinary Claude gateway still accepts the exact endpoint identity saved by that version.
  const ordinary: AccountRequest = {
    paseo: api({
      work: {
        extends: "claude",
        env: {
          CLAUDE_CONFIG_DIR: dir,
          ANTHROPIC_BASE_URL: GATEWAY,
          ANTHROPIC_AUTH_TOKEN: "fixture",
          CLAUDE_CODE_USE_BEDROCK: "0",
          CLAUDE_CODE_USE_VERTEX: "0",
          CLAUDE_CODE_USE_FOUNDRY: "0",
        },
      },
    }),
    agent: agent("work"),
    source: "claude",
    at,
    trustedGateways: trust("work", "claude", GATEWAY),
    session: route(legacyLaunch(GATEWAY)),
  };
  const existing = await read({ ...ordinary, gatewayContext: deliver(gatewayIdentity) });
  assert.deepEqual(existing, {
    auth: "subscription",
    status: "ready",
    identity: gatewayIdentity,
    gateway: gatewayIdentity,
  });
  assert.deepEqual(
    await read({ ...ordinary, mode: "identity", gatewayContext: deliver(gatewayIdentity) }),
    { ...existing, status: "unknown" },
  );

  // Derive the saved slot and its gateway wrapper without asking the reader for either identity.
  for (const url of ["", GATEWAY]) {
    const settings = {
      credentialSource: "oauth_token",
      configDir: { mode: "custom", path: dir },
      baseUrl: url,
    };
    const p = instancePaseo("claude", settings);
    const urlDigest = url ? routeAtGateway : null;
    const slot = savedIdentity(
      "paseo/claude/oauth-slot/v1",
      "work",
      "gpt-6-astra",
      dir,
      dir,
      null,
      dir,
      dir,
      urlDigest,
      urlDigest,
    );
    const expected = url ? savedIdentity("paseo-oauth-gateway", slot, gatewayIdentity) : slot;
    const expectedSelection = savedIdentity(
      "paseo/selected-account/v1",
      "work",
      "claude",
      "claude",
      "oauth_token",
      dir,
      urlDigest,
      null,
      dir,
      null,
      dir,
      dir,
      urlDigest,
      "stored-token",
    );
    const req = await instanceRequest(p, "claude", {
      trustedGateways: trust("work", "claude", GATEWAY),
    });
    assert.equal(req.session?.launch?.selection, expectedSelection);
    const fresh = await read(req);
    assert.equal(fresh.identity, expected);
    assert.equal(fresh.status, "ready");
    assert.equal(fresh.gateway, url ? expected : undefined);

    // Supply the historical binding *before* calling the reader. There is no selection in this legacy row.
    const old: AccountRequest = { ...req, session: route(legacyLaunch(url)) };
    assert.deepEqual(await read({ ...old, gatewayContext: deliver(undefined) }), {
      auth: "unknown",
      status: "unknown",
    });
    const bound = await read({ ...old, gatewayContext: deliver(expected) });
    assert.deepEqual([bound.identity, bound.status], [expected, "ready"]);
    const identity = await read({ ...old, mode: "identity", gatewayContext: deliver(expected) });
    assert.deepEqual(
      [identity.identity, identity.auth, identity.status],
      [expected, "subscription", "unknown"],
    );

    // Delivery needs the actual differing binding to cancel; an empty unknown result would only wait.
    const endpoint = await read({ ...old, gatewayContext: deliver(gatewayIdentity) });
    assert.equal(endpoint.auth, "subscription");
    assert.equal(endpoint.status, "unknown");
    assert.equal(endpoint.identity, expected);
    assert.equal(endpoint.gateway, url ? expected : undefined);
  }

  // Using a typed API key behind a trusted route does not make an older endpoint-only hash account evidence.
  const key = instancePaseo("claude", {
    credentialSource: "api_key",
    configDir: { mode: "custom", path: dir },
    baseUrl: GATEWAY,
  });
  const keyReq: AccountRequest = { ...ordinary, paseo: key };
  assert.deepEqual(await read({ ...keyReq, gatewayContext: deliver(gatewayIdentity) }), {
    auth: "unknown",
    status: "unknown",
  });
  assert.deepEqual(await read({ ...keyReq, gatewayContext: deliver(undefined) }), {
    auth: "unknown",
    status: "unknown",
  });
  assert.equal(probes, 0);
});

test("the earlier Codex gateway provider-name and endpoint binding still verify", async () => {
  const endpoint = "https://gateway.example",
    name = "custom";
  const urlHash = savedIdentity("usage-auto-resume/token", "ANTHROPIC_BASE_URL", endpoint);
  const nameHash = savedIdentity("usage-auto-resume/token", "CODEX_PROVIDER", name);
  const expected = savedIdentity("trusted-gateway", "codex", endpoint, "gpt-6-astra", name);
  let nativeReads = 0,
    http = 0;
  const snapshot = codexGateway(endpoint);
  const read = createSubscriptionReader({
    codex: async () => {
      nativeReads++;
      return snapshot();
    },
    fetch: async () => {
      http++;
      throw Error("this gateway has no pooled usage key");
    },
  });
  const req: AccountRequest = {
    paseo: api({
      work: { extends: "codex", env: { OPENAI_BASE_URL: "", CODEX_ACCESS_TOKEN: "" } },
    }),
    agent: agent("work"),
    source: "codex",
    at,
    trustedGateways: trust("work", "codex", endpoint),
    session: route({ env: {}, authEnv: {}, cli: "codex", route: urlHash + ":" + nameHash }),
    gatewayContext: { for: "delivery", identity: expected, holds: () => true },
  };
  assert.deepEqual(await read({ ...req, mode: "identity" }), {
    auth: "subscription",
    status: "unknown",
    identity: expected,
    gateway: expected,
  });
  assert.deepEqual(await read(req), {
    auth: "subscription",
    status: "ready",
    identity: expected,
    gateway: expected,
  });
  assert.deepEqual([nativeReads, http], [2, 0]);
});

test("older native login rows verify independently supplied released account identities", async (t) => {
  const dir = resolve(await claudeHome(t));
  await writeFile(
    join(dir, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { account_id: "legacy-seat", access_token: "fixture" },
    }),
  );
  const email = "legacy@example.invalid";
  const read = createSubscriptionReader({
    run: async () =>
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "max",
        orgId: "legacy-org",
        email,
      }),
    readClaudeCredentials: async () => ({
      accessToken: "fixture",
      expiresAt: at.getTime() + 60_000,
    }),
    codex: async () => ({
      home: dir,
      account: { account: { type: "chatgpt", email } },
      config: { config: {} },
      authStatus: { authMethod: "chatgpt" },
    }),
    fetch: async (url) =>
      response(
        String(url).endsWith("/profile")
          ? { account: { uuid: "legacy-account", email }, organization: { uuid: "legacy-org" } }
          : String(url).includes("anthropic")
            ? { five_hour: { utilization: 100, resets_at: until } }
            : {
                account_id: "legacy-seat",
                rate_limit: { primary_window: { used_percent: 100, reset_at: until } },
              },
      ),
  });
  for (const cli of ["claude", "codex"] as const) {
    const field = cli === "claude" ? "configDir" : "codexHome";
    const p = instancePaseo(cli, {
      credentialSource: "cli_login",
      [field]: { mode: "custom", path: dir },
    });
    const expected =
      cli === "claude"
        ? savedIdentity("claude", "legacy-account", "legacy-org", "gpt-6-astra")
        : savedIdentity("codex", "legacy-seat", "gpt-6-astra");
    const expectedSelection =
      cli === "claude"
        ? savedIdentity(
            "paseo/selected-account/v1",
            "work",
            "claude",
            "claude",
            "cli_login",
            dir,
            null,
            null,
            dir,
            null,
            dir,
            dir,
            null,
            "native",
          )
        : savedIdentity(
            "paseo/selected-account/v1",
            "work",
            "codex",
            "codex",
            "cli_login",
            dir,
            null,
            null,
            dir,
            dir,
            false,
          );
    const observed = await instanceRequest(p, cli);
    assert.equal(observed.session?.launch?.selection, expectedSelection);
    const req: AccountRequest = {
      paseo: p,
      source: cli,
      at,
      agent: agent("work"),
      session: route({ env: {}, authEnv: {}, cli }),
    };
    const deliver = (identity: string | undefined) => ({
      for: "delivery" as const,
      identity,
      holds: () => true,
    });
    const blank = await read({ ...req, gatewayContext: deliver(undefined) });
    assert.deepEqual(
      [blank.auth, blank.status, blank.identity, blank.stopSelection],
      ["subscription", "limited", expected, undefined],
    );
    const bound = await read({ ...req, gatewayContext: deliver(expected) });
    assert.deepEqual(bound, blank);
    assert.deepEqual(await read({ ...req, mode: "identity", gatewayContext: deliver(expected) }), {
      auth: "subscription",
      status: "unknown",
      identity: expected,
    });
  }
});

test("an added account's explicit Codex token rotation cannot replace its visible selection even on the same seat", async (t) => {
  const dir = await claudeHome(t);
  const { read, envs } = accessTokenReader(() => ({}));
  const settings = { credentialSource: "cli_login", codexHome: { mode: "custom", path: dir } };
  const original = instancePaseo("codex", settings, { CODEX_ACCESS_TOKEN: ACCESS_TOKEN });
  const changed = instancePaseo("codex", settings, {
    CODEX_ACCESS_TOKEN: "at-fixture-rotated-token",
  });
  const first = await instanceRequest(original, "codex");
  const expected = savedIdentity("codex", "workspace-a", "user-a", "gpt-6-astra");
  assert.equal((await read(first)).identity, expected);
  const got = await read({ ...first, paseo: changed });
  assert.deepEqual([got.auth, got.identity, got.selectionChanged], ["unknown", undefined, true]);
  assert.equal(envs.length, 1, "the replacement token must not verify the old opening");
  const fresh = await instanceRequest(changed, "codex");
  assert.equal(
    (await read(fresh)).identity,
    expected,
    "the seat did not change; the selection did",
  );
  assert.notEqual(first.session?.launch?.selection, fresh.session?.launch?.selection);
});
