import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TrustedGateways } from "../../shared/settings";
import { readOpenedRoute } from "./opened-route";
import { nowhere } from "./test-home";

// What a session's opening saves of its route, and what is read to tell it. The texts are written out
// as reservations hold them.

const A = "https://a.example", B = "https://b.example";
const AT_A = "5224b8d23cc5bb9b85488acd4a74c927d6608ec0af7a8ca25a306e9c995dcee5";
const AT_B = "b9b554a1a63bdbba0b4fb46444c5124ecf8e49611e1c2e816e687a90515e3e9a";
/** Every base URL that can never be trusted, such as one with a credential, which leaves nothing of itself. */
const UNTRUSTABLE = "2dfd2d52735b1678a87a74efd47bc8dd478f3e7abe11e307e7283bc4d6fdcca7";
const POOL = "bc536059e567e32763fed9d34c36481af0d8d08c5ecf1f80dd7b84590b3d860a";
const FROM_ENVIRONMENT = "05c3f0028f439413601365a07eccbaca54e5fcfab30b2725c2afdcd765164141";

type Env = Record<string, string>;
type Opening = NonNullable<Awaited<Parameters<typeof readOpenedRoute>[0]>>;
const opening = (cli: Opening["cli"], provider: { env?: Env; command?: string[] } = {}, session: Env = {}, cwd = nowhere): Opening =>
  ({ cli, config: { providers: { work: provider } }, request: { provider: "work", cwd, env: session } });
const trusts = (trustedGateways: TrustedGateways) => ({ trustedGateways });
const TRUSTING = trusts({ work: { cli: "codex", urls: [A] } });
const CUSTOM = { config: { model_provider: "pool", model_providers: { pool: { base_url: A } } } };
/** Answers with `value`, or fails with it when it is an error. */
const answers = async (value: unknown) => { if (value instanceof Error) throw value; return value as never; };

/** What the opening tells, or the error it ends with, and what it asked for on the way. */
async function told(reading: Opening | undefined | Error, settings: unknown = null, codex: unknown = {}) {
  const asked: string[] = [];
  const route = await readOpenedRoute(
    answers(reading),
    () => { asked.push("settings"); return answers(settings); },
    (command, args, { cwd }) => { asked.push(["codex", command, ...args, cwd].join(" ")); return answers(codex); },
  ).catch((error: unknown) => error);
  return { route, asked };
}

/** A Claude configuration folder whose settings file has this `env`, or cannot be read. */
async function claudeHome(root: string, env: Env | "unreadable"): Promise<Env> {
  const home = await mkdtemp(join(root, "claude-"));
  const file = join(home, "settings.json");
  if (env === "unreadable") await mkdir(file); else await writeFile(file, JSON.stringify({ env }));
  return { CLAUDE_CONFIG_DIR: home };
}

test("a Claude session opens on its settings files' base URL, else its own, its provider's or the daemon's", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opened-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cases: Array<[name: string, provider: Env, session: Env, route: string | undefined]> = [
    ["none", { ANTHROPIC_BASE_URL: "" }, {}, undefined],
    ["the provider's", { ANTHROPIC_BASE_URL: `${A}/` }, {}, AT_A],
    ["its own", {}, { ANTHROPIC_BASE_URL: B }, AT_B],
    ["both", { ANTHROPIC_BASE_URL: A }, { ANTHROPIC_BASE_URL: B }, AT_B],
    ["a settings file's too", { ...await claudeHome(root, { ANTHROPIC_BASE_URL: A }), ANTHROPIC_BASE_URL: B }, { ANTHROPIC_BASE_URL: B }, AT_A],
    ["one with a login", {}, { ANTHROPIC_BASE_URL: "https://user:private@a.example" }, UNTRUSTABLE],
    ["one with a key", {}, { ANTHROPIC_BASE_URL: "https://b.example/?key=private" }, UNTRUSTABLE],
  ];
  for (const [name, provider, session, route] of cases) {
    assert.deepEqual(await told(opening("claude", { env: provider }, session)), { route, asked: [] }, name);
  }
  const daemon = process.env.ANTHROPIC_BASE_URL;
  t.after(() => { if (daemon === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = daemon; });
  process.env.ANTHROPIC_BASE_URL = A;
  assert.equal((await told(opening("claude"))).route, AT_A, "the daemon's, when neither has one");
  assert.equal((await told(opening("claude", { env: { ANTHROPIC_BASE_URL: B } }))).route, AT_B, "and the provider's before it");
  const project = join(root, "repo");
  await mkdir(join(project, ".claude"), { recursive: true });
  await writeFile(join(project, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: A } }));
  assert.equal((await told(opening("claude", { env: { ANTHROPIC_BASE_URL: B } }, {}, project))).route, AT_A, "the project it opens in");
});

test("a Codex session's trust is read first, and Codex asked only when nothing before that tells the route", async () => {
  const base = { OPENAI_BASE_URL: `${A}/` };
  const cases: Array<[name: string, opening: Opening, settings: unknown, codex: unknown, route: string, asked: string[]]> = [
    ["unreadable trust", opening("codex", { env: base }), null, CUSTOM, "unread", ["settings"]],
    ["a base URL in the environment", opening("codex", {}, base), trusts({}), CUSTOM, `${AT_A}:${FROM_ENVIRONMENT}`, ["settings"]],
    ["no trusted gateway", opening("codex"), trusts({ other: { cli: "codex", urls: [A] } }), CUSTOM, "unchecked", ["settings"]],
    ["one trusted for the other CLI", opening("codex"), trusts({ work: { cli: "claude", urls: [A] } }), CUSTOM, "unchecked", ["settings"]],
    ["a command with arguments", opening("codex", { command: ["codex", "--profile", "x"] }), TRUSTING, CUSTOM, "unread", ["settings"]],
    ["no configuration reported", opening("codex"), TRUSTING, {}, "unread", ["settings", `codex codex ${nowhere}`]],
    ["its own service", opening("codex"), TRUSTING, { config: {} }, "native", ["settings", `codex codex ${nowhere}`]],
    ["a custom model provider", opening("codex", { command: ["my-codex"] }), TRUSTING, CUSTOM, `${AT_A}:${POOL}`, ["settings", `codex my-codex ${nowhere}`]],
  ];
  for (const [name, session, settings, codex, route, asked] of cases) assert.deepEqual(await told(session, settings, codex), { route, asked }, name);
});

test("an opening without a route, one that names no CLI yet and one that fails are told apart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "opened-route-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Would name a route, or fail, if its settings files were read.
  const env = { ...await claudeHome(root, "unreadable"), ANTHROPIC_BASE_URL: A, OPENAI_BASE_URL: A };
  assert.deepEqual(await told(undefined, TRUSTING, CUSTOM), { route: undefined, asked: [] }, "nothing read for it");
  for (const cli of ["antigravity", "opencode"] as const) {
    assert.deepEqual(await told(opening(cli, { env }), TRUSTING, CUSTOM), { route: undefined, asked: [] }, cli);
  }
  assert.deepEqual(await told(opening(undefined, { env }), TRUSTING, CUSTOM), { route: "unread", asked: [] }, "no CLI");
  const failure = new Error("cannot be read");
  assert.deepEqual(await told(failure, TRUSTING, CUSTOM), { route: failure, asked: [] }, "the configuration");
  assert.deepEqual(await told(opening("codex"), failure, CUSTOM), { route: failure, asked: ["settings"] }, "the trust");
  assert.deepEqual(await told(opening("codex"), TRUSTING, failure), { route: failure, asked: ["settings", `codex codex ${nowhere}`] }, "Codex");
  const claude = await told(opening("claude", { env }), TRUSTING, CUSTOM);
  assert.ok(claude.route instanceof Error, "a settings file of Claude's");
  assert.deepEqual(claude.asked, []);
});
