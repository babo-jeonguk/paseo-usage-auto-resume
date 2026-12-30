import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaseoBinder, type RawPaseo } from "./paseo/paseo-adapter";
import type { PaseoAgent } from "./paseo/paseo-types";
import { captureLaunch } from "./session/session-launch";
import { createSubscriptionReader } from "./accounts/subscription";
import { createClaudeCredentialReader } from "./accounts/claude-credentials";
import { createResumer } from "./resumer";
import { createJobStore } from "./reservations/store";
import { nowhere } from "./accounts/test-home";
import { scriptedPaseo } from "./paseo/test-paseo";

const NOW = new Date("2026-10-20T00:00:00Z");
const authEnv = Object.fromEntries(
  [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
  ].map((key) => [key, ""]),
);
const api = {
  config: { get: async () => ({ config: { providers: { claude: { env: authEnv } } } }) },
  workspaces: { ref: () => ({ refresh: async () => null }) },
} as unknown as RawPaseo;
const paseo = createPaseoBinder()(api);
const timelineOf = (notice: string) => ({
  refetch: async () => ({
    error: null,
    entries: [{ item: { type: "assistant_message", text: notice }, seqStart: 0 }],
  }),
});
const agent = {
  id: "fixture-agent",
  provider: "claude",
  cwd: nowhere,
  model: "claude-opus-4-6",
} as PaseoAgent;

test("session storage overrides, including an empty value, persist without credential values", () => {
  const saved = captureLaunch({
    env: {
      USER: "fixture-user",
      CLAUDE_CONFIG_DIR: "/tmp/team",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "",
      ACCESS_TOKEN: "fixture-secret",
    },
  });
  assert.deepEqual(saved.env, {
    USER: "fixture-user",
    CLAUDE_CONFIG_DIR: "/tmp/team",
    CLAUDE_SECURESTORAGE_CONFIG_DIR: "",
  });
  assert.doesNotMatch(JSON.stringify(saved), /fixture-secret/);
});

for (const failure of ["locked", "malformed", "expired", "missing-expiry", "wrong-profile"]) {
  test(`macOS Keychain ${failure}: no usage request or automatic continue`, async (t) => {
    const home = await mkdtemp(join(tmpdir(), "claude-keychain-failure-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    let requests = 0;
    const read = createSubscriptionReader({
      readClaudeCredentials: createClaudeCredentialReader({
        platform: "darwin",
        readFile: async () => {
          throw new Error("no same-profile fallback");
        },
        runSecurity: async () => {
          if (failure === "locked") throw new Error(failure);
          if (failure === "malformed") return "not-json";
          return JSON.stringify({
            claudeAiOauth: {
              accessToken: "fixture-token",
              ...(failure === "missing-expiry"
                ? {}
                : { expiresAt: failure === "expired" ? 1 : NOW.getTime() + 3_600_000 }),
            },
          });
        },
      }),
      run: async () =>
        JSON.stringify({
          loggedIn: true,
          authMethod: "claude.ai",
          apiProvider: "firstParty",
          subscriptionType: "team",
          orgId: "fixture-org",
          email: "fixture@example.invalid",
        }),
      fetch: async (url) => {
        requests++;
        assert.ok(String(url).endsWith("/profile"), "must not fetch usage for a different profile");
        return Response.json({
          account: { uuid: "other-account", email: "other@example.invalid" },
          organization: { uuid: "other-org" },
        });
      },
    });
    const result = await read({ paseo, agent, source: "claude", at: NOW });
    assert.equal(result.auth, "unknown");
    assert.equal(result.status, "unknown");
    assert.equal(requests, failure === "wrong-profile" ? 1 : 0);
    let clock = NOW.getTime();
    const sent: string[] = [];
    const nativeAgent = {
      ...agent,
      status: "idle",
      lastUserMessageAt: null,
      pendingPermissions: [],
      activeTurn: null,
      attentionReason: null,
      archivedAt: null,
    };
    const host = createPaseoBinder()({
      ...api,
      agents: {
        list: async () => ({ entries: [] }),
        ref: () => ({
          refresh: async () => ({ agent: nativeAgent, project: null }),
          send: async (text: string) => {
            sent.push(text);
          },
          timeline: timelineOf("You've hit your limit. Resets in 1 hour."),
        }),
      },
    } as unknown as RawPaseo);
    const store = createJobStore(join(home, "jobs.json"));
    const resumer = createResumer({ store, now: () => new Date(clock), readSubscription: read });
    await resumer.onTurnEnded(
      {
        agent: {
          id: agent.id,
          provider: "claude",
          workspaceId: null,
          parentAgentId: null,
          cwd: nowhere,
          title: null,
          metadata: {},
          background: false,
        },
        turnId: "fixture-turn",
        outcome: { kind: "completed" },
      },
      host,
    );
    clock += 62 * 60_000;
    await resumer.attach(host);
    assert.deepEqual(sent, []);
    assert.equal((await store.list())[0]?.waiting, "auth");
  });
}

test("macOS: a locked Keychain can use the matching profile's fallback file", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "claude-file-fallback-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, ".credentials.json");
  const saved = JSON.stringify({
    claudeAiOauth: { accessToken: "fallback-fixture", expiresAt: NOW.getTime() + 3_600_000 },
  });
  await writeFile(file, saved);
  const read = createSubscriptionReader({
    readClaudeCredentials: createClaudeCredentialReader({
      platform: "darwin",
      runSecurity: async () => {
        throw new Error("locked");
      },
    }),
    run: async () =>
      JSON.stringify({
        loggedIn: true,
        authMethod: "claude.ai",
        apiProvider: "firstParty",
        subscriptionType: "team",
        orgId: "fixture-org",
        email: "fixture@example.invalid",
      }),
    fetch: async (url, options) => {
      assert.equal(
        (options?.headers as Record<string, string>).Authorization,
        "Bearer fallback-fixture",
      );
      return Response.json(
        String(url).endsWith("/profile")
          ? {
              account: { uuid: "fixture-account", email: "fixture@example.invalid" },
              organization: { uuid: "fixture-org" },
            }
          : { five_hour: { utilization: 10 } },
      );
    },
  });
  const selected = scriptedPaseo({
    configuration: [
      {
        config: {
          providers: {
            claude: {
              env: { ...authEnv, CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home },
            },
          },
        },
      },
    ],
  });
  assert.equal((await read({ paseo: selected, agent, source: "claude", at: NOW })).status, "ready");
  assert.equal(await readFile(file, "utf8"), saved);
});
