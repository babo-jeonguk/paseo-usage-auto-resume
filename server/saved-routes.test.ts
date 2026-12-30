import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, type TrustedGateways } from "../shared/settings";
import type { ResumeJob } from "./reservations/reservation-row";
import { ended, failed, PROMPTED, STOPPED, world } from "./test-flows";
import { managedSettings } from "./accounts/test-home";

// Reservations saved by earlier versions hold these same texts and are compared with them, so each is written out as
// saved, never computed: a changed one would cancel or strand every reservation waiting on a gateway.

const A = "https://a.example/v1",
  OTHER = "https://b.example",
  LB = "https://lb.example/backend-api/codex";
const NAMED = {
  a: "19d2f5e0b36edb3224bb36bc8d8cbb0174beab5c3c883f9d56752abc2717727b",
  lb: "fe53e1e51cc1c5a0d1d7a80540619cc399228b684ef41e548bd1ae273c75e7f7",
  none: "2dfd2d52735b1678a87a74efd47bc8dd478f3e7abe11e307e7283bc4d6fdcca7",
};
const CLAUDE_A = "cc077e12bb45a2720a7cc81157663c1fe38ea47ca35a729753fa938d8f0e5478";
const POOL_A = "a2fe4f6fbdec417a01b755385be10957eaf4ed59bed698c336e040ee066fdd5f";
const SPARE_A = "081234cf31b05c12950d402637a9b5882c2b99dc69d90ca3628d513701205fea";
const LB_LB = "7de1c3313f023dcf6483d74c708c8629916bbcc9557e7a21f6cf9ee156ae810e";
const POOL = "bc536059e567e32763fed9d34c36481af0d8d08c5ecf1f80dd7b84590b3d860a";

const custom = (name: string, url?: string) => ({
  model_provider: name,
  model_providers: { [name]: { ...(url ? { base_url: url } : {}), env_key: "KEY" } },
});
type Env = Record<string, string>;
interface Opened {
  profile?: string;
  provider?: Env;
  session?: Env;
  files?: { user?: Env; project?: Env; managed?: Env };
  codex?: Record<string, unknown>;
}
const CASES: Array<
  [
    name: string,
    cli: "claude" | "codex",
    opened: Opened,
    route: string | undefined,
    bound: { url: string; identity: string } | null,
  ]
> = [
  ["a login", "claude", {}, undefined, null],
  [
    "the provider's environment",
    "claude",
    { provider: { ANTHROPIC_BASE_URL: `${A}/` } },
    NAMED.a,
    { url: NAMED.a, identity: CLAUDE_A },
  ],
  [
    "the session's own environment",
    "claude",
    { provider: { ANTHROPIC_BASE_URL: OTHER }, session: { ANTHROPIC_BASE_URL: A } },
    NAMED.a,
    { url: NAMED.a, identity: CLAUDE_A },
  ],
  [
    "a profile",
    "claude",
    { profile: "work", provider: { ANTHROPIC_BASE_URL: A } },
    NAMED.a,
    { url: NAMED.a, identity: CLAUDE_A },
  ],
  [
    "the user's settings file",
    "claude",
    { files: { user: { ANTHROPIC_BASE_URL: A } } },
    NAMED.a,
    { url: NAMED.a, identity: CLAUDE_A },
  ],
  [
    "the project's settings file",
    "claude",
    { files: { project: { ANTHROPIC_BASE_URL: A } } },
    NAMED.a,
    { url: NAMED.a, identity: CLAUDE_A },
  ],
  [
    "the managed settings file",
    "claude",
    { provider: { ANTHROPIC_BASE_URL: OTHER }, files: { managed: { ANTHROPIC_BASE_URL: A } } },
    NAMED.a,
    { url: NAMED.a, identity: CLAUDE_A },
  ],
  [
    "a cloud provider",
    "claude",
    { provider: { ANTHROPIC_BASE_URL: A, CLAUDE_CODE_USE_BEDROCK: "1" } },
    undefined,
    null,
  ],
  [
    "a URL that can never be trusted",
    "claude",
    { provider: { ANTHROPIC_BASE_URL: "https://user:private@a.example" } },
    NAMED.none,
    null,
  ],
  ["its own service", "codex", {}, "native", null],
  [
    "another base URL for its own service",
    "codex",
    { codex: { openai_base_url: A } },
    `${NAMED.a}:b0d1ba25ac7d83c2d2d6655b1ffa942919cdfc10c0e826c7b85d63945dd1a727`,
    null,
  ],
  [
    "the environment's base URL",
    "codex",
    { provider: { OPENAI_BASE_URL: A } },
    `${NAMED.a}:05c3f0028f439413601365a07eccbaca54e5fcfab30b2725c2afdcd765164141`,
    null,
  ],
  [
    "a custom model provider",
    "codex",
    { codex: custom("pool", `${A}/`) },
    `${NAMED.a}:${POOL}`,
    { url: NAMED.a, identity: POOL_A },
  ],
  [
    "another one at the same address",
    "codex",
    { codex: custom("spare", A) },
    `${NAMED.a}:6a4d7f6ee735967d4604dd9696a241c3e1cf99f591141e3f1872051c31f47014`,
    { url: NAMED.a, identity: SPARE_A },
  ],
  ["one without an address", "codex", { codex: custom("pool") }, `${NAMED.none}:${POOL}`, null],
  [
    "a profile",
    "codex",
    { profile: "work", codex: custom("pool", A) },
    `${NAMED.a}:${POOL}`,
    { url: NAMED.a, identity: POOL_A },
  ],
  [
    "codex-lb",
    "codex",
    { codex: custom("lb", LB) },
    `${NAMED.lb}:e3699c15bac0be957a33629583dbb43d68cb6d3a3c985428c07cc244ce16d650`,
    { url: NAMED.lb, identity: LB_LB },
  ],
];

for (const [
  name,
  cli,
  { profile, provider: env = {}, session = {}, files = {}, codex = {} },
  route,
  bound,
] of CASES) {
  test(`${cli} on ${name}: a reservation holds the route and the gateway as earlier versions wrote them`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "saved-routes-"));
    t.after(() =>
      Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(managedSettings, { force: true }),
      ]),
    );
    const cwd = join(root, "repo"),
      home = join(root, "config");
    const paths = {
      user: join(home, "settings.json"),
      project: join(cwd, ".claude", "settings.json"),
      managed: managedSettings,
    };
    for (const [whose, variables] of Object.entries(files)) {
      const path = paths[whose as keyof typeof paths];
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify({ env: variables }));
    }
    const provider = profile ?? cli;
    const trustedGateways: TrustedGateways = { [provider]: { cli, urls: [A, LB] } };
    const waiting: ResumeJob = {
      id: "r1",
      agentId: "a1",
      provider,
      resetAt: null,
      dueAt: "2026-10-06T09:00:00.000Z",
      baseline: PROMPTED,
      stoppedAt: STOPPED,
      attempts: 0,
      retries: 0,
      state: "pending",
      enabled: true,
      launch: { env: {}, authEnv: {} },
    };
    const w = await world(t, {
      agents: { a1: { provider, model: "m1", cwd } },
      settings: { ...DEFAULT_PROVIDER_SETTINGS, trustedGateways },
      rows: bound ? [] : [waiting],
      providers: {
        [provider]: {
          ...(profile ? { extends: cli } : {}),
          env: { CLAUDE_CONFIG_DIR: home, ...env },
        },
      },
      codexConfig: codex,
      codexAnswers: true,
    });
    await w.resumer.rememberSession(
      { agentId: "a1", provider, purpose: "interactive", cwd, env: session },
      w.host(),
    );
    if (bound) {
      const notice =
        cli === "claude"
          ? "You've hit your limit · resets 3pm (Asia/Seoul)"
          : "You've hit your usage limit. Try again in 2 hours.";
      await w.resumer.onTurnEnded(ended("a1", provider, failed(notice)), w.host());
    }
    const [row] = await w.rows();
    assert.deepEqual(
      { route: row!.launch?.route, url: row!.gatewayUrl, identity: row!.identity },
      { route, url: bound?.url, identity: bound?.identity },
    );
  });
}
