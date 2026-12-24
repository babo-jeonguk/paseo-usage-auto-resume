import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, type ProviderSettings, type ResumeSettings } from "../shared/settings";
import type { AccountRequest } from "./account-request";
import { createHistoryStore } from "./history";
import type { ResumeJob } from "./reservation-row";
import { createResumer } from "./resumer";
import { createJobStore } from "./store";
import { createSubscriptionReader } from "./subscription";
import { routeFingerprint } from "./session-launch";
import { trustedGatewayIdentity } from "./trusted-gateway";
import { createPaseoBinder, type RawPaseo } from "./paseo-adapter";

// Whole flows against Paseo's own API: every call they make on it, in one order with the settings,
// the stored rows and the account checks. A read that is added, dropped or moved can let a continue
// go twice or to the wrong conversation, so each trace is compared whole.

const NOW = new Date("2026-10-06T03:00:00.000Z");
const PROMPTED = "2026-10-06T02:00:00.000Z", STOPPED = "2026-10-06T02:30:00.000Z";
const LIMIT = "You've hit your usage limit. Try again in 2 hours.";
const NO_RESET = "You've hit your usage limit.";
const GATEWAY = "https://gateway.example/v1";

const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1", agentId: "a1", provider: "codex", resetAt: null, dueAt: NOW.toISOString(), baseline: PROMPTED,
  stoppedAt: STOPPED, attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const says = (text: string): AgentTimelineItem[] => [{ type: "user_message", text: "Go" }, { type: "assistant_message", text }];

const DUE = { dueAt: "2026-10-06T02:59:00.000Z", resetAt: "2026-10-06T02:50:00.000Z" };

interface World {
  /** Agents by ID, in the order Paseo lists them. */
  agents?: Record<string, Record<string, unknown>>;
  timelines?: Record<string, AgentTimelineItem[]>;
  env?: Record<string, string>;
  settings?: Partial<ProviderSettings>;
  resume?: Partial<ResumeSettings>;
  rows?: ResumeJob[];
}

const ROUTE = routeFingerprint(GATEWAY);
/** A due reservation on a trusted gateway: the longest way to a send, for the tick and Resume now alike. */
const ON_GATEWAY: World = {
  agents: { a1: { provider: "claude", model: "m" } }, env: { ANTHROPIC_BASE_URL: GATEWAY }, settings: { trustedGateways: { claude: { cli: "claude", urls: [GATEWAY] } } },
  rows: [job({ provider: "claude", cli: "claude", ...DUE, model: "m", identity: trustedGatewayIdentity("claude", GATEWAY, "m"), gatewayUrl: ROUTE, launch: { env: {}, authEnv: {}, route: ROUTE } })],
};

async function world(t: TestContext, given: World = {}) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-calls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", () => {});
  const errors: string[] = [];
  t.mock.method(console, "error", (...line: unknown[]) => { errors.push(line.join(" ")); });
  const trace: string[] = [];
  const agents = given.agents ?? { a1: { provider: "codex" } };
  const snapshot = (id: string) => ({
    id, status: "idle", title: null, workspaceId: "w1", updatedAt: STOPPED, lastUserMessageAt: PROMPTED, activeTurn: null,
    pendingPermissions: [], attentionReason: null, archivedAt: null, labels: {}, ...agents[id],
  });
  const bind = createPaseoBinder();
  const host = (name = "") => {
    const call = (step: string) => { trace.push(name + step); };
    return bind({
      agents: {
        list: async (query: unknown) => { call(`list ${JSON.stringify(query)}`); return { entries: Object.keys(agents).map((id) => ({ agent: snapshot(id), project: null })) }; },
        ref: (id: string) => ({
          refresh: async () => { call(`agent ${id}`); return agents[id] ? { agent: snapshot(id), project: null } : null; },
          timeline: { refetch: async (query: unknown) => {
            call(`tail ${id} ${JSON.stringify(query)}`);
            return { error: null, entries: (given.timelines?.[id] ?? []).map((item, seqStart) => ({ item, seqStart, timestamp: PROMPTED })) };
          } },
          send: async (_text: string, options: unknown) => { call(`send ${id} ${JSON.stringify(options)}`); },
        }),
      },
      workspaces: { ref: (id: string) => ({ refresh: async () => { call(`workspace ${id}`); throw new Error("workspace is busy"); } }) },
      config: { get: async () => {
        call("config");
        const env = given.env ?? {};
        return { config: { providers: { codex: { env }, claude: { env }, antigravity: { env } } } };
      } },
      providers: { snapshot: async () => { call("providers"); return { entries: [] }; } },
    } as unknown as RawPaseo);
  };
  const files = createJobStore(join(dir, "jobs.json"));
  const save = async (rows: ResumeJob[] = []) => { for (const row of rows) await files.update(row.agentId, () => row); };
  await save(given.rows);
  const hooks: { prompt?: () => void } = {};
  const asked: AccountRequest[] = [];
  const readSubscription = createSubscriptionReader({
    codex: async () => { trace.push("account"); throw new Error("not signed in"); },
    run: async () => { trace.push("account"); throw new Error("not signed in"); },
  });
  const resumer = createResumer({
    now: () => NOW, random: () => 0.5,
    store: {
      ...files,
      list: () => { trace.push("rows"); return files.list(); },
      update: (agentId, change) => { trace.push(`write ${agentId}`); return files.update(agentId, change); },
    },
    history: createHistoryStore({ path: join(dir, "history.json"), now: () => NOW, onChange: () => { trace.push("history"); } }),
    readSettings: async () => { trace.push("settings"); return { ...DEFAULT_PROVIDER_SETTINGS, ...given.settings }; },
    readResumeSettings: async () => { trace.push("resume settings"); hooks.prompt?.(); return { ...DEFAULT_RESUME_SETTINGS, ...given.resume }; },
    readSubscription: (request) => { asked.push(request); return readSubscription(request); },
    readCodexConfig: async () => { trace.push("codex config"); return { config: { model_provider: "openai" } }; },
  });
  return { trace, errors, asked, snapshot, resumer, host, hooks, save, rows: () => files.list(), clear: () => { trace.length = 0; } };
}
const ended = (id: string, provider: string, outcome: PluginHookEvents["agent.turn.after"]["outcome"]) => ({
  agent: { id, workspaceId: "w1", parentAgentId: null, provider, cwd: "/repo", title: null, metadata: {}, background: false }, turnId: null, outcome,
}) as unknown as PluginHookEvents["agent.turn.after"];
const failed = (message: string) => ({ kind: "failed", error: { message } }) as const;

const TAIL = (id: string) => `tail ${id} {"direction":"tail","limit":20}`;
const LIST = 'list {"filter":{"statuses":["idle","error","closed"],"includeBackground":true},"sort":[{"key":"updated_at","direction":"desc"}],"page":{"limit":200}}';
const SEND = (id: string) => `send ${id} {"activeTurnBehavior":"steer"}`;

test("a turn that stops at a limit is planned from these reads, in this order", async (t) => {
  const seen = ["rows", "agent a1", TAIL("a1")];
  // Offered, then planned: the second CLI read belongs to the account check.
  const offered = ["agent a1", "settings", "config"];
  const last = [TAIL("a1"), "agent a1"];
  const swept = ["write a1", "settings", "write a1", "resume settings"];
  const cases: Array<[name: string, given: World, provider: string, message: string, trace: string[]]> = [
    ["a stated reset", {}, "codex", LIMIT, [...seen, ...offered, "rows", "settings", "config", "account", "workspace w1", ...last, ...swept, "write a1"]],
    ["no stated reset, background agents on", { settings: { resumeBackground: true } }, "codex", NO_RESET,
      [...seen, ...offered, "rows", "settings", "config", "account", "workspace w1", ...last, "write a1", "settings", "resume settings", "write a1"]],
    ["an overload", { agents: { a1: { provider: "claude" } }, resume: { overloadRetry: true } }, "claude", "API Error: 529 Overloaded",
      [...seen, "resume settings", "config", ...offered, "resume settings", "rows", "settings", "config", "account", "workspace w1", "resume settings", ...last, ...swept]],
    ["API billing, with a reservation", { env: { OPENAI_BASE_URL: "https://api.example/v1" }, rows: [job()] }, "codex", LIMIT,
      [...seen, ...offered, "rows", "settings", "config", ...last, "write a1", "history"]],
    ["the provider is off", { settings: { disabledProviders: ["codex"] } }, "codex", LIMIT, [...seen, "agent a1", "settings"]],
  ];
  for (const [name, given, provider, message, trace] of cases) {
    const w = await world(t, given);
    await w.resumer.recover();
    w.clear();
    await w.resumer.onTurnEnded(ended("a1", provider, failed(message)), w.host());
    assert.deepEqual(w.trace, trace, name);
  }
});

test("a stop's account is asked for once, on its own connection, as what the stop and its session show", async (t) => {
  const trustedGateways = { codex: { cli: "codex" as const, urls: [GATEWAY] } };
  const agents = { a1: { provider: "codex", status: "error", lastError: LIMIT } };
  const cases: Array<[name: string, opened: boolean, message: string | null, mode: AccountRequest["mode"], observed: boolean]> = [
    ["a live stop in a session seen opening", true, LIMIT, "identity", true],
    ["a live stop in a session not seen opening", false, LIMIT, "identity", false],
    ["a live stop that states no reset", true, NO_RESET, "usage", true],
    ["a stop a scan finds", true, null, "identity", false],
  ];
  for (const [name, opened, message, mode, observed] of cases) {
    const w = await world(t, { agents, settings: { trustedGateways } });
    const paseo = w.host();
    await w.resumer.recover();
    if (opened) await w.resumer.rememberSession({ agentId: "a1", provider: "codex", purpose: "interactive", cwd: "/repo", env: {} }, paseo);
    if (message === null) await w.resumer.scan(paseo);
    else await w.resumer.onTurnEnded(ended("a1", "codex", failed(message)), paseo);
    const [request] = w.asked;
    assert.ok(request?.session && request.gatewayContext, name);
    const { session, gatewayContext: { holds } } = request;
    assert.deepEqual(w.asked, [{ paseo, agent: w.snapshot("a1"), source: "codex", at: NOW, session, mode, trustedGateways, gatewayContext: { for: "planning", observed, holds } }], name);
    assert.equal(request.paseo, paseo, name);
    // Asked when it is needed, not when the check began.
    assert.equal(holds(), true, name);
    w.resumer.providerSettingsChanged(DEFAULT_PROVIDER_SETTINGS);
    assert.equal(holds(), false, name);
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
  const request = (fields: Record<string, unknown> = {}) => ({ agentId: "a1", provider: "codex", purpose: "interactive", cwd: "/repo", env: {}, ...fields }) as Parameters<Awaited<ReturnType<typeof world>>["resumer"]["rememberSession"]>[0];
  const trusting = { settings: { trustedGateways: { codex: { cli: "codex", urls: [GATEWAY] } } } } as World;
  const cases: Array<[name: string, given: World, request: ReturnType<typeof request>, trace: string[]]> = [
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
  assert.deepEqual(w.errors, ["[usage-auto-resume] could not read workspace w1; using the agent's own background flag Error: workspace is busy"]);
});

test("Resume now asks and sends only over the connection it came with, and a tick only over the attached one", async (t) => {
  const attempt = (on: string) => [
    "rows", "settings", `${on}config`, `${on}agent a1`, `${on}workspace w1`, `${on}config`, `${on}${TAIL("a1")}`,
    `${on}agent a1`, "settings", `${on}workspace w1`, `${on}config`, "settings",
    "write a1", "resume settings", "settings", `${on}${SEND("a1")}`, "write a1", "history",
  ];
  for (const [name, run] of [
    ["own ", async (w, pin) => assert.deepEqual(await w.resumer.resumeNow(w.host("own "), "a1", pin), { result: "sent" })],
    ["attached ", (w) => w.resumer.tick()],
  ] as Array<[name: string, run: (w: Awaited<ReturnType<typeof world>>, pin: { id: string; dueAt: string }) => Promise<unknown>]>) {
    const w = await world(t, { ...ON_GATEWAY, rows: [] });
    await w.resumer.attach(w.host("attached "));
    await w.save(ON_GATEWAY.rows);
    const [row] = await w.rows();
    w.clear();
    await run(w, { id: row!.id, dueAt: row!.dueAt });
    assert.deepEqual(w.trace, attempt(name), name);
    assert.equal((await w.rows())[0]!.state, "sent", name);
  }
});

test("nothing runs between the last permission and the send: what takes it away first stops the continue", async (t) => {
  type Lose = (resumer: Awaited<ReturnType<typeof world>>["resumer"]) => void;
  const cases: Array<[name: string, given: World, lose: Lose]> = [
    ["the session closes", { agents: { a1: { provider: "antigravity" } }, rows: [job({ provider: "antigravity", ...DUE })] }, (resumer) => resumer.sessionClosed("a1")],
    ["the gateway is no longer trusted", ON_GATEWAY, (resumer) => resumer.providerSettingsChanged(DEFAULT_PROVIDER_SETTINGS)],
  ];
  for (const [name, given, lose] of cases) {
    const outcomes = new Set<string>();
    // The loss is queued ever later after the prompt was asked for, one promise turn at a time.
    for (let turns = 0; turns < 40; turns += 1) {
      const w = await world(t, given);
      await w.resumer.recover();
      const [row] = await w.rows();
      w.hooks.prompt = () => {
        let later = Promise.resolve();
        for (let turn = 0; turn < turns; turn += 1) later = later.then(() => {});
        void later.then(() => { w.trace.push("lost"); lose(w.resumer); });
      };
      w.clear();
      const { result } = await w.resumer.resumeNow(w.host(), "a1", { id: row!.id, dueAt: row!.dueAt });
      const label = `${name}, ${turns}: ${w.trace.join(", ")}`;
      const sent = w.trace.indexOf(SEND("a1")), lost = w.trace.indexOf("lost");
      assert.equal(result, sent === -1 ? "changed" : "sent", label);
      assert.ok(sent === -1 || lost === -1 || sent < lost, label);
      outcomes.add(sent === -1 ? "held" : "sent");
    }
    assert.deepEqual([...outcomes].sort(), ["held", "sent"], `${name}: it came both before and after the send`);
  }
});
