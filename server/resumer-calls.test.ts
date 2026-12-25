import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, type ProviderSettings } from "../shared/settings";
import type { ResumeJob } from "./reservations/reservation-row";
import { routeFingerprint } from "./session/session-launch";
import { ended, failed, NOW, PROMPTED, STOPPED, world, type Flow, type World } from "./test-flows";
import { trustedGatewayIdentity } from "./accounts/trusted-gateway";

// Whole flows against Paseo's own API: every call they make on it, in one order with the settings,
// the stored rows and the account checks. A read that is added, dropped or moved can let a continue
// go twice or to the wrong conversation, so each trace is compared whole.

const LIMIT = "You've hit your usage limit. Try again in 2 hours.";
const NO_RESET = "You've hit your usage limit.";
const GATEWAY = "https://gateway.example/v1";

type Given = Partial<World> & { rows?: ResumeJob[] };
const settings = (fields: Partial<ProviderSettings>): ProviderSettings => ({ ...DEFAULT_PROVIDER_SETTINGS, ...fields });
const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1", agentId: "a1", provider: "codex", resetAt: null, dueAt: NOW.toISOString(), baseline: PROMPTED,
  stoppedAt: STOPPED, attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const says = (text: string): AgentTimelineItem[] => [{ type: "user_message", text: "Go" }, { type: "assistant_message", text }];

const ROUTE = routeFingerprint(GATEWAY);
/** A due reservation on a trusted gateway: the longest way to a send, for the tick and Resume now alike. */
const ON_GATEWAY: Given = {
  agents: { a1: { provider: "claude", model: "m" } }, providers: { claude: { env: { ANTHROPIC_BASE_URL: GATEWAY } } },
  settings: settings({ trustedGateways: { claude: { cli: "claude", urls: [GATEWAY] } } }),
  rows: [job({
    provider: "claude", cli: "claude", dueAt: "2026-10-06T02:59:00.000Z", resetAt: "2026-10-06T02:50:00.000Z", model: "m",
    identity: trustedGatewayIdentity("claude", GATEWAY, "m"), gatewayUrl: ROUTE, launch: { env: {}, authEnv: {}, route: ROUTE },
  })],
};

const TAIL = (id: string) => `tail ${id} {"direction":"tail","limit":20}`;
const LIST = 'list {"filter":{"statuses":["idle","error","closed"],"includeBackground":true},"sort":[{"key":"updated_at","direction":"desc"}],"page":{"limit":200}}';
const WORKSPACE_BUSY = "[usage-auto-resume] could not read workspace w1; using the agent's own background flag Error: workspace is busy";
const SEND = (id: string) => `send ${id} {"activeTurnBehavior":"steer"}`;

test("a turn that stops at a limit is planned from these reads, in this order", async (t) => {
  const seen = ["rows", "agent a1", TAIL("a1")];
  // Offered, then planned: the second CLI read belongs to the account check.
  const offered = ["agent a1", "settings", "config"];
  const last = [TAIL("a1"), "agent a1"];
  const swept = ["write a1", "settings", "write a1", "resume settings"];
  const cases: Array<[name: string, given: Given, provider: string, message: string, trace: string[]]> = [
    ["a stated reset", {}, "codex", LIMIT, [...seen, ...offered, "rows", "settings", "config", "account", "workspace w1", ...last, ...swept, "write a1"]],
    ["no stated reset, background agents on", { settings: settings({ resumeBackground: true }) }, "codex", NO_RESET,
      [...seen, ...offered, "rows", "settings", "config", "account", "workspace w1", ...last, "write a1", "settings", "resume settings", "write a1"]],
    ["an overload", { agents: { a1: { provider: "claude" } }, resume: { ...DEFAULT_RESUME_SETTINGS, overloadRetry: true } }, "claude", "API Error: 529 Overloaded",
      [...seen, "resume settings", "config", ...offered, "resume settings", "rows", "settings", "config", "account", "workspace w1", "resume settings", ...last, ...swept]],
    ["API billing, with a reservation", { providers: { codex: { env: { OPENAI_BASE_URL: "https://api.example/v1" } } }, rows: [job()] }, "codex", LIMIT,
      [...seen, ...offered, "rows", "settings", "config", ...last, "write a1", "history"]],
    ["the provider is off", { settings: settings({ disabledProviders: ["codex"] }) }, "codex", LIMIT, [...seen, "agent a1", "settings"]],
  ];
  for (const [name, given, provider, message, trace] of cases) {
    const w = await world(t, given);
    await w.resumer.recover();
    w.clear();
    await w.resumer.onTurnEnded(ended("a1", provider, failed(message)), w.host());
    assert.deepEqual(w.trace, trace, name);
  }
});

test("a scan reads the configuration once for every agent it lists, and each agent only as far as it needs", async (t) => {
  const w = await world(t, {
    agents: {
      stopped: { provider: "codex", status: "error", lastError: LIMIT, workspaceId: "w1" },
      child: { provider: "claude", labels: { "paseo.parent-agent-id": "stopped" } },
      talks: { provider: "claude", workspaceId: "w1" },
      running: { provider: "claude", activeTurn: { turnId: "t" } },
      notice: { provider: "antigravity", workspaceId: null },
      hidden: { provider: "claude", background: true },
      quiet: { provider: "codex", workspaceId: null },
      closed: { provider: "claude", status: "closed", workspaceId: null },
    },
    timelines: { talks: says("Done."), notice: says("Individual quota reached. Resets in 2h.") },
  });
  await w.resumer.recover();
  w.clear();
  await w.resumer.scan(w.host());
  const swept = (id: string) => [`write ${id}`, "settings", `write ${id}`, "resume settings", `write ${id}`];
  assert.deepEqual(w.trace, [
    "settings", "config", LIST,
    "workspace w1", "rows", "settings", "config", "account", "workspace w1", "agent stopped", ...swept("stopped"),
    "workspace w1", TAIL("talks"),
    TAIL("notice"), "rows", "settings", "config", "agent notice", ...swept("notice"),
  ]);
  assert.deepEqual((await w.rows()).map((row) => row.agentId).sort(), ["notice", "stopped"]);
  assert.deepEqual(w.errors.filter((line) => line.includes("workspace")).length, 1, "one workspace is reported once");
});

test("an opened session reads the configuration once, for its CLI and its route, and counts as opened before", async (t) => {
  const request = (fields: Record<string, unknown> = {}) => ({ agentId: "a1", provider: "codex", purpose: "interactive", cwd: "/repo", env: {}, ...fields }) as Parameters<Flow["resumer"]["rememberSession"]>[0];
  const trusting = { settings: settings({ trustedGateways: { codex: { cli: "codex", urls: [GATEWAY] } } }) };
  const cases: Array<[name: string, given: Given, request: ReturnType<typeof request>, trace: string[]]> = [
    ["Codex, trusting a gateway", trusting, request(), ["config", "settings", "codex config", "write a1"]],
    ["Codex", {}, request(), ["config", "settings", "write a1"]],
    ["Claude", {}, request({ provider: "claude" }), ["config", "write a1"]],
    ["a CLI this plugin does not know", {}, request({ provider: "other" }), ["config", "write a1"]],
    ["a refresh after a restart", {}, request({ reason: "refresh" }), ["rows", "config", "settings"]],
    ["a subagent", {}, request({ labels: { "paseo.parent-agent-id": "p1" } }), []],
    ["not interactive", {}, request({ purpose: "history" }), []],
  ];
  for (const [name, given, opened, trace] of cases) {
    const w = await world(t, given);
    const reading = w.resumer.rememberSession(opened, w.host());
    assert.deepEqual(w.trace, trace.slice(0, 1), `${name}: started at once`);
    await reading;
    assert.deepEqual(w.trace, trace, name);
  }
});

test("a workspace that cannot be read is reported once for the plugin's lifetime, also over a new connection", async (t) => {
  const w = await world(t, { rows: [job({ background: undefined })] });
  await w.resumer.listScheduled(w.host("first "));
  await w.resumer.listScheduled(w.host("second "));
  assert.deepEqual(w.trace.filter((step) => step.includes("workspace")), ["first workspace w1", "second workspace w1"]);
  assert.deepEqual(w.errors, [WORKSPACE_BUSY]);
});

/** A due attempt up to its send, with every call on the connection that `on` names. */
const UP_TO_SEND = (on: string) => [
  "rows", "settings", `${on}config`, `${on}agent a1`, `${on}workspace w1`, `${on}config`, `${on}${TAIL("a1")}`,
  `${on}agent a1`, "settings", `${on}workspace w1`, `${on}config`, "settings",
  "write a1", "resume settings", "settings", `${on}${SEND("a1")}`,
];
/** Runs the due reservation by Resume now on its own connection, and by a tick on the attached one. */
async function eachWay(t: Parameters<typeof world>[0], given: Given, check: (w: Flow, on: string, run: () => Promise<unknown>) => Promise<void>) {
  for (const on of ["own ", "attached "]) {
    const w = await world(t, { ...ON_GATEWAY, ...given, rows: [] });
    await w.resumer.attach(w.host("attached "));
    await w.save(ON_GATEWAY.rows);
    const row = (await w.rows())[0]!;
    w.clear();
    await check(w, on, () => (on === "own " ? w.resumer.resumeNow(w.host(on), "a1", { id: row.id, dueAt: row.dueAt }) : w.resumer.tick()));
  }
}

test("Resume now asks and sends only over the connection it came with, and a tick only over the attached one", async (t) => {
  await eachWay(t, {}, async (w, on, run) => {
    assert.deepEqual(await run(), on === "own " ? { result: "sent" } : undefined);
    assert.deepEqual(w.trace, [...UP_TO_SEND(on), "write a1", "history"], on);
    assert.equal((await w.rows())[0]!.state, "sent", on);
  });
});

test("a send that Paseo refuses goes out once and is recorded, for Resume now and the tick", async (t) => {
  await eachWay(t, { send: () => { throw new Error("busy"); } }, async (w, on, run) => {
    assert.deepEqual(await run(), on === "own " ? { result: "send_failed" } : undefined);
    assert.deepEqual(w.trace, [...UP_TO_SEND(on), "write a1", "history"], on);
    assert.deepEqual([await w.rows(), await w.results()], [[], ["send_failed"]], on);
  });
});

test("a send cut by a closed connection goes out once and keeps its claim, for Resume now and the tick", async (t) => {
  const cut = new Error("Daemon client closed");
  await eachWay(t, { send: () => { throw cut; } }, async (w, on, run) => {
    if (on === "own ") await assert.rejects(run(), (error) => error === cut);
    else await run();
    assert.deepEqual(w.trace, UP_TO_SEND(on), `${on}: nothing after the send`);
    // Connected again, the next tick does not send what may already have gone.
    w.now.send = () => undefined;
    await w.resumer.tick();
    assert.deepEqual(w.trace, [...UP_TO_SEND(on), "rows"], `${on}: nor by the next tick`);
    assert.deepEqual([(await w.rows())[0]!.state, await w.results(), w.errors], ["sending", [], [WORKSPACE_BUSY]], `${on}: not reported as failed`);
  });
});
