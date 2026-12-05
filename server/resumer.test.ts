import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { PaseoAgent } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookEvents, PluginTurnOutcome } from "@getpaseo/plugin/server";
import { CONTINUE_PROMPT, createResumer, type ResumerApi } from "./resumer";
import { createJobStore, type JobStore } from "./store";
import { pinOf } from "./test-pins";
import { createHistoryStore, type HistoryStore } from "./history";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, type ProviderSettings, type ResumeSettings } from "../shared/settings";
import { continuePrompt } from "../shared/prompt";
import { accountEmail } from "./usage";
import { createSubscriptionReader, unknownCheck, type SubscriptionCheck, type SubscriptionReader } from "./subscription";

const START = new Date("2026-10-06T03:00:00.000Z");
const MINUTE = 60_000;
const CODEX_LIMIT = "You've hit your usage limit. Upgrade to Pro or try again in 2 hours.";
const CLAUDE_LIMIT = "You've hit your limit · resets 3pm (Asia/Seoul)";
const MAIN_EMAIL = "main@example.com";
const SUB_EMAIL = "sub@example.com";
const CODEX_EMAIL = "codex@example.com";
const ANTIGRAVITY_EMAIL = "antigravity@example.com";
const ANTIGRAVITY_LIMIT =
  'Cloud Code Assist API error (429): {"error":{"code":429,"message":"Individual quota reached. Resets in 2h.","status":"RESOURCE_EXHAUSTED"}}';

let dir: string;
let store: JobStore;
let history: HistoryStore;
let clock: Date;
/** Each agent's timeline as its last turn left it, which a turn end reads back. */
const turnTimelines = new Map<string, AgentTimelineItem[]>();
const savedCodexHome = process.env.CODEX_HOME;

const jwt = (claims: Record<string, unknown>) =>
  ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");

/** Writes the files each CLI keeps its signed-in account in, as the agents' homes. */
async function signIn(home: string, file: string, contents: unknown) {
  await mkdir(home, { recursive: true });
  await writeFile(join(home, file), JSON.stringify(contents));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-"));
  store = createJobStore(join(dir, "jobs.json"));
  history = createHistoryStore({ path: join(dir, "history.json"), now: () => clock });
  clock = START;
  turnTimelines.clear();
  await signIn(join(dir, "claude"), ".claude.json", { oauthAccount: { emailAddress: MAIN_EMAIL } });
  await signIn(join(dir, "claude-sub"), ".claude.json", { oauthAccount: { emailAddress: SUB_EMAIL } });
  await signIn(join(dir, "codex"), "auth.json", { tokens: { id_token: jwt({ email: CODEX_EMAIL }), access_token: "opaque" } });
  process.env.CODEX_HOME = join(dir, "codex");
});

afterEach(async () => {
  if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = savedCodexHome;
  await rm(dir, { recursive: true, force: true });
});

const advance = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};

/** Recorded results, oldest first, as "agent outcome/reason", with " (manual)" for Resume now's. */
async function recorded(): Promise<string[]> {
  return (await history.list()).reverse().map(({ agentId, outcome, reason, trigger }) =>
    `${agentId} ${outcome}${reason ? `/${reason}` : ""}${trigger ? ` (${trigger})` : ""}`);
}

interface FakeOptions {
  readSubscription?: SubscriptionReader;
  timelines?: Record<string, AgentTimelineItem[]>;
  /** Full timeline entries with optional timestamps (overrides `timelines` / `turnTimelines` for that agent). */
  timelineEntries?: Record<string, Array<{ item: AgentTimelineItem; seqStart?: number; timestamp?: string }>>;
  /** Optional fresher agent snapshot returned on Paseo 0.19 `timeline.refetch()` pages. */
  timelineAgents?: Record<string, Partial<PaseoAgent>>;
  /** Per-agent Paseo 0.19 host queue state (mutable after setup). */
  queues?: Record<string, { held?: boolean; items: Array<{ id?: string; sender?: { kind: string }; held?: boolean; state?: string; providerSwitch?: unknown }> }>;
  /** Thrown by `queue.list()`. Mutable after setup. */
  queueError?: Error;
  /** Runs when `queue.list()` is called, simulating concurrent host hooks during the final check. */
  onQueueList?: (agentId: string) => Promise<void> | void;
  /** Paseo's `resumeOnStartup` daemon config flag. */
  resumeOnStartup?: boolean;
  /** How reading an agent's timeline fails: an error page, or a rejected request. */
  timelineFailure?: "page" | "throw";
  backgroundAgents?: string[];
  /** Workspaces Paseo treats as background. */
  backgroundWorkspaces?: string[];
  /** Every workspace read fails, so only the agent's own flag decides. */
  workspaceFailure?: boolean;
  /** Runs while a workspace is being read, as a concurrent change would. */
  duringWorkspaceRead?: () => Promise<void>;
  /** Runs while a timeline is being read, as a concurrent change would. */
  duringTimelineRead?: (agentId: string) => Promise<void>;
  /** Runs while an agent snapshot is being refreshed, as a concurrent change would. */
  duringAgentRefresh?: (agentId: string) => Promise<void>;
  listError?: Error;
  /** Thrown by an agent read, an agent send, a workspace read or a timeline read. Mutable after setup. */
  refreshError?: Error;
  sendError?: Error;
  workspaceError?: Error;
  timelineError?: Error;
  usage?: Array<{ providerId: string; displayName: string; status?: string; windows: Array<Record<string, unknown>> }>;
  /** Runs while usage is being read, as a concurrent change would. */
  duringListUsage?: () => Promise<void>;
  claudeConfigDir?: string;
  claudeAliasEnv?: Record<string, string>;
  readSettings?: () => Promise<ProviderSettings | null>;
  readResumeSettings?: () => Promise<ResumeSettings | null>;
  /** Paseo's provider snapshot, read on each call; without it the snapshot lists no providers. */
  providerSnapshot?: () => Array<{ provider: string; label?: string }>;
}

/** Daemon stand-in: agent snapshots by ID, recorded sends, and no way to create agents. */
function fakePaseo(agents: Map<string, Partial<PaseoAgent>>, options: FakeOptions = {}) {
  const sent: Array<{ agentId: string; text: string }> = [];
  const sendOptions: unknown[] = [];
  const listCalls: Array<{ filter?: { statuses?: string[]; includeBackground?: boolean } }> = [];
  const timelineReads: Array<{ agentId: string; query: unknown }> = [];
  let usageReads = 0;
  let workspaceReads = 0;
  const snapshot = (agentId: string, agent: Partial<PaseoAgent>) =>
    ({
      id: agentId,
      status: "idle",
      updatedAt: "2026-10-06T02:30:00.000Z",
      lastUserMessageAt: "2026-10-06T02:00:00.000Z",
      pendingPermissions: [],
      attentionReason: null,
      archivedAt: null,
      activeTurn: null,
      ...agent,
    }) as PaseoAgent;
  const api = {
    agents: {
      list: async (query: { filter?: { statuses?: string[]; includeBackground?: boolean } }) => {
        listCalls.push(query);
        if (options.listError) throw options.listError;
        return {
          entries: [...agents]
            .filter(([agentId]) => query.filter?.includeBackground || !options.backgroundAgents?.includes(agentId))
            .map(([agentId, agent]) => ({ agent: snapshot(agentId, agent), project: null }))
            .filter((entry) => query.filter?.statuses?.includes(entry.agent.status) ?? true),
          pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
        };
      },
      ref: (agentId: string) => ({
        refresh: async () => {
          await options.duringAgentRefresh?.(agentId);
          if (options.refreshError) throw options.refreshError;
          const agent = agents.get(agentId);
          return agent ? { agent: snapshot(agentId, agent), project: null } : null;
        },
        send: async (text: string, sendOption?: unknown) => {
          if (options.sendError) throw options.sendError;
          sent.push({ agentId, text });
          sendOptions.push(sendOption);
        },
        timeline: {
          refetch: async (query: unknown) => {
            timelineReads.push({ agentId, query });
            await options.duringTimelineRead?.(agentId);
            if (options.timelineError) throw options.timelineError;
            if (options.timelineFailure === "throw") throw new Error("timeline unavailable");
            if (options.timelineFailure === "page") return { error: "timeline unavailable", entries: [] };
            const rich = options.timelineEntries?.[agentId];
            const timelineAgent = options.timelineAgents?.[agentId];
            return {
              error: null,
              entries: rich
                ? rich.map((entry, idx) => ({ item: entry.item, seqStart: entry.seqStart ?? idx, ...(entry.timestamp ? { timestamp: entry.timestamp } : {}) }))
                : (turnTimelines.get(agentId) ?? options.timelines?.[agentId] ?? []).map((item, seqStart) => ({ item, seqStart })),
              ...(timelineAgent ? { agent: snapshot(agentId, timelineAgent) } : {}),
            };
          },
        },
        ...(options.queues || options.queueError || options.onQueueList ? {
          queue: {
            list: async () => {
              await options.onQueueList?.(agentId);
              if (options.queueError) throw options.queueError;
              const entry = options.queues?.[agentId];
              return { held: entry?.held ?? false, items: entry?.items ?? [] };
            },
          },
        } : {}),
      }),
      create: () => {
        throw new Error("auto-resume must never create agents");
      },
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        refresh: async () => {
          workspaceReads += 1;
          await options.duringWorkspaceRead?.();
          if (options.workspaceError) throw options.workspaceError;
          if (options.workspaceFailure) throw new Error("workspace unavailable");
          return { id: workspaceId, background: options.backgroundWorkspaces?.includes(workspaceId) ?? false };
        },
      }),
    },
    config: {
      get: async () => ({
        requestId: "r",
        config: {
          ...(options.resumeOnStartup !== undefined ? { resumeOnStartup: options.resumeOnStartup } : {}),
          providers: {
            "claude-main": {
              extends: "claude",
              env: options.claudeAliasEnv ?? { CLAUDE_CONFIG_DIR: options.claudeConfigDir ?? join(dir, "claude") },
            },
            "claude": {
              env: { CLAUDE_CONFIG_DIR: options.claudeConfigDir ?? join(dir, "claude") },
            },
            "claude-sub": { extends: "claude", env: { CLAUDE_CONFIG_DIR: join(dir, "claude-sub") } },
            "codex-reserve": { extends: "codex" },
            "antigravity-fast": { extends: "antigravity" },
          },
        },
      }),
    },
    providers: {
      snapshot: async () => ({ entries: options.providerSnapshot?.() ?? [] }),
      listUsage: async () => {
        usageReads += 1;
        await options.duringListUsage?.();
        return {
          requestId: "r",
          fetchedAt: clock.toISOString(),
          providers: (options.usage ?? []).map((entry) => ({
            status: "available",
            planLabel: null,
            ...entry,
          })),
        };
      },
    },
  } as unknown as ResumerApi;
  const readSubscription: SubscriptionReader = options.readSubscription ?? (async (_api, agent, source, _at, _launch, mode) => {
    // Antigravity has no account or quota probe; non-API routes follow the limit notice.
    if (source === "antigravity") return { auth: "subscription", status: "ready" };
    const email = await accountEmail((await api.config.get()).config, agent.provider, source);
    if (!email) return unknownCheck();
    const identity = `${source}:${email}`;
    if (mode === "identity") return { auth: "subscription", status: "unknown", identity };
    if (options.usage === undefined && !options.duringListUsage) return { auth: "subscription", status: "ready", identity };
    const result = await api.providers.listUsage();
    const entry = result.providers.find((e) => e.providerId === source && e.displayName.toLowerCase().endsWith(` (${email.toLowerCase()})`));
    if (!entry || entry.status !== "available" || !entry.windows.length) return { auth: "subscription", status: "unknown", identity };
    const windows = entry.windows.map((w) => ({ id: w.id, usedPct: w.usedPct ?? 100 - (w.remainingPct ?? 0), resetAt: w.resetsAt ?? null }));
    return { auth: "subscription", status: windows.some((w) => w.usedPct >= 100) ? "limited" : "ready", identity, windows };
  });
  return { api, sent, sendOptions, listCalls, timelineReads, readSubscription, usageReads: () => usageReads, workspaceReads: () => workspaceReads };
}

/** A turn end as Paseo sends it; `timeline` is what the agent's timeline then reads. */
function turnEnded(
  agentId: string,
  provider: string,
  outcome: PluginTurnOutcome,
  timeline: AgentTimelineItem[] = [{ type: "user_message", text: "Implement the feature" }],
  parentAgentId: string | null = null,
): PluginHookEvents["agent.turn.after"] {
  turnTimelines.set(agentId, timeline);
  return {
    agent: { id: agentId, workspaceId: "wks", parentAgentId, provider, cwd: "/repo", title: null, metadata: {}, background: false },
    turnId: "turn-1",
    outcome,
  };
}

/** Replaces the agents' send; `send` gets the original, to wait before it or not call it at all. */
function overrideSend(api: ResumerApi, send: (text: string, original: (text: string) => Promise<unknown>) => Promise<unknown>) {
  const originalRef = api.agents.ref;
  api.agents.ref = (id) => {
    const handle = originalRef(id);
    const original = handle.send;
    return Object.assign(handle, { send: (text: string) => send(text, original) });
  };
}

const failed = (message: string): PluginTurnOutcome => ({ kind: "failed", error: { message } });
const claudeNotice = (text: string): AgentTimelineItem[] => [
  { type: "user_message", text: "Implement the feature" },
  { type: "tool_call", callId: "c1", name: "Bash", status: "completed", detail: { type: "unknown" } } as unknown as AgentTimelineItem,
  { type: "assistant_message", text },
];

async function setup(agents: Record<string, Partial<PaseoAgent>>, options?: FakeOptions) {
  const map = new Map(Object.entries(agents));
  const fake = fakePaseo(map, options);
  const resumer = createResumer({
    store, history, now: () => clock, readSettings: options?.readSettings, readResumeSettings: options?.readResumeSettings,
    readSubscription: fake.readSubscription,
  });
  await resumer.attach(fake.api);
  return { ...fake, agents: map, resumer };
}

test("Codex 5h limit: schedules reset + 2 minutes and continues the same agent", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T05:00:00.000Z");
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");

  advance(2 * 60 * MINUTE + MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [], "not before reset + 2 minutes");

  advance(MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
  assert.equal((await store.list())[0]?.state, "sent");

  await resumer.tick();
  assert.equal(sent.length, 1, "one continue per limit stop");

  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 continued"], "clearing a sent continue adds nothing");
});

test("claude limit: continues after the reset in the notice", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);

  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: CONTINUE_PROMPT }]);
});

test("a long answer followed by a separate Claude limit notice schedules and resumes once", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, [
    { type: "user_message", text: "Continue the research" },
    { type: "assistant_message", text: "Research is still running. ".padEnd(834, "."), messageId: "answer" },
    { type: "assistant_message", text: CLAUDE_LIMIT, messageId: "limit" },
  ]), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /subagent that stopped.*existing ID/i);
  assert.match(sent[0]!.text, /saved progress/i);
  assert.match(sent[0]!.text, /finished work.*still running/i);
});

test("startup scan also detects a separate limit notice after a long Claude answer", async () => {
  await setup({ m1: { provider: "claude" } }, { timelines: { m1: [
    { type: "user_message", text: "Continue the research" },
    { type: "assistant_message", text: "Research is still running. ".padEnd(834, "."), messageId: "answer" },
    { type: "assistant_message", text: CLAUDE_LIMIT, messageId: "limit" },
  ] } });
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

const pluginRow: AgentTimelineItem = { type: "plugin", id: "r1", pluginId: "stats", kind: "turn-stats", version: 1, data: { ms: 42_000 } };

test("a later turn end whose timeline still closes on the notice behind a plugin row keeps the reservation", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  const before = await store.list();
  assert.equal(before[0]?.dueAt, "2026-10-06T06:02:00.000Z");

  // Another plugin appends a row, then a background subagent's notification ends another turn.
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, [...claudeNotice(CLAUDE_LIMIT), pluginRow]), api);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: CONTINUE_PROMPT }]);
});

test("a turn that finishes with new output after the notice and a plugin row still cancels", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, [
    ...claudeNotice(CLAUDE_LIMIT), pluginRow, { type: "assistant_message", text: "The subagent finished; all tests pass." }, pluginRow,
  ]), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["m1 canceled/turn_finished"]);
});

test("startup scan detects a limit notice behind a plugin row", async () => {
  await setup({ m1: { provider: "claude" } }, { timelines: { m1: [...claudeNotice(CLAUDE_LIMIT), pluginRow] } });
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("a turn end reads the Claude notice from the agent's latest timeline", async () => {
  const { api, sent, timelineReads, resumer } = await setup({ m1: { provider: "claude" } });
  timelineReads.length = 0;
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);

  assert.deepEqual(timelineReads, [{ agentId: "m1", query: { direction: "tail", limit: 20 } }]);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: CONTINUE_PROMPT }]);
});

test("a turn end carries no timeline, so the agent's timeline read classifies it", async () => {
  const { api, resumer, timelineReads } = await setup({ m1: { provider: "claude" } });
  timelineReads.length = 0;
  const event = turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT));
  assert.deepEqual(Object.keys(event).sort(), ["agent", "outcome", "turnId"]);
  await resumer.onTurnEnded(event, api);

  assert.deepEqual(timelineReads, [{ agentId: "m1", query: { direction: "tail", limit: 20 } }]);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("a canceled turn reads no timeline", async () => {
  const { api, timelineReads, resumer } = await setup({ m1: { provider: "claude" } });
  timelineReads.length = 0;
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "canceled", reason: "interrupted" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.deepEqual(timelineReads, []);
  assert.deepEqual(await store.list(), []);
});

test("a notice before the latest user message is not this turn's", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, [
    ...claudeNotice(CLAUDE_LIMIT),
    { type: "user_message", text: "Continue" },
    { type: "assistant_message", text: "Done." },
  ]), api);
  assert.deepEqual(await store.list(), []);
});

for (const failure of ["page", "throw"] as const) {
  test(`a timeline that cannot be read (${failure}) is logged and leaves the outcome to decide`, async () => {
    const { api, resumer } = await setup({ a1: { provider: "codex" }, m1: { provider: "claude" } }, { timelineFailure: failure });
    const logged = mock.method(console, "error", () => {});
    try {
      await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
      assert.deepEqual(await store.list(), [], "no notice was read");
      assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), ["[usage-auto-resume] could not read the timeline of m1"]);
      await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
      assert.equal((await store.list())[0]?.dueAt, "2026-10-06T05:02:00.000Z");
    } finally {
      logged.mock.restore();
    }
  });
}

test("startup scan goes on past a Claude agent whose timeline read is rejected", async () => {
  const logged = mock.method(console, "error", () => {});
  try {
    await setup({
      m1: { provider: "claude" },
      a1: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
    }, { timelineFailure: "throw" });
    assert.deepEqual((await store.list()).map((job) => job.agentId), ["a1"]);
    assert.deepEqual(logged.mock.calls.map((call) => call.arguments[0]), [
      "[usage-auto-resume] could not read the timeline of m1",
      "[usage-auto-resume] could not read the timeline of a1",
    ]);
  } finally {
    logged.mock.restore();
  }
});

test("a structured limit code uses the existing usage-window fallback", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, { usage: [{
    providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`,
    windows: [{ id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
  }] });
  await resumer.onTurnEnded(turnEnded("m1", "claude", {
    kind: "failed", error: { code: "rate_limit_exceeded", message: "Request rejected" },
  }), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T04:02:00.000Z");
});

test("every provider built on Claude, Codex, Antigravity, or OpenCode resumes by default; other CLIs never do", async () => {
  const { api, sent, resumer } = await setup({
    s1: { provider: "claude-sub" }, m1: { provider: "claude-main" }, r1: { provider: "codex-reserve" }, o1: { provider: "pi" },
  });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("s1", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("o1", "pi", failed(CODEX_LIMIT)), api);

  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["m1", "r1", "s1"]);
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["m1", "r1", "s1"]);
});

test("a provider turned off is not scheduled, even when another provider shares its account", async () => {
  const { api, sent, resumer } = await setup({ c1: { provider: "codex" }, r1: { provider: "codex-reserve" } }, {
    readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex-reserve"] }),
  });
  await resumer.onTurnEnded(turnEnded("c1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["c1"]);
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId), ["c1"]);
});

test("the same failure is scheduled once", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  const event = turnEnded("a1", "codex", failed(CODEX_LIMIT));
  await Promise.all([resumer.onTurnEnded(event, api), resumer.onTurnEnded(event, api)]);
  await resumer.onTurnEnded(event, api);

  const jobs = await store.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.dueAt, "2026-10-06T05:02:00.000Z");

  advance(3 * 60 * MINUTE);
  await Promise.all([resumer.tick(), resumer.tick()]);
  assert.equal(sent.length, 1);
});

test("a message the user sends before the schedule cancels it as its turn starts", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  advance(30 * MINUTE);
  agents.set("a1", { provider: "codex", status: "running", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnStarted("a1", api);
  assert.deepEqual(await store.list(), []);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  await resumer.onTurnStarted("a1", api);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a turn the user did not start keeps the reservation, and a limit again keeps what the user set", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [first] = await store.list();
  const dueAt = "2026-10-06T06:00:00.000Z";
  await resumer.reschedule("a1", await pinOf(store, "a1", first!.dueAt), dueAt);
  await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), false);
  await resumer.setNote("a1", await pinOf(store, "a1"), "Rerun the failing test first.");
  const before = await store.list();

  // A subagent's notification starts a turn on its own: no new user message.
  agents.set("a1", { provider: "codex", status: "running" });
  await resumer.onTurnStarted("a1", api);
  assert.deepEqual(await store.list(), before);

  agents.set("a1", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), before, "the same reset changes nothing");

  // "Try again in 2 hours" read half an hour later: a new reset, still before the user's time.
  advance(30 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  let [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T05:30:00.000Z");
  assert.deepEqual([job?.dueAt, job?.enabled, job?.note], [dueAt, false, "Rerun the failing test first."]);

  // A reset after the user's time moves it there, and the switch and note stay.
  advance(3 * 60 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  [job] = await store.list();
  assert.deepEqual([job?.dueAt, job?.enabled, job?.note], ["2026-10-06T08:32:00.000Z", false, "Rerun the failing test first."]);
  assert.equal(job?.userChosenTime, undefined, "the time is the plan's again");
  assert.deepEqual(await recorded(), []);

  await resumer.onTurnStarted("a1", api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 canceled/turn_finished"]);
});

test("a snapshot read before a message was recorded never cancels the reservation that message made", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex", lastUserMessageAt: "2026-10-06T02:30:00.000Z" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.baseline, "2026-10-06T02:30:00.000Z");
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" });
  await resumer.onTurnStarted("a1", api);
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(await recorded(), []);
});

test("a turn the user stopped still cancels for a message recorded after it started", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }), api);
  assert.equal((await store.list()).length, 1, "a stopped turn alone changes nothing");
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a turn that fails without a limit keeps the reservation", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("stream disconnected before completion")), api);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
});

test("a turn that finishes after a new message is recorded as the message, whatever the settings", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);

  const unreadable = await setup({ a2: { provider: "codex" } });
  await unreadable.resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), unreadable.api);
  const offline = createResumer({ store, history, now: () => clock, readSettings: async () => null, readSubscription: unreadable.readSubscription });
  await offline.onTurnEnded(turnEnded("a2", "codex", { kind: "completed" }), unreadable.api);
  assert.deepEqual(await store.list(), [], "a finished turn needs no settings to clear it");
  assert.equal((await recorded()).at(-1), "a2 canceled/turn_finished");
});

test("a reservation turned off waits for the agent's own turn, and stays off when that turn stops at the limit", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), false);
  agents.set("a1", { provider: "codex", status: "running" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal((await store.list()).length, 1, "not skipped while the turn runs");
  assert.deepEqual(await recorded(), []);

  agents.set("a1", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.enabled, false, "the user's switch survives the new plan");
  clock = new Date(job!.dueAt);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 skipped"]);
});

test("a retry still waiting is planned again without giving up or counting", async () => {
  const { api, resumer } = await setup({ g1: { provider: "antigravity" } });
  await store.update("g1", () => ({
    agentId: "g1", provider: "antigravity", resetAt: "2026-10-06T05:00:00.000Z", dueAt: "2026-10-06T05:02:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 4, state: "pending", enabled: true, retries: 3,
  }));
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed("RESOURCE_EXHAUSTED: Quota exceeded")), api);
  const [job] = await store.list();
  assert.deepEqual([job?.state, job?.attempts, job?.retries, job?.dueAt], ["pending", 4, 3, "2026-10-06T04:00:00.000Z"]);
  assert.deepEqual(await recorded(), []);
});

test("the agent is read again after the usage lookup, before anything is claimed or sent", async () => {
  const changes: Array<[string, Partial<PaseoAgent> | null]> = [
    ["agent_missing", null],
    ["archived", { archivedAt: "2026-10-06T05:01:00.000Z" }],
    ["model_changed", { model: "gpt-b" }],
    ["provider_changed", { provider: "claude" }],
    ["new_message", { lastUserMessageAt: "2026-10-06T05:01:00.000Z" }],
    ["agent_busy", { status: "initializing" }],
    ["permission", { attentionReason: "permission" }],
    ["busy", { status: "running" }],
  ];
  for (const [result, change] of changes) {
    clock = START;
    let armed = false;
    let agents: Map<string, Partial<PaseoAgent>> | undefined;
    const base = { provider: "codex", model: "gpt-a" } as Partial<PaseoAgent>;
    const ready: SubscriptionReader = async () => {
      if (armed) {
        if (change) agents!.set("a1", { ...base, ...change });
        else agents!.delete("a1");
      }
      return { auth: "subscription", status: "ready", identity: "account-model" };
    };
    const fake = await setup({ a1: base }, { readSubscription: ready });
    agents = fake.agents;
    await fake.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), fake.api);
    armed = true;
    const outcome = await fake.resumer.resumeNow(fake.api, "a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"));
    assert.deepEqual(outcome, result === "busy" ? { result: "busy" } : { result: "canceled", reason: result }, result);
    assert.deepEqual(fake.sent, [], result);
  }
});

test("provider settings are read again after the usage lookup", async () => {
  let armed = false;
  let readable = true;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => {
      if (armed) readable = false;
      return { auth: "subscription", status: "ready", identity: "account-model" };
    },
    readSettings: async () => (readable ? DEFAULT_PROVIDER_SETTINGS : null),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  armed = true;
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z")), { result: "unavailable" });
  assert.equal((await store.list()).length, 1, "unreadable settings wait");
  assert.deepEqual(sent, []);
});

test("the tick also reads the agent again after the usage lookup", async () => {
  let agents: Map<string, Partial<PaseoAgent>> | undefined;
  let archive = false;
  const ready: SubscriptionReader = async () => {
    if (archive) agents!.set("a1", { provider: "codex", archivedAt: "2026-10-06T05:01:00.000Z" });
    return { auth: "subscription", status: "ready", identity: "account-model" };
  };
  const fake = await setup({ a1: { provider: "codex" } }, { readSubscription: ready });
  agents = fake.agents;
  await fake.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), fake.api);
  archive = true;
  advance(3 * 60 * MINUTE);
  await fake.resumer.tick();
  assert.deepEqual(fake.sent, []);
  assert.deepEqual(await recorded(), ["a1 canceled/archived"]);
});

test("a reservation planned again stays bound to its account, and another account cancels it", async () => {
  let identity: string | undefined = "account-a";
  const reader: SubscriptionReader = async () => (identity ? { auth: "subscription", status: "unknown", identity } : unknownCheck());
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: reader });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  identity = undefined;
  advance(30 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.identity, "account-a", "an account that cannot be read keeps the bound one");
  identity = "account-b";
  advance(30 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/account_changed"]);
});

test("a retry still waiting that is planned onto a stated reset starts its retries over", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await store.update("a1", () => ({
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T04:00:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: true, retries: 3,
  }));
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.deepEqual([job?.resetAt, job?.retries], ["2026-10-06T05:00:00.000Z", 0]);
});

test("a finished turn clears the reservation even when the agent cannot be read, and leaves a continue being sent", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, a2: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const ref = api.agents.ref;
  api.agents.ref = (id) => Object.assign(ref(id), { refresh: async () => { throw new Error("daemon busy"); } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  api.agents.ref = ref;
  assert.deepEqual(await recorded(), ["a1 canceled/turn_finished"]);

  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a2", (job) => job && { ...job, state: "sending" });
  await resumer.onTurnEnded(turnEnded("a2", "codex", { kind: "completed" }), api);
  assert.equal((await store.list())[0]?.state, "sending", "its claim still guards against a second send");
});

test("the same stated reset under another account cancels a pending reservation", async () => {
  let identity = "account-a";
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, {
    readSubscription: async () => ({ auth: "subscription", status: "unknown", identity }),
  });
  const notice = () => turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT));
  await resumer.onTurnEnded(notice(), api);
  await resumer.onTurnEnded(notice(), api);
  assert.equal((await store.list())[0]?.identity, "account-a");
  identity = "account-b";
  await resumer.onTurnEnded(notice(), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["m1 canceled/account_changed"]);
});

test("a turn event acts on the reservation it read, even moved, and not on one that replaced it", async () => {
  for (const [meanwhile, kept] of [["moved", false], ["replaced", true]] as const) {
    clock = START;
    const { api, resumer } = await setup({ a1: { provider: "codex" } });
    const earlier = (await recorded()).length;
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    // While the finished turn's handler reads the agent, the tick postpones the reservation, or
    // a later stop replaces it.
    const ref = api.agents.ref;
    api.agents.ref = (id) => {
      const handle = ref(id);
      const refresh = handle.refresh;
      return Object.assign(handle, {
        refresh: async () => {
          await store.update("a1", (job) => job && { ...job, dueAt: "2026-10-06T06:00:00.000Z", ...(meanwhile === "replaced" ? { id: "newer" } : {}) });
          return refresh();
        },
      });
    };
    await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
    api.agents.ref = ref;
    assert.equal((await store.list()).length, kept ? 1 : 0, meanwhile);
    assert.deepEqual((await recorded()).slice(earlier), kept ? [] : ["a1 canceled/turn_finished"], meanwhile);
    await store.update("a1", () => null);
  }
});

test("a new message still cancels at a limit when the reservation changed while the agent was read", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), "For the earlier request.");
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  const ref = api.agents.ref;
  api.agents.ref = (id) => {
    const handle = ref(id);
    const refresh = handle.refresh;
    return Object.assign(handle, {
      refresh: async () => {
        await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), "2026-10-06T05:20:00.000Z");
        return refresh();
      },
    });
  };
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  api.agents.ref = ref;
  const [job] = await store.list();
  assert.deepEqual([job?.baseline, job?.note, job?.userChosenTime], ["2026-10-06T03:30:00.000Z", undefined, undefined]);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a new message cancels at a limit even when no new reservation can be planned", async () => {
  let readable = true;
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } }, { readSettings: async () => (readable ? DEFAULT_PROVIDER_SETTINGS : null) });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  readable = false;
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a reservation saved before ids existed gets one that stays until it is stored", async () => {
  const row = { agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: null, attempts: 0, state: "pending", enabled: true, retries: 0 };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [row] }));
  const first = (await store.list())[0]!.id;
  assert.equal((await store.list())[0]!.id, first);
  await store.update("a1", (job) => job && { ...job, enabled: false });
  const saved = JSON.parse(await readFile(join(dir, "jobs.json"), "utf8")) as { jobs: Array<{ id?: string }> };
  assert.equal(saved.jobs[0]!.id, first);
});

test("a limit after a continue being sent counts it as sent", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a1", (job) => job && { ...job, state: "sending" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.deepEqual([job?.state, job?.attempts], ["pending", 1]);
});

test("archiving or an API route leaves a continue being sent with its claim", async () => {
  let route: "subscription" | "api" = "subscription";
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => (route === "api" ? { auth: "api", status: "unknown" } : { auth: "subscription", status: "ready", identity: "account-model" }),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a1", (job) => job && { ...job, state: "sending" });
  await resumer.forget("a1");
  assert.equal((await store.list())[0]?.state, "sending", "archived");
  route = "api";
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.state, "sending", "API route");
  assert.deepEqual(await recorded(), []);
});

test("turning a provider off cancels its reservation even if it moved meanwhile", async () => {
  let off = false;
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: off ? ["codex"] : [] }),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  off = true;
  // The user moves it between the list read and the cancel.
  const shown = await pinOf(store, "a1");
  const list = store.list;
  store.list = async () => {
    const jobs = await list();
    store.list = list;
    await resumer.reschedule("a1", shown, "2026-10-06T05:40:00.000Z");
    return jobs;
  };
  await resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/provider_off"]);
});

test("the continue is steered into a turn that starts after the last check", async () => {
  const { api, sendOptions, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sendOptions, [{ activeTurnBehavior: "steer" }]);
});

test("a sent continue drops the user's time with its note", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), "2026-10-06T05:30:00.000Z");
  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  const [row] = await store.list();
  assert.deepEqual([row?.state, row?.userChosenTime], ["sent", undefined]);
});

test("a due reservation waits while a turn the user did not start runs, without reading usage", async () => {
  let reads = 0;
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => { reads += 1; return { auth: "subscription", status: "ready", identity: "account-model" }; },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  reads = 0;
  agents.set("a1", { provider: "codex", status: "running" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal(reads, 0);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);

  agents.set("a1", { provider: "codex" });
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

test("a message recorded only after its turn started still replaces the reservation when the turn stops", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), "For the earlier request.");
  await resumer.onTurnStarted("a1", api);
  assert.equal((await store.list()).length, 1, "the message was not recorded yet");

  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.baseline, "2026-10-06T03:30:00.000Z");
  assert.equal(job?.note, undefined);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1, "the new reservation continues");
});

test("a newer message seen only at fire time cancels the schedule", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  // The turn_started hook was missed (e.g. plugin reload); the snapshot still shows the message.
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T04:00:00.000Z" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("an agent waiting for permission or starting is left alone", async () => {
  for (const state of [
    { pendingPermissions: [{ id: "p1" }] },
    { attentionReason: "permission" },
    { status: "initializing" },
  ] as Array<Partial<PaseoAgent>>) {
    const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    agents.set("a1", { provider: "codex", ...state });
    advance(3 * 60 * MINUTE);
    await resumer.tick();
    assert.deepEqual(sent, [], JSON.stringify(state));
    clock = START;
  }
  assert.deepEqual(await recorded(), ["a1 canceled/permission", "a1 canceled/permission", "a1 canceled/agent_busy"]);
});

// Paseo releases an idle runtime after an hour and stores the agent as closed; a send
// reopens its saved session. A daemon shutdown leaves agents closed the same way.
test("a closed agent is continued at its reset", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" }, m1: { provider: "claude" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  agents.set("a1", { provider: "codex", status: "closed" });
  agents.set("m1", { provider: "claude", status: "closed" });
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["a1", "m1"]);
  assert.deepEqual((await recorded()).sort(), ["a1 continued", "m1 continued"]);
});

test("context-limit and ordinary errors are not scheduled", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed("Codex ran out of room in the model's context window. Start a new thread.")),
    api,
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("prompt is too long: 212000 tokens > 200000 maximum")), api);
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude run failed")), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }), api);
  assert.deepEqual(await store.list(), []);
});

test("without a reset in the notice, the account's 5-hour usage window is used", async () => {
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:30:12.345Z" },
        { id: "seven_day", label: "Weekly", usedPct: 40, resetsAt: "2026-10-09T00:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T04:32:12.345Z");

  clock = new Date("2026-10-06T04:32:12.345Z");
  usage[0]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("only the usage entry of the agent's own account is used", async () => {
  // Paseo lists every account it has seen; another agent's account may come first.
  const usage = [
    { providerId: "claude", displayName: `Claude (${SUB_EMAIL})`, windows: [{ id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }] },
    { providerId: "claude", displayName: `Claude (${MAIN_EMAIL.toUpperCase()})`, windows: [{ id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" }] },
    { providerId: "codex", displayName: "Codex (opencode@example.com)", windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T03:40:00.000Z" }] },
    { providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`, windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:50:00.000Z" }] },
  ];
  const { api, resumer } = await setup({ m1: { provider: "claude" }, a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  const jobs = Object.fromEntries((await store.list()).map((job) => [job.agentId, job.resetAt]));
  assert.deepEqual(jobs, { m1: "2026-10-06T04:30:00.000Z", a1: "2026-10-06T04:50:00.000Z" });
});

test("an account that cannot be identified falls back to the 15-minute recheck", async () => {
  const usage = [{ providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" }] }];
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, { usage, claudeConfigDir: join(dir, "signed-out") });
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  const [job] = await store.list();
  assert.equal(job?.resetAt, null);
  assert.equal(job?.dueAt, "2026-10-06T03:15:00.000Z", "unknown reset rechecks in 15 minutes");
});

test("an unknown reset rechecks in 15 minutes and follows a window that appeared", async () => {
  const usage: FakeOptions["usage"] = [];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T03:15:00.000Z");

  usage.push({ providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`, windows: [{ id: "primary", label: "Session", usedPct: 100, resetsAt: "2026-10-06T05:00:00.000Z" }] });
  advance(15 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T05:02:00.000Z");

  clock = new Date("2026-10-06T05:02:00.000Z");
  usage[0]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("the schedule survives a restart and runs once a hook supplies the API", async () => {
  const first = await setup({ a1: { provider: "codex" } });
  await first.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), first.api);

  advance(5 * 60 * MINUTE);
  const restarted = createResumer({ store: createJobStore(join(dir, "jobs.json")), now: () => clock, readSubscription: first.readSubscription });
  await restarted.recover();
  await restarted.tick();
  assert.deepEqual(first.sent, [], "no API before a hook");

  await restarted.attach(first.api);
  assert.deepEqual(first.sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a continue that hits the limit again is rescheduled, a normal turn clears the job", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);

  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.state, "pending");
  assert.equal(job?.attempts, 1);

  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 continued", "a1 canceled/turn_finished"], "the second stop's reservation was still pending");
});

test("a turn that finishes on its own before the continue is recorded as canceled", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/turn_finished"]);
});

test("archiving an agent records its pending reservation, but not a continue already sent", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, a2: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a2", (job) => job && { ...job, state: "sent" });
  await resumer.forget("a1");
  await resumer.forget("a2");
  await resumer.forget("a3");
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/archived"]);
});

test("startup scan schedules a Codex agent that hit its limit before the plugin ran", async () => {
  const updatedAt = "2026-10-06T07:06:29.999Z";
  clock = new Date("2026-10-06T07:10:00.000Z");
  const notice =
    "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 6:51 PM.";
  const { sent, resumer } = await setup({
    c1: { provider: "codex", status: "error", lastError: notice, updatedAt },
  });

  const expected = new Date(updatedAt);
  expected.setHours(18, 51, 0, 0);
  if (expected.getTime() <= Date.parse(updatedAt)) expected.setDate(expected.getDate() + 1);
  const [job] = await store.list();
  assert.equal(job?.resetAt, expected.toISOString());
  assert.equal(job?.dueAt, new Date(expected.getTime() + 2 * MINUTE).toISOString());

  clock = new Date(expected.getTime() + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "c1", text: CONTINUE_PROMPT }]);
});

test("startup scan plans a stop after a sent continue, counting it, but not over a pending reservation", async () => {
  clock = new Date("2026-10-06T07:10:00.000Z");
  const row = { agentId: "c1", provider: "codex", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z", attempts: 1, enabled: true, retries: 0 };
  await store.update("c1", () => ({ ...row, state: "sent" }));
  await store.update("c3", () => ({ ...row, agentId: "c3", state: "sending" }));
  const waiting = { ...row, id: "c2-waiting", agentId: "c2", dueAt: "2026-10-06T09:00:00.000Z", state: "pending" as const };
  await store.update("c2", () => waiting);
  const stopped = { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt: "2026-10-06T07:06:29.999Z" } as const;
  await setup({ c1: stopped, c2: stopped, c3: stopped });
  const jobs = await store.list();
  const c1 = jobs.find((job) => job.agentId === "c1");
  assert.deepEqual([c1?.state, c1?.attempts], ["pending", 2]);
  assert.deepEqual(jobs.find((job) => job.agentId === "c2"), waiting);
  assert.equal(jobs.find((job) => job.agentId === "c3")?.state, "sending", "nor over a continue being sent");
});

test("startup scan finds a Claude closing notice and ignores everything else", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const recent = "2026-10-06T03:05:00.000Z";
  await setup(
    {
      m1: { provider: "claude", status: "idle", updatedAt: recent },
      s1: { provider: "claude-sub", status: "error", lastError: CODEX_LIMIT, updatedAt: recent },
      e1: { provider: "codex", status: "error", lastError: "Codex turn failed", updatedAt: recent },
      o1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt: "2026-10-05T15:05:00.000Z" },
      i1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt: "2026-10-05T15:15:00.000Z" },
      p1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt: recent, attentionReason: "permission" },
    },
    {
      timelines: { m1: claudeNotice(CLAUDE_LIMIT), s1: claudeNotice(CLAUDE_LIMIT) },
      readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude-sub"] }),
    },
  );
  const jobs = await store.list();
  // s1's provider is turned off. o1 stopped 12h05m before the scan, i1 11h55m before: only the 12-hour window counts.
  assert.deepEqual(jobs.map((job) => job.agentId), ["m1", "i1"]);
  assert.equal(jobs[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("startup scan recovers unseen limit stops in background workspaces and sends to the existing agents", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const updatedAt = "2026-10-06T03:05:00.000Z";
  const { sent, resumer } = await setup({
    c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt },
    m1: { provider: "claude", status: "idle", updatedAt },
    off: { provider: "claude-sub", status: "error", lastError: CLAUDE_LIMIT, updatedAt },
  }, {
    backgroundAgents: ["c1", "m1", "off"],
    timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
    readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude-sub"] }),
  });
  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["c1", "m1"]);
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["c1", "m1"]);
  assert.ok(sent.every((message) => message.text === CONTINUE_PROMPT));
});

test("startup scan does not hide unrelated discovery failures by retrying a narrower list", async () => {
  const { listCalls } = await setup({
    c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
  }, { listError: new Error("Connection lost") });
  assert.equal(listCalls.length, 1);
  assert.deepEqual(await store.list(), []);
});

/** The client's own class is not exported to plugins; the name is what a caller can see. */
const daemonClosed = (message: string) => Object.assign(new Error(message), { name: "DaemonConnectionError" });

test("a scan cut off by the daemon closing is information, and the tick after it still runs", async () => {
  const dueJob = { version: 1, jobs: [{
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:30:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending",
  }] };
  for (const closed of [
    daemonClosed("Transport not connected"),
    new Error("Daemon client closed"),
    new Error("Transport not connected (status: disconnected)"),
  ]) {
    await writeFile(join(dir, "jobs.json"), JSON.stringify(dueJob));
    const errors: unknown[][] = [];
    const lines: string[] = [];
    const originalError = console.error, originalLog = console.log;
    console.error = (...line: unknown[]) => { errors.push(line); };
    console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
    let sent: Array<{ agentId: string; text: string }>;
    try {
      ({ sent } = await setup({ a1: { provider: "codex" } }, { listError: closed }));
    } finally {
      console.error = originalError;
      console.log = originalLog;
    }
    assert.deepEqual(errors, [], `${closed.message} is not an error`);
    assert.equal(lines.some((line) => line.includes("startup scan stopped")), true, lines.join("\n"));
    assert.equal(lines.some((line) => line.includes("failed")), false, lines.join("\n"));
    assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }], "the tick still runs");
  }
});

/** Runs `body` with console.error and console.log captured. */
async function capturingConsole<T>(body: () => Promise<T>): Promise<{ result: T; errors: unknown[][]; lines: string[] }> {
  const errors: unknown[][] = [];
  const lines: string[] = [];
  const originalError = console.error, originalLog = console.log;
  console.error = (...line: unknown[]) => { errors.push(line); };
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    return { result: await body(), errors, lines };
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
}

// A closed daemon connection says nothing about an agent, its workspace, its timeline or a send.
// No read that fails because of it may decide, record or report anything; the operation stops.

test("a workspace read cut off by the daemon closing plans nothing and is not an error", async () => {
  const { errors, lines } = await capturingConsole(() => setup({
    c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, workspaceId: "wks-bg" },
  }, { backgroundWorkspaces: ["wks-bg"], workspaceError: daemonClosed("Transport not connected") }));
  assert.deepEqual(errors, [], "a closed connection is not an error");
  assert.deepEqual(await store.list(), [], "no reservation from a workspace that was never read");
  assert.equal(lines.some((line) => line.includes("startup scan stopped")), true, lines.join("\n"));
});

test("a timeline read cut off by the daemon closing is not an error", async () => {
  const { errors, lines } = await capturingConsole(() => setup({ m1: { provider: "claude" } }, {
    timelines: { m1: claudeNotice(CLAUDE_LIMIT) }, timelineError: new Error("Daemon client closed"),
  }));
  assert.deepEqual(errors, []);
  assert.deepEqual(await store.list(), []);
  assert.equal(lines.some((line) => line.includes("startup scan stopped")), true, lines.join("\n"));
});

test("a turn end whose reads are cut off by the daemon closing settles quietly and plans nothing", async () => {
  const options: FakeOptions = {};
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, options);
  options.timelineError = daemonClosed("Transport not connected");
  const { errors } = await capturingConsole(() =>
    resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api));
  assert.deepEqual(errors, []);
  assert.deepEqual(await store.list(), []);
});

test("a due check cut off by the daemon closing leaves the reservation as it was", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [{
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:30:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending",
  }] }));
  const { result: { sent }, errors } = await capturingConsole(() =>
    setup({ a1: { provider: "codex" } }, { refreshError: daemonClosed("Transport not connected") }));
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, []);
  assert.deepEqual((await store.list()).map((job) => `${job.agentId} ${job.state}`), ["a1 pending"]);
  assert.deepEqual(await recorded(), [], "nothing is recorded for a check that never finished");
});

test("a continue whose send is cut off by the daemon closing keeps its claim for the restart to drop", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [{
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:30:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending",
  }] }));
  const { errors } = await capturingConsole(() =>
    setup({ a1: { provider: "codex" } }, { sendError: new Error("Daemon client closed") }));
  assert.deepEqual(errors, []);
  assert.deepEqual((await store.list()).map((job) => `${job.agentId} ${job.state}`), ["a1 sending"]);
  assert.deepEqual(await recorded(), [], "not recorded as could not be sent");
  const restarted = createResumer({ store, history, now: () => clock });
  await restarted.recover();
  assert.deepEqual(await recorded(), ["a1 interrupted"]);
});

test("a rescan after turning background agents on, cut off by the daemon closing, is not an error", async () => {
  const options: FakeOptions = {};
  const { resumer } = await setup({}, options);
  options.listError = daemonClosed("Transport not connected");
  const { errors } = await capturingConsole(() => resumer.scanIfAttached());
  assert.deepEqual(errors, []);
});

test("lists cut off by the daemon closing fail as requests and leave no unhandled rejection", async () => {
  const options: FakeOptions = {};
  const { api, resumer } = await setup({}, options);
  options.providerSnapshot = () => { throw daemonClosed("Transport not connected"); };
  options.refreshError = daemonClosed("Transport not connected");
  await history.append({ agentId: "gone", provider: "codex", outcome: "continued", at: clock.toISOString() } as never);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    // No reservation: nothing else would read the provider names.
    await resumer.listScheduled(api).catch(() => undefined);
    await resumer.listHistory(api).catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled.map(String), []);
});

test("any other scan failure is still logged as an error", async () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...line: unknown[]) => { errors.push(line); };
  try {
    await setup({ c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT } }, { listError: new Error("Connection lost") });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(String(errors[0]![0]), /startup scan failed/);
  assert.match(String(errors[0]![1]), /Connection lost/);
});

test("startup scan keeps a job that already exists", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  await store.update("c1", () => ({
    agentId: "c1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:20:00.000Z",
    baseline: null,
    attempts: 3,
    state: "pending",
    enabled: true,
    retries: 0,
  }));
  await setup({ c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt: "2026-10-06T03:05:00.000Z" } });
  const [job] = await store.list();
  assert.equal(job?.attempts, 3);
  assert.equal(job?.dueAt, "2026-10-06T03:20:00.000Z");
});

test("a background agent gets no reservation while the background switch is off", async () => {
  const { api, resumer } = await setup({ bg: { provider: "codex", background: true } });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
});

test("with the background switch on, a background agent is reserved like any other", async () => {
  const on = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup({ bg: { provider: "codex", background: true } }, { readSettings: async () => on });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.background, true);
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  const [shown] = await resumer.listScheduled(api);
  assert.equal(shown?.background, true);
});

test("a background workspace counts like a background agent", async () => {
  const settings = { ...DEFAULT_PROVIDER_SETTINGS };
  const off = await setup({ w1: { provider: "codex", workspaceId: "wks-bg" } }, {
    readSettings: async () => settings,
    backgroundWorkspaces: ["wks-bg"],
  });
  await off.resumer.onTurnEnded(turnEnded("w1", "codex", failed(CODEX_LIMIT)), off.api);
  assert.deepEqual(await store.list(), [], "no reservation while the switch is off");

  const on = await setup({ w1: { provider: "codex", workspaceId: "wks-bg" } }, {
    readSettings: async () => ({ ...settings, resumeBackground: true }),
    backgroundWorkspaces: ["wks-bg"],
  });
  await on.resumer.onTurnEnded(turnEnded("w1", "codex", failed(CODEX_LIMIT)), on.api);
  assert.equal((await store.list())[0]?.background, true);
});

test("the startup scan skips background agents while the switch is off and includes them when on", async () => {
  const agents = {
    bg: { provider: "codex", status: "error" as const, lastError: CODEX_LIMIT, background: true },
    n: { provider: "codex", status: "error" as const, lastError: CODEX_LIMIT },
  };
  const off = await setup(agents, { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) });
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["n"]);
  assert.deepEqual(off.listCalls[0]?.filter?.includeBackground, true, "discovery stays inclusive");

  for (const job of await store.list()) await store.update(job.agentId, () => null);
  const on = await setup(agents, { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true }) });
  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["bg", "n"]);
  assert.deepEqual(on.listCalls[0]?.filter?.includeBackground, true);
});

test("the startup scan reads a workspace only for agents it could schedule", async () => {
  const old = new Date(clock.getTime() - 13 * 3_600_000).toISOString();
  const filtered = await setup({
    old: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt: old, workspaceId: "wks-1" },
    busy: { provider: "codex", status: "error", lastError: CODEX_LIMIT, activeTurn: { turnId: "t", startedAt: null }, workspaceId: "wks-1" },
    perm: { provider: "codex", status: "error", lastError: CODEX_LIMIT, attentionReason: "permission", workspaceId: "wks-1" },
  }, { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) });
  assert.equal(filtered.workspaceReads(), 0, "filtered agents do not read their workspace");
  assert.deepEqual(await store.list(), []);

  const eligible = await setup({
    ready: { provider: "codex", status: "error", lastError: CODEX_LIMIT, workspaceId: "wks-1" },
  }, { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) });
  assert.ok(eligible.workspaceReads() >= 1, "a scanned agent's workspace decides the background gate");
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["ready"]);
});

test("turning the background switch off sweeps pending background rows and leaves the rest", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup({
    bg: { provider: "codex", background: true },
    n: { provider: "codex" },
  }, { readSettings: async () => settings });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("n", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual((await store.list()).map((job) => [job.agentId, job.background]), [["bg", true], ["n", undefined]]);

  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  await resumer.reconcileProviders();
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["n"]);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("a due row saved without the background flag is canceled when its agent is background", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [{
    agentId: "bg", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:30:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending",
  }] }));
  const { sent } = await setup({ bg: { provider: "codex", background: true } }, { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check cancels a background row while its agent is in a turn", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, sent, resumer } = await setup({ bg: { provider: "codex", background: true, status: "running" } }, {
    readSettings: async () => settings,
  });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.background, true);
  // The switch is off without a sweep: the due check itself has to see it.
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  clock = new Date(job!.dueAt);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check cancels a background row that is turned off instead of skipping it", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup({ bg: { provider: "codex", background: true } }, { readSettings: async () => settings });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("bg", await pinOf(store, "bg"), false);
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  clock = new Date((await store.list())[0]!.dueAt);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check cancels a background row even when its agent is gone", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, agents, resumer } = await setup({ bg: { provider: "codex", background: true } }, { readSettings: async () => settings });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  agents.delete("bg");
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  clock = new Date((await store.list())[0]!.dueAt);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check reads a row without the background flag from its background workspace before a turn", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [{
    agentId: "w1", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:30:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending",
  }] }));
  const { sent } = await setup({ w1: { provider: "codex", status: "running", workspaceId: "wks-bg" } }, {
    readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }), backgroundWorkspaces: ["wks-bg"],
  });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["w1 canceled/background_off"]);
});

test("Resume now cancels a background row while its agent is in a turn", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, sent, resumer } = await setup({ bg: { provider: "codex", background: true, status: "running" } }, {
    readSettings: async () => settings,
  });
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  assert.deepEqual(await resumer.resumeNow(api, "bg", await pinOf(store, "bg")), { result: "canceled", reason: "background_off" });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off (manual)"]);
});

test("enabling the background switch rescans only once the API is attached", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS };
  const agents = { bg: { provider: "codex", status: "error" as const, lastError: CODEX_LIMIT, background: true } };
  const { resumer } = await setup(agents, { readSettings: async () => settings });
  assert.deepEqual(await store.list(), [], "the startup scan skipped it while off");

  const detached = createResumer({ store: createJobStore(join(dir, "detached.json")), readSettings: async () => settings });
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await detached.scanIfAttached();
  const detachedStore = createJobStore(join(dir, "detached.json"));
  assert.deepEqual(await detachedStore.list(), [], "nothing is scanned before the API attaches");

  await resumer.scanIfAttached();
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["bg"]);
});

test("a workspace that cannot be read leaves the agent's own flag to decide, logged once", async () => {
  const on = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...line: unknown[]) => { errors.push(line); };
  let result;
  try {
    result = await setup({
      bg: { provider: "codex", background: true, workspaceId: "wks-1" },
      plain: { provider: "codex", workspaceId: "wks-1" },
      other: { provider: "codex", workspaceId: "wks-1" },
    }, { readSettings: async () => on, workspaceFailure: true });
    for (const id of ["bg", "plain", "other"]) {
      await result.resumer.onTurnEnded(turnEnded(id, "codex", failed(CODEX_LIMIT)), result.api);
    }
  } finally {
    console.error = original;
  }
  assert.deepEqual((await store.list()).map((job) => [job.agentId, job.background]), [["bg", true], ["plain", undefined], ["other", undefined]]);
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(String(errors[0]![0]), /could not read workspace wks-1/);
});

test("a job turned off is skipped at its time and leaves the list", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex", title: "Fix login", workspaceId: "background-workspace" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [shown] = await resumer.listScheduled(api);
  assert.equal(shown?.title, "Fix login");
  assert.equal(shown?.workspaceId, "background-workspace", "composer placement follows the agent's workspace");
  assert.equal(shown?.enabled, true, "scheduled jobs start turned on");

  assert.equal(await resumer.setEnabled("a1", await pinOf(store, "a1", shown!.dueAt), false), true);
  assert.equal((await resumer.listScheduled(api))[0]?.enabled, false);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await resumer.listScheduled(api), []);
  assert.deepEqual(await recorded(), ["a1 skipped"]);
  const [row] = await resumer.listHistory(api);
  assert.equal(row?.title, "Fix login", "the live agent names a result recorded without a title");
  assert.equal(row?.workspaceId, "background-workspace");
});

test("a job turned back on before its time still continues", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), false);
  await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), true);
  await resumer.setAllEnabled(false, [{ agentId: "a1", ...(await pinOf(store, "a1", dueAt)) }]);
  await resumer.setAllEnabled(true, [{ agentId: "a1", ...(await pinOf(store, "a1", dueAt)) }]);
  assert.deepEqual(await recorded(), [], "toggles are not results");
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

test("a turned-off job is still canceled by a manual message", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", await pinOf(store, "a1", (await store.list())[0]!.dueAt), false);
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T04:00:00.000Z" });
  await resumer.onTurnStarted("a1", api);
  assert.deepEqual(await resumer.listScheduled(api), []);
});

test("toggling a job that ran or changed reports no change", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  assert.equal(await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T09:00:00.000Z"), false), false, "stale dueAt");
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), false), false, "already sent");
  assert.equal(await resumer.setEnabled("missing", await pinOf(store, "missing", dueAt), false), false);
});

test("jobs saved before the toggle existed load as turned on", async () => {
  const { writeFile } = await import("node:fs/promises");
  const legacy = { agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T03:15:00.000Z", baseline: null, attempts: 0, state: "pending" };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  assert.equal((await store.list())[0]?.enabled, true);
});

/** This host resumes Claude only through Claude Main. */
const LOCAL_PROVIDERS: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude", "claude-sub"] };
const CLAUDE_MAIN_OFF: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude-main"] };

test("with only Claude Main on, only it resumes, using its own account windows", async () => {
  const usage = [
    { providerId: "claude", displayName: `Claude (${SUB_EMAIL})`, windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }] },
    { providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "seven_day", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" }] },
  ];
  const { api, sent, resumer } = await setup({
    m1: { provider: "claude-main" }, c1: { provider: "claude" }, s1: { provider: "claude-sub" },
  }, {
    readSettings: async () => LOCAL_PROVIDERS,
    usage,
  });
  for (const [id, provider] of [["m1", "claude-main"], ["c1", "claude"], ["s1", "claude-sub"]]) {
    await resumer.onTurnEnded(turnEnded(id!, provider!, failed("Usage limit reached")), api);
  }
  const [job] = await store.list();
  assert.equal((await store.list()).length, 1);
  assert.equal(job?.agentId, "m1");
  assert.equal(job?.dueAt, "2026-10-09T00:02:00.000Z");
  advance(Date.parse(job!.dueAt) - clock.getTime());
  usage[1]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId), ["m1"]);
});

test("startup recovery understands Claude Main's closing notice", async () => {
  await setup({ m1: { provider: "claude-main" } }, {
    readSettings: async () => LOCAL_PROVIDERS,
    timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
  });
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("turning a provider off cancels its pending reservations, including ones turned off in the list", async () => {
  let selection = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" }, m2: { provider: "claude-main" }, c1: { provider: "codex" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("m2", "claude-main", failed(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("c1", "codex", failed(CODEX_LIMIT)), api);
  const m2 = (await store.list()).find((job) => job.agentId === "m2")!;
  assert.equal(await resumer.setEnabled("m2", await pinOf(store, "m2", m2.dueAt), false), true);
  selection = CLAUDE_MAIN_OFF;
  await resumer.reconcileProviders();
  await resumer.reconcileProviders();
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["c1"]);
  selection = DEFAULT_PROVIDER_SETTINGS;
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId), ["c1"]);
  assert.deepEqual(await recorded(), ["m1 canceled/provider_off", "m2 canceled/provider_off", "c1 continued"]);
});

test("turning a provider back on restores nothing; its next limit stop is scheduled", async () => {
  let selection = CLAUDE_MAIN_OFF;
  const { api, resumer } = await setup({ m1: { provider: "claude-main" } }, { readSettings: async () => selection });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  selection = DEFAULT_PROVIDER_SETTINGS;
  await resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  assert.equal((await store.list())[0]?.agentId, "m1");
});

test("a reservation whose provider no longer runs a supported CLI is canceled at its time", async () => {
  const { api, sent, resumer } = await setup({ r1: { provider: "codex-reserve" } });
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  const config = api.config.get;
  api.config.get = async () => {
    const current = await config();
    return { ...current, config: { ...current.config, providers: { ...current.config.providers, "codex-reserve": { extends: "pi" } } } } as Awaited<ReturnType<typeof config>>;
  };
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["r1 canceled/unsupported_cli"]);
});

test("saving with a provider turned off cancels its reservations", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup({ m1: { provider: "claude-main" } }, { readSettings: async () => selection });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  selection = CLAUDE_MAIN_OFF;
  await resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("delivery checks the latest settings even when a settings notification was missed", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup({ m1: { provider: "claude-main" } }, { readSettings: async () => selection });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  selection = CLAUDE_MAIN_OFF;
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["m1 canceled/provider_off"]);
});

test("unreadable settings pause saved jobs and never fall back to the defaults", async () => {
  let selection: ProviderSettings | null = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup({ m1: { provider: "claude-main" }, c1: { provider: "claude" } }, { readSettings: async () => selection });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  selection = null;
  await resumer.onTurnEnded(turnEnded("c1", "claude", failed(CLAUDE_LIMIT)), api);
  await resumer.reconcileProviders();
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 0);
  assert.equal((await store.list())[0]?.agentId, "m1");
  assert.deepEqual(await recorded(), []);
  selection = LOCAL_PROVIDERS;
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId), ["m1"]);
});

test("the provider's switch is checked again if it changes while the due agent is loaded", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup({ m1: { provider: "claude-main" } }, { readSettings: async () => selection });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  const originalRef = api.agents.ref;
  api.agents.ref = (id) => {
    const handle = originalRef(id);
    return Object.assign(handle, {
      refresh: async () => {
        selection = CLAUDE_MAIN_OFF;
        return { agent: { id, provider: "claude-main", status: "idle", lastUserMessageAt: "2026-10-06T02:00:00.000Z", pendingPermissions: [] }, project: null };
      },
    });
  };
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("a provider built on Claude inherits its CLI home unless it overrides it", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude-main" } }, {
    readSettings: async () => LOCAL_PROVIDERS,
    claudeAliasEnv: {},
    usage: [{ providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }] }],
  });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed("Usage limit reached")), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T04:00:00.000Z");
});

test("a provider's own CLI home takes precedence over the base home", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude-main" } }, {
    readSettings: async () => LOCAL_PROVIDERS,
    claudeAliasEnv: { CLAUDE_CONFIG_DIR: join(dir, "claude-sub") },
    usage: [
      { providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }] },
      { providerId: "claude", displayName: `Claude (${SUB_EMAIL})`, windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" }] },
    ],
  });
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed("Usage limit reached")), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T04:30:00.000Z");
});

test("Antigravity 5h limit: schedules reset + 2 minutes and continues the same agent", async () => {
  const { api, sent, resumer } = await setup({ g1: { provider: "antigravity" } });
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal(job?.resetAt, "2026-10-06T05:00:00.000Z");

  advance(2 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);

  advance(2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "g1", text: CONTINUE_PROMPT }]);
});

test("Antigravity limit without a reset in the notice retries the continue in 15 minutes", async () => {
  const usage = [
    {
      providerId: "antigravity",
      displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
      windows: [{ id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" }],
    },
  ];
  const { api, resumer } = await setup({ g1: { provider: "antigravity" } }, { usage });
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed("RESOURCE_EXHAUSTED: Quota exceeded")), api);
  const [job] = await store.list();
  assert.equal(job?.resetAt, null);
  assert.equal(job?.dueAt, "2026-10-06T03:15:00.000Z");
  assert.equal(job?.retries, 1);
});

test("Antigravity continues at the notice's reset without spawning agy", async () => {
  let spawns = 0;
  const readSubscription = createSubscriptionReader({ run: async () => { spawns++; throw new Error("must not spawn agy"); } });
  const { api, sent, resumer } = await setup({ g1: { provider: "antigravity" } }, { readSubscription });
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal(job?.waiting, undefined);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "g1", text: CONTINUE_PROMPT }]);
  assert.equal(spawns, 0);
});

test("startup scan schedules an Antigravity agent that hit its limit before the plugin ran", async () => {
  const { api, resumer } = await setup({
    g1: {
      provider: "antigravity",
      status: "error",
      lastError: ANTIGRAVITY_LIMIT,
      updatedAt: "2026-10-06T02:50:00.000Z",
    },
  });
  await resumer.attach(api);
  const [job] = await store.list();
  assert.equal(job?.agentId, "g1");
  assert.equal(job?.provider, "antigravity");
  assert.equal(job?.resetAt, "2026-10-06T04:50:00.000Z");
});

// Paseo 0.17 over agy ACP ends a 429 turn as completed, with the notice as the last answer only.
const ACP_LIMIT = "\n\u26a0 agent executor error: generating and executing: Error 429, Message: Individual quota reached. Resets in 2h., Status: RESOURCE_EXHAUSTED, Details: []\n";

test("startup scan finds an Antigravity limit that ended a turn as completed, but not one answered since", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const recent = "2026-10-06T03:05:00.000Z";
  const answered: AgentTimelineItem[] = [
    { type: "user_message", text: "Work on the task." },
    { type: "assistant_message", text: ACP_LIMIT },
    { type: "user_message", text: "Try again." },
    { type: "assistant_message", text: "Done." },
  ];
  const { timelineReads } = await setup(
    {
      g1: { provider: "antigravity-fast", status: "idle", updatedAt: recent },
      g2: { provider: "antigravity", status: "idle", updatedAt: recent },
      g3: { provider: "antigravity", status: "error", lastError: ANTIGRAVITY_LIMIT, updatedAt: recent },
      c1: { provider: "codex", status: "idle", updatedAt: recent },
    },
    { timelines: { g1: [{ type: "user_message", text: "Work on the task." }, { type: "assistant_message", text: ACP_LIMIT }], g2: answered } },
  );
  const jobs = await store.list();
  assert.deepEqual(jobs.map((job) => job.agentId).sort(), ["g1", "g3"]);
  assert.equal(jobs.find((job) => job.agentId === "g1")?.dueAt, "2026-10-06T05:07:00.000Z");
  assert.deepEqual([...new Set(timelineReads.map((read) => read.agentId))].sort(), ["g1", "g2", "g3"], "Codex idle timelines are not read");
});

test("an Antigravity reservation made before Paseo 0.17 split its model still continues, unless the model changed", async () => {
  const split = { model: "gemini-4-carbon-high", runtimeInfo: { provider: "antigravity", sessionId: "s1", model: "gemini-4-carbon", thinkingOptionId: "high" } } as Partial<PaseoAgent>;
  for (const [name, latest, expected] of [
    ["same model", split, { result: "sent" }],
    ["changed between the checks", { ...split, runtimeInfo: { ...split.runtimeInfo!, thinkingOptionId: "low" } }, { result: "canceled", reason: "model_changed" }],
  ] as const) {
    clock = START;
    await store.update("g1", () => null);
    let agents: Map<string, Partial<PaseoAgent>> | undefined;
    const readSubscription: SubscriptionReader = async () => {
      agents!.set("g1", { provider: "antigravity-fast", ...latest });
      return { auth: "subscription", status: "ready" };
    };
    const fake = await setup({ g1: { provider: "antigravity-fast", ...split } }, { readSubscription });
    agents = fake.agents;
    await store.update("g1", () => ({
      agentId: "g1", provider: "antigravity-fast", resetAt: null, dueAt: "2026-10-06T05:02:00.000Z", model: "gemini-4-carbon-high",
      baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: true, retries: 0,
    }));
    const outcome = await fake.resumer.resumeNow(fake.api, "g1", await pinOf(store, "g1", "2026-10-06T05:02:00.000Z"));
    assert.deepEqual(outcome, expected, name);
    assert.equal(fake.sent.length, expected.result === "sent" ? 1 : 0, name);
  }
});

test("an Antigravity provider can be turned off while another built on it resumes", async () => {
  const customSettings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["antigravity"] };
  const { api, resumer } = await setup(
    {
      g1: { provider: "antigravity-fast" },
      g2: { provider: "antigravity" },
    },
    { readSettings: async () => customSettings },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity-fast", failed("Resource exhausted")), api);
  await resumer.onTurnEnded(turnEnded("g2", "antigravity", failed("Resource exhausted")), api);

  const jobs = await store.list();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]?.agentId, "g1");
  assert.equal(jobs[0]?.provider, "antigravity-fast");
});

test("a weekly window still used up at send time postpones the continue to its reset", async () => {
  const usage: FakeOptions["usage"] = [{
    providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`,
    windows: [
      { id: "five_hour", label: "Session", usedPct: 10, resetsAt: "2026-10-06T08:00:00.000Z" },
      { id: "seven_day", label: "Weekly", usedPct: 90, resetsAt: "2026-10-09T00:00:00.000Z" },
    ],
  }];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z", "the notice decides the first time");
  usage[0]!.windows[1]!.usedPct = 100;

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-09T00:00:00.000Z");
  assert.equal(job?.dueAt, "2026-10-09T00:02:00.000Z");
  assert.equal(job?.attempts, 0, "a postponement is not a retry");
  assert.equal(job?.enabled, true);
  assert.equal(job?.state, "pending");
  assert.deepEqual(await recorded(), [], "a postponement is not a result");

  usage[0]!.windows[1]!.usedPct = 0;
  clock = new Date("2026-10-09T00:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: CONTINUE_PROMPT }]);
});

test("a Codex 5-hour window still used up at send time postpones the continue to its reset", async () => {
  const usage: FakeOptions["usage"] = [{
    providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`,
    windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T07:30:00.000Z" }],
  }];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);

  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T07:30:00.000Z");
  assert.equal(job?.dueAt, "2026-10-06T07:32:00.000Z");

  clock = new Date("2026-10-06T07:32:00.000Z");
  usage[0]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.equal(sent.length, 1, "the window has renewed by its own reset");
});

test("a 5-hour window that renews later but is not used up does not hold the continue", async () => {
  const usage = [{
    providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`,
    windows: [{ id: "five_hour", label: "5-hour", usedPct: 99, resetsAt: "2026-10-06T09:00:00.000Z" }],
  }];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("missing, unavailable and other-account usage hold the continue", async () => {
  const exhausted = [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" }];
  for (const [name, usage] of [
    ["no entries", []],
    ["unavailable", [{ providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`, status: "unavailable", windows: exhausted }]],
    ["another account", [{ providerId: "codex", displayName: "Codex (opencode@example.com)", windows: exhausted }]],
  ] as Array<[string, FakeOptions["usage"]]>) {
    clock = START;
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    clock = new Date("2026-10-06T05:02:00.000Z");
    await resumer.tick();
    assert.equal(sent.length, 0, name);
    assert.equal((await store.list())[0]?.waiting, "usage");
    await store.update("a1", () => null);
  }
});

test("an Antigravity continue is sent without reading usage", async () => {
  const usage = [{
    providerId: "antigravity", displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
    windows: [{ id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" }],
  }];
  const { api, sent, resumer, usageReads } = await setup({ g1: { provider: "antigravity" } }, { usage });
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.equal(usageReads(), 0);
});

test("a job turned off or replaced while usage is read is neither postponed nor sent", async () => {
  const usage = [{
    providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`,
    windows: [{ id: "five_hour", label: "5-hour", usedPct: 10, resetsAt: "2026-10-06T07:30:00.000Z" }],
  }];
  const replacement = {
    agentId: "a1", provider: "codex", resetAt: "2026-10-06T08:00:00.000Z", dueAt: "2026-10-06T08:02:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending" as const, enabled: true, retries: 0,
  };
  for (const [name, change] of [
    ["turned off", async (resumer: ReturnType<typeof createResumer>) => {
      await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), false);
    }],
    ["replaced", async () => {
      await store.update("a1", () => replacement);
    }],
  ] as Array<[string, (resumer: ReturnType<typeof createResumer>) => Promise<void>]>) {
    clock = START;
    let concurrent: (() => Promise<void>) | undefined;
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
      usage,
      duringListUsage: async () => {
        const run = concurrent;
        concurrent = undefined;
        await run?.();
      },
    });
    usage[0]!.windows[0]!.usedPct = 10;
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    usage[0]!.windows[0]!.usedPct = 100;
    concurrent = () => change(resumer);
    clock = new Date("2026-10-06T05:02:00.000Z");
    await resumer.tick();
    assert.deepEqual(sent, [], name);
    const [job] = await store.list();
    assert.notEqual(job?.dueAt, "2026-10-06T07:32:00.000Z", name);
    assert.deepEqual(await recorded(), [], name);
    await store.update("a1", () => null);
  }
});

test("rescheduling moves only the due time and turns the job on", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), false);
  const before = (await store.list())[0]!;

  const result = await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), "2026-10-06T07:00:00.000Z");

  assert.deepEqual(result, { changed: true, dueAt: "2026-10-06T07:00:00.000Z" });
  assert.deepEqual((await store.list())[0], { ...before, dueAt: "2026-10-06T07:00:00.000Z", enabled: true, userChosenTime: true });
  assert.deepEqual(await recorded(), [], "a time change is not a result");
});

test("a rescheduled job continues once, at its new time", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), "2026-10-06T05:30:00.000Z");

  clock = new Date("2026-10-06T05:29:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [], "not at the old time");

  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("rescheduling before the reset or more than a week out is refused with the reason", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = "2026-10-06T05:02:00.000Z";

  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-06T05:01:00.000Z"), {
    changed: false,
    reason: "too-early",
    earliest: "2026-10-06T05:02:00.000Z",
  });
  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-13T04:01:00.000Z"), { changed: false, reason: "too-late" });
  assert.equal((await store.list())[0]?.dueAt, dueAt, "a refused time leaves the job alone");

  assert.equal((await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-13T04:00:00.000Z")).changed, true, "7 days + 1 hour is allowed");
});

test("without a known reset, the earliest new time is a minute from now", async () => {
  const { resumer } = await setup({});
  await store.update("a1", () => ({
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null, attempts: 0, state: "pending", enabled: true, retries: 0,
  }));

  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T03:15:00.000Z"), "2026-10-06T03:00:30.000Z"), {
    changed: false,
    reason: "too-early",
    earliest: "2026-10-06T03:01:00.000Z",
  });
  assert.equal((await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T03:15:00.000Z"), "2026-10-06T03:01:00.000Z")).changed, true);
});

test("a reset with seconds is refused before its first whole minute and accepted at it", async () => {
  const { resumer } = await setup({});
  const dueAt = "2026-10-06T03:07:27.000Z";
  await store.update("a1", () => ({
    agentId: "a1", provider: "codex", resetAt: "2026-10-06T03:05:27.000Z", dueAt,
    baseline: null, attempts: 0, state: "pending", enabled: true, retries: 0,
  }));

  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-06T03:07:00.000Z"), {
    changed: false,
    reason: "too-early",
    earliest: "2026-10-06T03:08:00.000Z",
  });
  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-06T03:08:00.000Z"), {
    changed: true,
    dueAt: "2026-10-06T03:08:00.000Z",
  });
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T03:08:00.000Z");
});

test("rescheduling a job that moved, ran, or is being sent reports why nothing changed", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const shown = "2026-10-06T05:02:00.000Z";
  const plusTen = "2026-10-06T05:12:00.000Z";

  assert.equal((await resumer.reschedule("a1", await pinOf(store, "a1", shown), plusTen)).changed, true);
  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", shown), plusTen), { changed: false, reason: "changed" }, "a second +10m from the same screen");
  assert.deepEqual(await resumer.reschedule("missing", await pinOf(store, "missing", shown), plusTen), { changed: false, reason: "changed" });

  await store.update("a1", (job) => job && { ...job, state: "sending" });
  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", plusTen), "2026-10-06T05:22:00.000Z"), { changed: false, reason: "sending" });

  await store.update("a1", (job) => job && { ...job, state: "sent" });
  assert.deepEqual(await resumer.reschedule("a1", await pinOf(store, "a1", plusTen), "2026-10-06T05:22:00.000Z"), { changed: false, reason: "changed" });
});

test("after rescheduling, the toggle follows the new time", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), "2026-10-06T05:30:00.000Z");

  assert.equal(await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), false), false, "old time");
  assert.equal(await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:30:00.000Z"), false), true);

  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("turning all off or on changes only the pending jobs the screen showed", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, a2: { provider: "codex" }, a3: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  const shown = (await resumer.listScheduled(api)).map(({ agentId, id, dueAt }) => ({ agentId, id, dueAt }));
  await store.update("a2", (job) => job && { ...job, state: "sending" });
  await resumer.onTurnEnded(turnEnded("a3", "codex", failed(CODEX_LIMIT)), api);

  assert.equal(await resumer.setAllEnabled(false, shown), 1);
  const enabled = async () => Object.fromEntries((await store.list()).map((job) => [job.agentId, job.enabled]));
  assert.deepEqual(await enabled(), { a1: false, a2: true, a3: true }, "a sending job and one scheduled after the screen loaded stay on");

  assert.equal(await resumer.setAllEnabled(true, shown), 1);
  assert.deepEqual(await enabled(), { a1: true, a2: true, a3: true });
});

test("a usage lookup failure never authorizes an automatic continue", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
    duringListUsage: async () => { throw new Error("usage service offline"); },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("API auth never schedules even an explicit provider limit code", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => ({ auth: "api", status: "unknown" }),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "failed", error: { code: "usage_limit_reached", message: CODEX_LIMIT } }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), [], "nothing was reserved");
});

test("a reservation whose agent moves to API billing is recorded once, at a stop or at its time", async () => {
  let auth: SubscriptionCheck["auth"] = "subscription";
  const { api, resumer, sent } = await setup({ a1: { provider: "codex", title: "Fix login" }, a2: { provider: "codex" } }, {
    readSubscription: async () => auth === "api" ? { auth, status: "unknown" } : { auth, status: "ready", identity: "account-model" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  auth = "api";
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/api_route", "a2 canceled/api_route"]);
  assert.equal((await history.list())[1]?.title, "Fix login", "a stop that loaded the agent keeps its title");
});

test("a due-time attempt that finds API billing leaves a reservation moved meanwhile for its new time", async () => {
  let auth: SubscriptionCheck["auth"] = "subscription";
  let move = false;
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => {
      if (move) {
        move = false;
        // The user moves it while the tick looks the account up.
        await resumer.reschedule("a1", await pinOf(store, "a1"), "2026-10-06T07:00:00.000Z");
      }
      return auth === "api" ? { auth, status: "unknown" } : { auth, status: "ready", identity: "account-model" };
    },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const { id } = await pinOf(store, "a1");
  auth = "api";
  move = true;
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  const [job] = await store.list();
  assert.deepEqual([job?.id, job?.state, job?.dueAt], [id, "pending", "2026-10-06T07:00:00.000Z"]);
  assert.deepEqual(await recorded(), []);
  advance(60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/api_route"]);
});

test("a stop whose windows are not used up retries after 15, 30 and 60 minutes, then gives up", async () => {
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "account-model" }),
  });
  const stop = () => resumer.onTurnEnded(turnEnded("a1", "codex", failed("Your workspace is out of credits. Ask your workspace owner to refill in order to continue.")), api);
  await stop();
  for (const minutes of [15, 30, 60]) {
    const [job] = await store.list();
    assert.equal(job?.dueAt, new Date(clock.getTime() + minutes * MINUTE).toISOString());
    assert.equal(job?.waiting, undefined, "a retry is a planned continue, not a status check");
    advance(minutes * MINUTE);
    await resumer.tick();
    await stop();
  }
  assert.equal(sent.length, 3);
  assert.deepEqual(await store.list(), [], "a fourth stop with free windows gives up");
  assert.deepEqual(await recorded(), ["a1 continued", "a1 continued", "a1 continued", "a1 gave_up/retries"]);
});

test("the 24th automatic continue that hits a limit again gives up and is recorded", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await store.update("a1", () => ({
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:50:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 23, state: "sent", enabled: true, retries: 0,
  }));
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 gave_up/attempts"]);
});

test("a used-up window after a retry waits for its reset and starts the retries over", async () => {
  let check: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "account-model" };
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => check });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  advance(15 * MINUTE);
  await resumer.tick();
  check = { ...check, status: "limited", windows: [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-06T06:00:00.000Z" }] };
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T06:02:00.000Z");
  assert.equal(job?.retries, 0);
  assert.equal(sent.length, 1);
});

test("a notice schedules its reset despite unknown auth, but cannot authorize delivery", async () => {
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => unknownCheck() });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T05:00:00.000Z", "shown, not trusted");
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal((await store.list())[0]?.waiting, undefined);
  advance(4 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.attempts, 0, "status checks are not model retries");
});

test("a notice's reset stays evidence while auth is unknown, and continues once auth is verified ready", async () => {
  let check: SubscriptionCheck = unknownCheck();
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => check });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  check = { auth: "subscription", status: "ready", identity: "account-model" };
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a reservation saved by v1.2.0 continues after upgrading once its account is verified ready", async () => {
  const legacy = { agentId: "a1", provider: "codex", resetAt: "2026-10-06T02:50:00.000Z", dueAt: "2026-10-06T02:52:00.000Z", baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: true };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  const { resumer, sent } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "account-model" }),
  });
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a credits notice waits for the used-up window to reset, not for credits", async () => {
  let check: SubscriptionCheck = { auth: "subscription", status: "limited", identity: "workspace-model", windows: [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-06T04:00:00Z" }] };
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => check });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Your workspace is out of credits. Ask your workspace owner to refill in order to continue.")), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T04:02:00.000Z");
  assert.equal(job?.waiting, undefined);
  clock = new Date("2026-10-06T04:02:00Z");
  check = { ...check, status: "ready", windows: [{ id: "primary_window", usedPct: 0, resetAt: "2026-10-06T09:00:00Z" }] };
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
});

test("a job saved while waiting for credits loads as waiting for usage", async () => {
  const saved = { agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T03:15:00.000Z", baseline: null, attempts: 0, state: "pending", enabled: true, reason: "credits", waiting: "credits", renewable: false };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [saved] }));
  const [job] = await store.list();
  assert.equal(job?.waiting, "usage");
  assert.equal(job?.retries, 0);
});

test("changing workspace or model identity cancels a pending reservation", async () => {
  let identity = "original-workspace-model";
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity }),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  identity = "same-email-different-workspace-model";
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/account_changed"]);
});

test("each safety check that stops a due continue is recorded with its own reason", async () => {
  for (const [reason, change] of [
    ["agent_missing", null],
    ["archived", { archivedAt: "2026-10-06T04:00:00.000Z" }],
    ["provider_changed", { provider: "codex-reserve" }],
    ["model_changed", { model: "gpt-b" }],
  ] as Array<[string, Partial<PaseoAgent> | null]>) {
    clock = START;
    const { api, resumer, sent, agents } = await setup({ a1: { provider: "codex", model: "gpt-a" } });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    if (change) agents.set("a1", { provider: "codex", model: "gpt-a", ...change });
    else agents.delete("a1");
    advance(3 * 60 * MINUTE);
    await resumer.tick();
    assert.deepEqual(sent, [], reason);
    assert.equal((await recorded()).at(-1), `a1 canceled/${reason}`);
  }
  assert.equal((await recorded()).length, 4);
});

test("a continue that cannot be sent is recorded as failed and leaves no job, from the tick or Resume now", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, a2: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(api, async () => { throw new Error("socket closed"); });

  assert.deepEqual(await resumer.resumeNow(api, "a2", await pinOf(store, "a2", "2026-10-06T05:02:00.000Z")), { result: "send_failed" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a2 send_failed (manual)", "a1 send_failed"]);
});

test("a restart drops a continue left mid-send and records it once", async () => {
  await store.update("a1", () => ({
    agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T02:50:00.000Z",
    baseline: null, attempts: 0, state: "sending", enabled: true, retries: 0,
  }));
  const resumer = createResumer({ store, history, now: () => clock });
  await resumer.recover();
  await resumer.recover();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 interrupted"]);
});

test("history keeps the title recorded at the time once the agent is gone, and prefers the live one", async () => {
  const { api, resumer, agents } = await setup({
    a1: { provider: "codex", title: "Fix login", workspaceId: "w1" },
    a2: { provider: "codex", title: "Old name", workspaceId: "w2" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  agents.delete("a1");
  agents.set("a2", { provider: "codex", title: "  New name ", workspaceId: "w2" });
  const rows = await resumer.listHistory(api);
  assert.deepEqual(rows.map(({ agentId, title, workspaceId }) => ({ agentId, title, workspaceId })), [
    { agentId: "a2", title: "New name", workspaceId: "w2" },
    { agentId: "a1", title: "Fix login", workspaceId: null },
  ]);
});

test("history marks an archived agent so its conversation is not offered to open", async () => {
  const { api, resumer, agents } = await setup({
    a1: { provider: "codex", title: "Fix login", workspaceId: "w1" },
    a2: { provider: "codex", title: "Plan release", workspaceId: "w2" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "codex", title: "Fix login", workspaceId: "w1", archivedAt: "2026-10-06T03:30:00.000Z" });
  await resumer.forget("a1");
  agents.set("a2", { provider: "codex", title: "Plan release", workspaceId: "w2", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnStarted("a2", api);
  const rows = await resumer.listHistory(api);
  assert.deepEqual(rows.map(({ agentId, workspaceId, archived }) => ({ agentId, workspaceId, archived })), [
    { agentId: "a2", workspaceId: "w2", archived: false },
    { agentId: "a1", workspaceId: "w1", archived: true },
  ]);
});

test("list and history name a provider by its current label in Paseo, keeping its ID", async () => {
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex-reserve", title: "Fix login", workspaceId: "w1" } },
    { providerSnapshot: () => [{ provider: "codex-reserve", label: "Codex Reserve" }] },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
  const [shown] = await resumer.listScheduled(api);
  assert.equal(shown?.provider, "codex-reserve");
  assert.equal(shown?.providerLabel, "Codex Reserve");
  assert.equal("providerLabel" in (await store.list())[0]!, false, "the label is not stored");

  agents.set("a1", { provider: "codex-reserve", title: "Fix login", workspaceId: "w1", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnStarted("a1", api);
  const [row] = await resumer.listHistory(api);
  assert.equal(row?.provider, "codex-reserve");
  assert.equal(row?.providerLabel, "Codex Reserve");
  assert.equal("providerLabel" in (await history.list())[0]!, false, "the label is not stored");
});

test("a renamed provider shows its new label on the next refresh", async () => {
  let label = "Codex Reserve";
  const { api, resumer } = await setup(
    { a1: { provider: "codex-reserve" } },
    { providerSnapshot: () => [{ provider: "codex-reserve", label }] },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.equal((await resumer.listScheduled(api))[0]?.providerLabel, "Codex Reserve");
  label = "Codex Work";
  assert.equal((await resumer.listScheduled(api))[0]?.providerLabel, "Codex Work");
});

test("a provider Paseo no longer lists, or an unreadable snapshot, leaves rows without a label", async () => {
  const listed = await setup(
    { a1: { provider: "codex-reserve" } },
    { providerSnapshot: () => [] },
  );
  await listed.resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), listed.api);
  const [shown] = await listed.resumer.listScheduled(listed.api);
  assert.equal(shown?.provider, "codex-reserve");
  assert.equal("providerLabel" in shown!, false);

  const broken = await setup(
    { a2: { provider: "codex-reserve" } },
    { providerSnapshot: () => { throw new Error("daemon busy"); } },
  );
  await broken.resumer.onTurnEnded(turnEnded("a2", "codex-reserve", failed(CODEX_LIMIT)), broken.api);
  const brokenShown = (await broken.resumer.listScheduled(broken.api)).find((job) => job.agentId === "a2");
  assert.ok(brokenShown);
  assert.equal(brokenShown?.provider, "codex-reserve");
  assert.equal("providerLabel" in brokenShown!, false);

  broken.agents.set("a2", { provider: "codex-reserve", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await broken.resumer.onTurnStarted("a2", broken.api);
  const row = (await broken.resumer.listHistory(broken.api)).find((entry) => entry.agentId === "a2");
  assert.ok(row);
  assert.equal(row?.provider, "codex-reserve");
  assert.equal("providerLabel" in row!, false);
});

test("a missing or blank provider label is left off the row", async () => {
  for (const label of [undefined, "  "]) {
    clock = START;
    const { api, resumer } = await setup(
      { a1: { provider: "codex-reserve" } },
      { providerSnapshot: () => [{ provider: "codex-reserve", label }] },
    );
    await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
    const [shown] = await resumer.listScheduled(api);
    assert.equal(shown?.provider, "codex-reserve", String(label));
    assert.equal("providerLabel" in shown!, false, String(label));
    await store.update("a1", () => null);
  }
});

test("a result whose agent is gone still names its provider by its current label", async () => {
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex-reserve", title: "Fix login", workspaceId: "w1" } },
    { providerSnapshot: () => [{ provider: "codex-reserve", label: "Codex Reserve" }] },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  agents.delete("a1");
  const row = (await resumer.listHistory(api)).find((entry) => entry.agentId === "a1");
  assert.ok(row);
  assert.equal(row?.providerLabel, "Codex Reserve");
  assert.equal(row?.provider, "codex-reserve");
  assert.equal(row?.title, "Fix login");
  assert.equal(row?.workspaceId, null);
});

test("a history that cannot be written never stops a continue", async () => {
  const map = new Map(Object.entries({ a1: { provider: "codex" } as Partial<PaseoAgent> }));
  const fake = fakePaseo(map);
  const resumer = createResumer({
    store, now: () => clock, readSubscription: fake.readSubscription,
    history: { list: async () => [], append: async () => { throw new Error("disk full"); } },
  });
  await resumer.attach(fake.api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), fake.api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(fake.sent.length, 1);
  assert.equal((await store.list())[0]?.state, "sent");
});

test("Business raw response goes through auth, exact-model reset, persisted restart and recovery once", async () => {
  const home = join(dir, "codex");
  await signIn(home, "auth.json", { auth_mode: "chatgpt", tokens: { access_token: "private-access-token", account_id: "business-workspace" } });
  let available = false;
  const readSubscription = createSubscriptionReader({
    codex: async () => ({ account: { account: { type: "chatgpt" } }, config: { config: { model_provider: "openai" } }, authStatus: { authMethod: "chatgpt" } }),
    fetch: async () => new Response(JSON.stringify({
      account_id: "business-workspace", rate_limit_reached_type: { type: "workspace_member_credits_depleted" },
      spend_control: { reached: false }, credits: { has_credits: false },
      rate_limit: { primary_window: { used_percent: 100, reset_at: 1792160062 } },
      model_usage: { "gpt-6-astra": { available, available_at: "2026-10-06T04:00:22Z", credits_would_enable: true } },
    })),
  });
  const { api, resumer, sent } = await setup({ a1: { provider: "codex", model: "gpt-6-astra" } }, { readSubscription });
  resumer.rememberSession({ agentId: "a1", purpose: "interactive", env: { CODEX_HOME: home } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Your workspace is out of credits. Ask your workspace owner to refill in order to continue.")), api);
  const [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T04:00:22.000Z");
  assert.equal(job?.dueAt, "2026-10-06T04:02:22.000Z");
  assert.doesNotMatch(JSON.stringify(job), /private-access-token/);
  const restarted = createResumer({ store, now: () => clock, readSubscription });
  clock = new Date("2026-10-06T04:02:22Z");
  await restarted.attach(api);
  assert.deepEqual(sent, [], "timestamp passing is not recovery");
  available = true;
  advance(15 * MINUTE);
  await restarted.tick();
  await restarted.tick();
  assert.equal(sent.length, 1);
});

test("a continue already sent is cleared without a report when the next stop runs on API billing", async () => {
  let auth: SubscriptionCheck["auth"] = "subscription";
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => auth === "api" ? { auth, status: "unknown" } : { auth, status: "ready", identity: "account-model" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
  auth = "api";
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

test("a reservation switched back on while its skip is being decided is kept and sent", async () => {
  let duringSettings: (() => Promise<void>) | undefined;
  const { api, resumer, sent } = await setup({ a1: { provider: "codex" } }, {
    readSettings: async () => {
      const run = duringSettings;
      duringSettings = undefined;
      await run?.();
      return DEFAULT_PROVIDER_SETTINGS;
    },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), false);
  advance(3 * 60 * MINUTE);
  duringSettings = async () => { await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), true); };
  await resumer.tick();
  assert.deepEqual(await recorded(), [], "nothing was skipped");
  assert.equal((await store.list())[0]?.enabled, true);
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

test("history keeps result codes, not the log's wording", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "codex", status: "initializing" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  const saved = JSON.parse(await readFile(join(dir, "history.json"), "utf8")) as { entries: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(saved.entries[0]!).sort(), ["agentId", "at", "id", "outcome", "provider", "reason", "title"]);
  assert.equal(saved.entries[0]!.reason, "agent_busy");
});

// Resume now: the notice's reset is 05:00, so these reservations are due at 05:02.
const CODEX_DUE = "2026-10-06T05:02:00.000Z";
const ready: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "account-model" };

test("Resume now sends before the notice's reset once the account's usage is ready", async () => {
  for (const [provider, stop, timeline, dueAt] of [
    ["codex", failed(CODEX_LIMIT), undefined, CODEX_DUE],
    ["claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT), "2026-10-06T06:02:00.000Z"],
  ] as Array<[string, PluginTurnOutcome, AgentTimelineItem[] | undefined, string]>) {
    clock = START;
    const { api, sent, resumer } = await setup({ a1: { provider, title: "Fix login" } }, { readSubscription: async () => ready });
    await resumer.onTurnEnded(turnEnded("a1", provider, stop, timeline), api);
    assert.equal((await store.list())[0]?.dueAt, dueAt, provider);

    assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", dueAt)), { result: "sent" }, provider);
    assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }], provider);
    assert.equal((await store.list())[0]?.state, "sent", provider);
    assert.equal((await recorded()).at(-1), "a1 continued (manual)", provider);
    assert.equal((await history.list())[0]?.title, "Fix login", provider);
    clock = new Date(dueAt);
    await resumer.tick();
    assert.equal(sent.length, 1, `${provider}: the tick does not send it again`);
    await store.update("a1", () => null);
  }
});

test("Resume now is held while usage is used up, and leaves the reservation as it was", async () => {
  for (const [name, resetsAt, until] of [
    ["known reset", "2026-10-06T07:30:00.000Z", "2026-10-06T07:30:00.000Z"],
    ["unknown reset", null, null],
  ] as Array<[string, string | null, string | null]>) {
    clock = START;
    const usage: FakeOptions["usage"] = [{
      providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`,
      windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt }],
    }];
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    await resumer.setEnabled("a1", await pinOf(store, "a1", CODEX_DUE), false);
    const before = (await store.list())[0];

    assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "used_up", until }, name);
    assert.deepEqual(sent, [], name);
    assert.deepEqual((await store.list())[0], before, `${name}: time, switch and reset unchanged`);
    assert.deepEqual(await recorded(), [], `${name}: a hold is not a result`);
    await store.update("a1", () => null);
  }
});

test("Resume now is held without changes when the account or its usage cannot be verified", async () => {
  let check: SubscriptionCheck = ready;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => check });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = (await store.list())[0];

  check = unknownCheck();
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "unverified", waiting: "auth" });
  check = { auth: "subscription", status: "unknown", identity: "account-model" };
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "unverified", waiting: "usage" });
  assert.deepEqual(sent, []);
  assert.deepEqual((await store.list())[0], before);
  assert.deepEqual(await recorded(), []);
});

test("Resume now sends a reservation that is turned off or waiting for verification", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" }, a2: { provider: "codex" } }, { readSubscription: async () => ready });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", await pinOf(store, "a1", CODEX_DUE), false);
  await store.update("a2", () => ({
    agentId: "a2", provider: "codex", resetAt: null, dueAt: "2026-10-06T03:15:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: true, retries: 0, waiting: "usage",
  }));

  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "sent" });
  assert.deepEqual(await resumer.resumeNow(api, "a2", await pinOf(store, "a2", "2026-10-06T03:15:00.000Z")), { result: "sent" });
  assert.deepEqual(sent.map((message) => message.agentId), ["a1", "a2"]);
  assert.deepEqual(await recorded(), ["a1 continued (manual)", "a2 continued (manual)"]);
});

test("Resume now cancels on the same safety checks as an automatic continue", async () => {
  for (const [reason, change] of [
    ["new_message", { lastUserMessageAt: "2026-10-06T04:00:00.000Z" }],
    ["agent_busy", { status: "initializing" }],
    ["permission", { pendingPermissions: [{}] }],
    ["model_changed", { model: "gpt-b" }],
  ] as Array<[string, Partial<PaseoAgent>]>) {
    clock = START;
    const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex", model: "gpt-a" } });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    agents.set("a1", { provider: "codex", model: "gpt-a", ...change } as Partial<PaseoAgent>);

    assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "canceled", reason }, reason);
    assert.deepEqual(sent, [], reason);
    assert.deepEqual(await store.list(), [], reason);
    assert.equal((await recorded()).at(-1), `a1 canceled/${reason} (manual)`);
  }
  assert.equal((await recorded()).length, 4);
});

test("Resume now waits for a turn the user did not start and leaves the reservation", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  agents.set("a1", { provider: "codex", status: "running" });
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "busy" });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
});

test("Resume now cancels on API billing or a changed account", async () => {
  let check: SubscriptionCheck = ready;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" }, a2: { provider: "codex" } }, { readSubscription: async () => check });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);

  check = { auth: "api", status: "unknown" };
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "canceled", reason: "api_route" });
  check = { ...ready, identity: "another-account-model" };
  assert.deepEqual(await resumer.resumeNow(api, "a2", await pinOf(store, "a2", CODEX_DUE)), { result: "canceled", reason: "account_changed" });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/api_route (manual)", "a2 canceled/account_changed (manual)"]);
});

test("Resume now cancels a reservation whose provider is off or no longer runs a supported CLI", async () => {
  let selection = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" }, r1: { provider: "codex-reserve" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  const m1 = (await store.list()).find((job) => job.agentId === "m1")!;
  selection = CLAUDE_MAIN_OFF;
  const config = api.config.get;
  api.config.get = async () => {
    const current = await config();
    return { ...current, config: { ...current.config, providers: { ...current.config.providers, "codex-reserve": { extends: "pi" } } } } as Awaited<ReturnType<typeof config>>;
  };

  assert.deepEqual(await resumer.resumeNow(api, "m1", await pinOf(store, "m1", m1.dueAt)), { result: "canceled", reason: "provider_off" });
  assert.deepEqual(await resumer.resumeNow(api, "r1", await pinOf(store, "r1", CODEX_DUE)), { result: "canceled", reason: "unsupported_cli" });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["m1 canceled/provider_off (manual)", "r1 canceled/unsupported_cli (manual)"]);
});

test("Resume now reports a reservation that moved, is gone, or is being sent", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "changed" }, "nothing reserved");
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", "2026-10-06T05:12:00.000Z")), { result: "changed" }, "another time");
  await store.update("a1", (current) => current && { ...current, state: "sending" });
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "sending" });
  await store.update("a1", (current) => current && { ...current, state: "sent" });
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "changed" }, "already sent");
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), []);
});

test("Resume now does nothing while settings cannot be read", async () => {
  let selection: ProviderSettings | null = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { readSettings: async () => selection });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  selection = null;
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "unavailable" });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
});

test("a tick and Resume now on the same reservation send one continue", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let reads = 0;
  let bothReading!: () => void;
  const reading = new Promise<void>((resolve) => { bothReading = resolve; });
  let holdReads = false;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => {
      if (holdReads && ++reads === 2) bothReading();
      if (holdReads) await gate;
      return ready;
    },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date(CODEX_DUE);
  holdReads = true;

  const tick = resumer.tick();
  const manual = resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE));
  await reading;
  release();
  const [, result] = await Promise.all([tick, manual]);

  assert.equal(sent.length, 1);
  assert.ok(result.result === "sent" || result.result === "sending", result.result);
  assert.equal((await recorded()).length, 1);
});

test("Resume now that loses to a tick reports the continue as sending, or changed once it was sent", async () => {
  for (const [name, expected] of [["mid-send", "sending"], ["already sent", "changed"]] as const) {
    clock = START;
    // The tick reads usage at once; Resume now, called with its own API handle, waits for the tick.
    let releaseManual!: () => void;
    const manualRead = new Promise<void>((resolve) => { releaseManual = resolve; });
    let manualApi: ResumerApi | null = null;
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
      readSubscription: async (caller) => {
        if (caller === manualApi) await manualRead;
        return ready;
      },
    });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    overrideSend(api, async (text, original) => {
      if (name === "mid-send") await sendGate;
      return original(text);
    });
    clock = new Date(CODEX_DUE);

    const before = (await recorded()).length;
    manualApi = { ...api };
    const manual = resumer.resumeNow(manualApi, "a1", await pinOf(store, "a1", CODEX_DUE));
    const tick = resumer.tick();
    if (name === "already sent") await tick;
    else while ((await store.list())[0]?.state !== "sending") await new Promise((resolve) => setImmediate(resolve));
    releaseManual();
    assert.deepEqual(await manual, { result: expected }, name);
    releaseSend();
    await tick;

    assert.equal(sent.length, 1, name);
    assert.deepEqual((await recorded()).slice(before), ["a1 continued"], `${name}: the tick's send, recorded once`);
    await store.update("a1", () => null);
  }
});

test("Resume now sends an Antigravity continue before the notice's reset", async () => {
  const usage = [{
    providerId: "antigravity", displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
    windows: [{ id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" }],
  }];
  const { api, sent, resumer, usageReads } = await setup({ g1: { provider: "antigravity" } }, { usage });
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.ok(Date.parse(job!.resetAt!) > clock.getTime());

  assert.deepEqual(await resumer.resumeNow(api, "g1", await pinOf(store, "g1", job!.dueAt)), { result: "sent" });
  assert.equal(sent.length, 1);
  assert.equal(usageReads(), 0);
});

test("a limit hit again after Resume now is reserved like one after an automatic continue", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE));
  advance(MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.state, "pending");
  assert.equal(job?.attempts, 1);
  assert.equal(job?.enabled, true);
});

test("a custom continue prompt is sent by the tick and by Resume now", async () => {
  const custom = "Pick up where you left off.";
  for (const manual of [false, true]) {
    clock = START;
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
      readSubscription: async () => ready,
      readResumeSettings: async () => ({ ...DEFAULT_RESUME_SETTINGS, continuePrompt: custom }),
    });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    if (manual) {
      assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "sent" });
    } else {
      clock = new Date(CODEX_DUE);
      await resumer.tick();
    }
    assert.deepEqual(sent, [{ agentId: "a1", text: custom }], manual ? "Resume now" : "tick");
    await store.update("a1", () => null);
  }
});

test("prompt settings that cannot be read send the built-in prompt and hold nothing", async () => {
  const unreadable = [
    // index.server.ts answers an invalid file with null.
    async () => null,
    async (): Promise<ResumeSettings> => { throw new Error("EACCES"); },
  ];
  for (const readResumeSettings of unreadable) {
    clock = START;
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready, readResumeSettings });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    clock = new Date(CODEX_DUE);
    await resumer.tick();
    assert.deepEqual(sent, [{ agentId: "a1", text: CONTINUE_PROMPT }]);
    assert.equal((await store.list())[0]?.state, "sent", "no claim is left behind");
    await store.update("a1", () => null);
  }
});

test("unreadable provider switches still hold resumes while the prompt settings read fine", async () => {
  let providers: ProviderSettings | null = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => ready,
    readSettings: async () => providers,
    readResumeSettings: async () => ({ ...DEFAULT_RESUME_SETTINGS, continuePrompt: "Keep going." }),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  providers = null;
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "unavailable" });
  assert.equal((await store.list())[0]?.state, "pending");
});

const NOTE = "Run the migration tests before anything else.";
const withNote = (note: string) => continuePrompt({ custom: null, note });

test("a note follows the continue prompt once, and the sent row drops it", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), `  ${NOTE}\n`), { changed: true });
  assert.equal((await resumer.listScheduled(api))[0]?.note, NOTE);

  clock = new Date(CODEX_DUE);
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: withNote(NOTE) }]);
  const [row] = await store.list();
  assert.equal(row?.state, "sent");
  assert.equal(row?.note, undefined);
  assert.equal((await readFile(join(dir, "jobs.json"), "utf8")).includes(NOTE), false, "the text is not kept once sent");
});

test("Resume now sends the note and the custom prompt together", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => ready,
    readResumeSettings: async () => ({ ...DEFAULT_RESUME_SETTINGS, continuePrompt: "Keep going." }),
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "sent" });
  assert.deepEqual(sent, [{ agentId: "a1", text: continuePrompt({ custom: "Keep going.", note: NOTE }) }]);
});

test("a postponed or re-planned reservation keeps its note", async () => {
  const usage: FakeOptions["usage"] = [{
    providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`,
    windows: [{ id: "seven_day", label: "Weekly", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" }],
  }];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.setNote("m1", await pinOf(store, "m1"), NOTE);

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  const [postponed] = await store.list();
  assert.equal(postponed?.dueAt, "2026-10-09T00:02:00.000Z");
  assert.equal(postponed?.note, NOTE, "postponed");

  // Another stop before the continue replaces the plan of the reservation still waiting.
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice("You've hit your limit · resets 9pm (Asia/Seoul)")), api);
  const [replanned] = await store.list();
  assert.notEqual(replanned?.dueAt, postponed?.dueAt);
  assert.equal(replanned?.note, NOTE, "re-planned");

  usage[0]!.windows[0]!.usedPct = 0;
  clock = new Date(replanned!.dueAt);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: withNote(NOTE) }]);
});

test("a time the usage check postponed is the plan's, so a new stop replaces it", async () => {
  const usage: FakeOptions["usage"] = [{
    providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`,
    windows: [{ id: "seven_day", label: "Weekly", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" }],
  }];
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.reschedule("m1", await pinOf(store, "m1", "2026-10-06T06:02:00.000Z"), "2026-10-06T06:30:00.000Z");
  clock = new Date("2026-10-06T06:30:00.000Z");
  await resumer.tick();
  assert.equal((await store.list())[0]?.dueAt, "2026-10-09T00:02:00.000Z");
  await resumer.onTurnEnded(turnEnded("m1", "claude", { kind: "completed" }, claudeNotice("You've hit your limit · resets 9pm (Asia/Seoul)")), api);
  assert.notEqual((await store.list())[0]?.dueAt, "2026-10-09T00:02:00.000Z");
});

test("a limit hit again after the note was sent makes a reservation without it", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.equal(sent.length, 1);

  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [next] = await store.list();
  assert.equal(next?.state, "pending");
  assert.equal(next?.attempts, 1);
  assert.equal(next?.note, undefined);
});

test("a note saved while the agent is being checked is the one sent", async () => {
  let during: (() => Promise<unknown>) | undefined;
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, {
    readSubscription: async () => {
      const run = during;
      during = undefined;
      await run?.();
      return ready;
    },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), "An older note.");
  for (const [mode, note] of [["tick", NOTE], ["Resume now", ""]] as const) {
    clock = new Date(CODEX_DUE);
    during = async () => resumer.setNote("a1", await pinOf(store, "a1"), note);
    if (mode === "tick") await resumer.tick();
    else assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), { result: "sent" });
    assert.deepEqual(sent.at(-1), { agentId: "a1", text: note ? withNote(note) : CONTINUE_PROMPT }, mode);
    // Back to a waiting reservation for the next mode.
    await store.update("a1", (current) => current && { ...current, state: "pending", note: "An older note." });
  }
  assert.equal(sent.length, 2);
});

test("a note changes only the waiting reservation the screen showed, wherever it moved, and never its time or switch", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), NOTE), { changed: false, reason: "changed" }, "no reservation");
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const shown = await pinOf(store, "a1");
  await resumer.reschedule("a1", shown, "2026-10-06T05:30:00.000Z");
  assert.deepEqual(await resumer.setNote("a1", { id: shown.id }, "x"), { changed: true }, "moved: the same reservation");
  assert.deepEqual(await resumer.setNote("a1", { id: "another" }, NOTE), { changed: false, reason: "changed" }, "replaced");
  await store.update("a1", (current) => current && { ...current, dueAt: CODEX_DUE });

  await resumer.setEnabled("a1", await pinOf(store, "a1", CODEX_DUE), false);
  const before = (await store.list())[0]!;
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), NOTE), { changed: true });
  const after = (await store.list())[0]!;
  assert.deepEqual(after, { ...before, note: NOTE }, "only the note changed; an off reservation stays off");

  for (const blank of ["", "  \n "]) {
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
    assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), blank), { changed: true });
    assert.equal("note" in (await store.list())[0]!, false, JSON.stringify(blank));
  }

  await store.update("a1", (current) => current && { ...current, state: "sending" });
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), NOTE), { changed: false, reason: "sending" });
  await store.update("a1", (current) => current && { ...current, state: "sent" });
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), NOTE), { changed: false, reason: "changed" }, "sent");
});

test("the log says a note changed, never what it says", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try {
    const { api, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
    await resumer.setNote("a1", await pinOf(store, "a1"), "");
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
    clock = new Date(CODEX_DUE);
    await resumer.tick();
  } finally {
    console.log = original;
  }
  assert.ok(lines.some((line) => line.includes("note updated for a1")));
  assert.ok(lines.some((line) => line.includes("note removed for a1")));
  assert.ok(lines.some((line) => line.includes("continued a1")));
  assert.equal(lines.some((line) => line.includes("migration")), false, lines.join("\n"));
});

test("a job file without notes still loads, and a saved note survives a restart", async () => {
  const legacy = { agentId: "a1", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z", dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending" };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  assert.equal((await store.list())[0]?.note, undefined);

  const first = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  assert.deepEqual(await first.resumer.setNote("a1", await pinOf(store, "a1"), NOTE), { changed: true });

  // A new store and resumer read the same file, as after a daemon restart.
  store = createJobStore(join(dir, "jobs.json"));
  const { sent, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  await resumer.recover();
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: withNote(NOTE) }]);
});

test("a damaged note is dropped alone and the reservation is kept", async () => {
  const job = {
    agentId: "a1", provider: "codex", resetAt: null, dueAt: CODEX_DUE, baseline: null, attempts: 0, state: "pending",
    note: "x".repeat(5000),
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [job, { ...job, agentId: "a2", note: 7 }] }));
  const rows = await store.list();
  assert.deepEqual(rows.map((row) => [row.agentId, row.note]), [["a1", undefined], ["a2", undefined]]);
});

test("an overload field this version cannot read degrades alone, and a damaged row costs only itself", async () => {
  const job = { agentId: "a1", provider: "codex", resetAt: null, dueAt: CODEX_DUE, baseline: null, attempts: 0, state: "pending" };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [
    { ...job, kind: "outage", overloadStep: 4 },
    { ...job, agentId: "a2", kind: "overload", overloadStep: 2 },
    { ...job, agentId: "a3", attempts: "many" },
  ] }));
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...line: unknown[]) => { errors.push(line); };
  try {
    const rows = await store.list();
    await store.list();
    assert.deepEqual(rows.map((row) => [row.agentId, row.kind, row.overloadStep]), [["a1", undefined, undefined], ["a2", "overload", 2]]);
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1, "a skipped row is reported once, not on every read");
});

const CAPACITY = "Selected model is at capacity. Please try a different model.";
const labs = { ...DEFAULT_RESUME_SETTINGS, overloadRetry: true };

test("Labs is off by default, on read failure, and at startup; API billing and provider off never schedule", async () => {
  for (const readResumeSettings of [undefined, async () => { throw Error("unreadable"); }]) {
    const { resumer, api } = await setup({ a: { provider: "codex" } }, { readResumeSettings });
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
    assert.deepEqual(await store.list(), []);
  }
  const enabled = await setup({ a: { provider: "codex", status: "error", lastError: CAPACITY } }, { readResumeSettings: async () => labs });
  assert.deepEqual(await store.list(), [], "startup never detects overload");
  await enabled.resumer.scan(enabled.api);
  assert.deepEqual(await store.list(), []);
  for (const options of [
    { readSubscription: async () => ({ auth: "api", status: "unknown" } as const) },
    { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] }) },
  ]) {
    const { resumer, api } = await setup({ a: { provider: "codex" } }, { ...options, readResumeSettings: async () => labs });
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
    assert.deepEqual(await store.list(), []);
  }
});

test("overload reserves three stages, verifies before each send, and records one terminal give-up", async () => {
  const modes: unknown[] = [];
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => ({ ...labs, continuePrompt: "CUSTOM" }),
    readSubscription: async (_api, _agent, _source, _at, _launch, mode) => {
      modes.push(mode); return { auth: "subscription", status: "ready", identity: "account" };
    },
  });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  assert.deepEqual(modes, ["identity"]);
  for (const [index, minutes] of [3, 10, 25].entries()) {
    const job = (await store.list())[0]!;
    assert.deepEqual([job.kind, job.overloadStep, job.attempts], ["overload", index + 1, index]);
    const delay = Date.parse(job.dueAt) - clock.getTime();
    assert.ok(delay >= minutes * MINUTE * 0.8 && delay <= minutes * MINUTE * 1.2);
    if (!index) await resumer.setNote("a", { id: job.id }, "Remember the edited file.");
    clock = new Date(job.dueAt);
    await resumer.tick();
    assert.equal(sent.length, index + 1);
    assert.equal(sent[index]!.text.includes("CUSTOM"), false);
    assert.equal(sent[index]!.text, continuePrompt({ kind: "overload", custom: "CUSTOM", note: index ? undefined : "Remember the edited file." }));
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  }
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(modes, ["identity", undefined, "identity", undefined, "identity", undefined, "identity"]);
  const entries = await history.list();
  assert.equal(entries.filter(e => e.outcome === "continued").length, 3);
  assert.equal(entries.filter(e => e.reason === "overload_retries").length, 1);
  assert.ok(entries.every(e => e.kind === "overload"));
});

test("Resume now consumes an overload stage and completion clears it; sent notes are not carried forward", async () => {
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, { readResumeSettings: async () => labs });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const job = (await store.list())[0]!;
  await resumer.setNote("a", { id: job.id }, "one-time note");
  assert.deepEqual(await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt }), { result: "sent" });
  assert.ok(sent[0]!.text.includes("one-time note"));
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const next = (await store.list())[0]!;
  assert.equal(next.overloadStep, 2);
  assert.equal(next.note, undefined);
  await resumer.resumeNow(api, "a", { id: next.id, dueAt: next.dueAt });
  await resumer.onTurnEnded(turnEnded("a", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
});

test("Resume now leaves a held overload unchanged; the tick converts confirmed exhaustion even without reset", async () => {
  let check: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "account" };
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => labs, readSubscription: async () => check,
  });
  for (const resetAt of [null, new Date(START.getTime() + 3600000).toISOString()]) {
    await store.update("a", () => null);
    check = { auth: "subscription", status: "ready", identity: "account" };
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
    const job = (await store.list())[0]!;
    check = { auth: "subscription", status: "limited", identity: "account", windows: [{ id: "five_hour", usedPct: 100, resetAt }] };
    assert.equal((await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt })).result, "used_up");
    assert.deepEqual((await store.list())[0], job);
    clock = new Date(job.dueAt);
    await resumer.tick();
    const next = (await store.list())[0]!;
    assert.deepEqual([next.kind, next.overloadStep, next.attempts], [undefined, undefined, 0]);
    assert.equal(next.waiting, resetAt ? undefined : "usage");
  }
  assert.equal(sent.length, 0);
});

test("unknown verification postpones overload without consuming a stage, and disabling Labs cancels it without restoration", async () => {
  let settings = labs;
  let check: SubscriptionCheck = { auth: "subscription", status: "ready" };
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => settings, readSubscription: async () => check,
  });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const job = (await store.list())[0]!;
  check = unknownCheck();
  assert.equal((await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt })).result, "unverified");
  assert.deepEqual((await store.list())[0], job);
  clock = new Date(job.dueAt);
  await resumer.tick();
  assert.deepEqual([(await store.list())[0]!.kind, (await store.list())[0]!.overloadStep], ["overload", 1]);
  settings = { ...labs, overloadRetry: false };
  await resumer.reconcileOverload();
  assert.deepEqual(await store.list(), []);
  assert.equal((await history.list())[0]!.reason, "overload_off");
  settings = labs;
  await resumer.reconcileOverload();
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.equal(sent.length, 0);
});

test("Labs is rechecked after usage and never cancels an already claimed send", async () => {
  let settings = labs;
  let duringUsage = async () => {};
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => settings,
    readSubscription: async (_api, _agent, _source, _at, _launch, mode) => {
      if (mode !== "identity") await duringUsage();
      return { auth: "subscription", status: "ready" };
    },
  });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  duringUsage = async () => { settings = { ...labs, overloadRetry: false }; };
  assert.deepEqual(await resumer.resumeNow(api, "a", await pinOf(store, "a")), { result: "canceled", reason: "overload_off" });
  assert.equal(sent.length, 0);
  settings = labs; duringUsage = async () => {};
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  overrideSend(api, async (text, original) => {
    settings = { ...labs, overloadRetry: false };
    await resumer.reconcileOverload();
    assert.equal((await store.list())[0]!.state, "sending");
    await original(text);
  });
  await resumer.resumeNow(api, "a", await pinOf(store, "a"));
  assert.equal(sent.length, 1);
});

test("a fast overload failure while send is resolving keeps its next reservation", async () => {
  const { resumer, api } = await setup({ a: { provider: "codex" } }, { readResumeSettings: async () => labs });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const first = (await store.list())[0]!;
  overrideSend(api, async (text, original) => {
    await original(text);
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  });
  await resumer.resumeNow(api, "a", { id: first.id, dueAt: first.dueAt });
  const next = (await store.list())[0]!;
  assert.deepEqual([next.state, next.overloadStep, next.attempts], ["pending", 2, 1]);
  assert.notEqual(next.id, first.id);
});

test("limit detection wins and pending limit reservations ignore overloads", async () => {
  const { resumer, api } = await setup({ a: { provider: "codex" } }, { readResumeSettings: async () => labs });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY), [{ type: "error", message: CODEX_LIMIT }]), api);
  const job = (await store.list())[0]!;
  assert.equal(job.kind, undefined);
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  assert.deepEqual((await store.list())[0], job);
});

test("capacity detection uses the configured CLI, including Claude completed notices and Antigravity partial output", async () => {
  const rows = [
    { provider: "claude-sub", outcome: { kind: "completed" } as const, timeline: claudeNotice("API Error: 529 Overloaded.") },
    { provider: "antigravity-fast", outcome: failed("agent executor error: generating and executing: Error 503, Message: unavailable, Status: UNAVAILABLE, Details: [map[reason:MODEL_CAPACITY_EXHAUSTED]]"), timeline: claudeNotice("Partial work done.") },
  ];
  for (const row of rows) {
    await store.update("a", () => null);
    const { resumer, api } = await setup({ a: { provider: row.provider } }, { readResumeSettings: async () => labs });
    await resumer.onTurnEnded(turnEnded("a", row.provider, row.outcome, row.timeline), api);
    assert.equal((await store.list())[0]!.kind, "overload");
  }
});

test("a saved overload keeps its stage and due time across restart and competes for one claim", async () => {
  const { resumer, api, readSubscription, sent } = await setup({ a: { provider: "codex" } }, { readResumeSettings: async () => labs });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const pending = (await store.list())[0]!;
  const restarted = createResumer({ store, history, now: () => clock, readSubscription, readResumeSettings: async () => labs });
  await restarted.recover();
  await restarted.attach(api);
  assert.deepEqual((await store.list())[0], pending);
  clock = new Date(pending.dueAt);
  await Promise.all([restarted.tick(), restarted.resumeNow(api, "a", { id: pending.id, dueAt: pending.dueAt })]);
  assert.equal(sent.length, 1);
});

test("a limit conversion during verification prevents the stale overload claim", async () => {
  let replace = false;
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => labs,
    readSubscription: async (_api, _agent, _source, _at, _launch, mode) => {
      if (replace && mode !== "identity") await store.update("a", current => current ? { ...current, kind: undefined, overloadStep: undefined } : undefined);
      return { auth: "subscription", status: "ready" };
    },
  });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  replace = true;
  assert.equal((await resumer.resumeNow(api, "a", await pinOf(store, "a"))).result, "changed");
  assert.equal(sent.length, 0);
  assert.equal((await store.list())[0]!.kind, undefined);
});

test("unreadable resume settings neither make nor cancel overload retries; they wait until Labs reads again", async () => {
  let settings: ResumeSettings | null = labs;
  let throws = false;
  const { resumer, api, sent } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => { if (throws) throw Error("EACCES"); return settings; },
  });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const job = (await store.list())[0]!;
  for (const unreadable of [() => { settings = null; }, () => { settings = labs; throws = true; }]) {
    unreadable();
    await resumer.reconcileOverload();
    clock = new Date(job.dueAt);
    await resumer.tick();
    assert.deepEqual(await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt }), { result: "unavailable" });
    assert.deepEqual(await store.list(), [job]);
    throws = false;
  }
  await store.update("a", () => null);
  settings = null;
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  assert.deepEqual(await store.list(), [], "no new retry while Labs cannot be read");
  assert.deepEqual([sent.length, (await history.list()).length], [0, 0]);
  await store.update("a", () => job);
  settings = labs;
  await resumer.tick();
  assert.equal(sent[0]!.text, continuePrompt({ kind: "overload", custom: null }));
});

test("an overload check that cannot read the CLI leaves the turn event Labs off would see", async () => {
  const { resumer, api } = await setup({ a: { provider: "claude-sub" } }, { readResumeSettings: async () => labs });
  await resumer.onTurnEnded(turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.equal((await store.list()).length, 1);
  api.config.get = async () => { throw Error("daemon config unavailable"); };
  await resumer.onTurnEnded(turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice("API Error: 529 Overloaded.")), api);
  assert.deepEqual(await store.list(), []);
  assert.equal((await history.list())[0]!.reason, "turn_finished");
});

test("history names the kind of the reservation a plan ended", async () => {
  let identity = "first";
  const { resumer, api } = await setup({ a: { provider: "codex" } }, {
    readResumeSettings: async () => labs,
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity }),
  });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  identity = "second";
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CODEX_LIMIT)), api);
  const [entry] = await history.list();
  assert.deepEqual([entry!.outcome, entry!.reason, entry!.kind], ["canceled", "account_changed", "overload"]);
});

test("a restart with Labs off retires persisted overload retries and keeps limit reservations", async () => {
  const { resumer, api, readSubscription } = await setup({ a: { provider: "codex" }, b: { provider: "codex" } }, { readResumeSettings: async () => labs });
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  await resumer.onTurnEnded(turnEnded("b", "codex", failed(CODEX_LIMIT)), api);
  const restarted = createResumer({ store, history, now: () => clock, readSubscription, readResumeSettings: async () => DEFAULT_RESUME_SETTINGS });
  await restarted.attach(api);
  assert.deepEqual((await store.list()).map(job => [job.agentId, job.kind]), [["b", undefined]]);
  assert.deepEqual((await history.list()).map(e => [e.agentId, e.reason, e.kind]), [["a", "overload_off", "overload"]]);
});

test("with Labs off a Claude overload notice is a finished turn, as before Labs existed", async () => {
  const { resumer, api } = await setup({ a: { provider: "claude-sub" } });
  await resumer.onTurnEnded(turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.equal((await store.list()).length, 1);
  await resumer.onTurnEnded(turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice("API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary.")), api);
  assert.deepEqual(await store.list(), []);
  assert.equal((await history.list())[0]!.reason, "turn_finished");
});

test("a switch turned off after planning read it retires the overload retry just written, judged by the row stored then", async () => {
  // Labs is read by the overload check, before and after usage, and once more after the write;
  // provider settings by the turn event, by planning and once more after the write.
  const run = async (agentId: string, labsAfter: (() => Promise<boolean | null>) | null, providerOff = false, outcome = failed(CAPACITY)) => {
    let labsReads = 0, providerReads = 0;
    const { resumer, api } = await setup({ [agentId]: { provider: "codex" } }, {
      readResumeSettings: async () => {
        if (++labsReads < 4 || !labsAfter) return labs;
        const on = await labsAfter();
        return on === null ? null : { ...labs, overloadRetry: on };
      },
      readSettings: async () => (++providerReads < 3 || !providerOff ? DEFAULT_PROVIDER_SETTINGS : { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] }),
    });
    labsReads = 0; providerReads = 0;
    await resumer.onTurnEnded(turnEnded(agentId, "codex", outcome), api);
    const row = (await store.list()).find(job => job.agentId === agentId);
    const ended = (await history.list()).filter(e => e.agentId === agentId).map(e => [e.reason, e.kind ?? null]);
    return { row, ended };
  };
  assert.deepEqual((await run("off", async () => false)).ended, [["overload_off", "overload"]]);
  const provider = await run("provider", null, true);
  assert.deepEqual([provider.row, provider.ended], [undefined, [["provider_off", "overload"]]]);
  // Planned again as a limit before the re-check: a limit reservation is not Labs' to cancel.
  const converted = await run("converted", async () => {
    await store.update("converted", current => current ? { ...current, kind: undefined, overloadStep: undefined } : undefined);
    return false;
  });
  assert.deepEqual([converted.row?.kind, converted.ended], [undefined, []]);
  const unreadable = await run("unreadable", async () => null);
  assert.deepEqual([unreadable.row?.kind, unreadable.ended], ["overload", []]);
  // A switch turned off before the write is judged by the row stored then, for a limit row too.
  const limit = await run("limit", null, true, failed(CODEX_LIMIT));
  assert.deepEqual([limit.row, limit.ended], [undefined, [["provider_off", null]]]);
});

test("a background switch turned off while a reservation is being planned cancels the stored row", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let hold = false;
  let reached!: () => void;
  const reading = new Promise<void>((resolve) => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { api, resumer } = await setup({ bg: { provider: "codex", workspaceId: "wks-bg" } }, {
    readSettings: async () => settings,
    backgroundWorkspaces: ["wks-bg"],
    duringWorkspaceRead: async () => {
      if (!hold) return;
      hold = false;
      reached();
      await gate;
    },
  });
  hold = true;
  const scheduling = resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  await reading;
  // The sweep runs before the row exists, so only the write's own re-read can see the switch.
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  await resumer.reconcileProviders();
  release();
  await scheduling;
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("a provider switch turned off while a limit reservation is being planned cancels the stored row", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let hold = false;
  let reached!: () => void;
  const reading = new Promise<void>((resolve) => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { api, resumer } = await setup({ c1: { provider: "codex", workspaceId: "wks-1" } }, {
    readSettings: async () => settings,
    duringWorkspaceRead: async () => {
      if (!hold) return;
      hold = false;
      reached();
      await gate;
    },
  });
  hold = true;
  const scheduling = resumer.onTurnEnded(turnEnded("c1", "codex", failed(CODEX_LIMIT)), api);
  await reading;
  settings = { ...settings, disabledProviders: ["codex"] };
  await resumer.reconcileProviders();
  release();
  await scheduling;
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["c1 canceled/provider_off"]);
});

const SUBAGENT_LABEL = { "paseo.parent-agent-id": "parent-1" };

test("foreground subagent limit and overload stops make no reservation without reading timeline or subscription", async () => {
  let inspections = 0;
  const { api, resumer, timelineReads, workspaceReads } = await setup({
    sub: { provider: "codex", background: false, workspaceId: "wks-1", labels: SUBAGENT_LABEL },
    csub: { provider: "claude", background: false, workspaceId: "wks-1", labels: SUBAGENT_LABEL },
  }, {
    readResumeSettings: async () => labs,
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });
  timelineReads.length = 0;
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CAPACITY), undefined, "parent-1"), api);
  await resumer.onTurnEnded(turnEnded("csub", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT), "parent-1"), api);

  assert.deepEqual(await store.list(), []);
  assert.deepEqual(timelineReads, []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
});

test("defense-in-depth skips a subagent from its snapshot label even when turn_ended omits parentAgentId", async () => {
  let inspections = 0;
  const { api, resumer, workspaceReads } = await setup({
    sub: { provider: "codex", background: false, workspaceId: "wks-1", labels: SUBAGENT_LABEL },
  }, {
    readResumeSettings: async () => labs,
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CAPACITY)), api);

  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
});

test("background subagents get no reservation even with Resume background agents turned on", async () => {
  const on = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup({
    bgSub: { provider: "codex", background: true, labels: SUBAGENT_LABEL },
    wksSub: { provider: "codex", workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
  }, {
    readSettings: async () => on,
    backgroundWorkspaces: ["wks-bg"],
  });
  await resumer.onTurnEnded(turnEnded("bgSub", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  await resumer.onTurnEnded(turnEnded("wksSub", "codex", failed(CODEX_LIMIT)), api);

  assert.deepEqual(await store.list(), []);
});

test("blank or whitespace-only parent-agent labels and IDs still schedule normally", async () => {
  const { api, resumer } = await setup({
    a1: { provider: "codex", labels: { "paseo.parent-agent-id": "" } },
    a2: { provider: "codex", labels: { "paseo.parent-agent-id": "   " } },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT), undefined, ""), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT), undefined, " \t "), api);

  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.dueAt]).sort(),
    [["a1", CODEX_DUE], ["a2", CODEX_DUE]],
  );
});

test("a subagent that received a direct user message stays excluded", async () => {
  const { api, resumer } = await setup({
    sub: { provider: "codex", labels: SUBAGENT_LABEL, lastUserMessageAt: "2026-10-06T02:55:00.000Z" },
  });
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CODEX_LIMIT)), api);

  assert.deepEqual(await store.list(), []);
});

test("startup and rescan recovery skip subagents without reading workspaces or timelines, even with background agents on", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS };
  const { agents, resumer, timelineReads, workspaceReads } = await setup({
    subErr: { provider: "codex", status: "error", lastError: CODEX_LIMIT, workspaceId: "wks-sub", labels: SUBAGENT_LABEL },
    subIdle: { provider: "claude", status: "idle", workspaceId: "wks-sub", labels: SUBAGENT_LABEL },
    subBg: { provider: "codex", status: "error", lastError: CODEX_LIMIT, background: true, labels: SUBAGENT_LABEL },
  }, {
    readSettings: async () => settings,
    timelines: { subIdle: claudeNotice(CLAUDE_LIMIT) },
  });
  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.deepEqual(timelineReads, []);

  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await resumer.scanIfAttached();
  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.deepEqual(timelineReads, []);

  agents.set("top", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
  await resumer.scanIfAttached();
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["top"]);
});

test("due-time tick cancels pre-existing subagent reservations with reason subagent before background, state, or usage checks", async () => {
  let inspections = 0;
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const base = { provider: "codex", resetAt: null, dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending" as const };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [
      { ...base, agentId: "fg", enabled: true },
      { ...base, agentId: "off", enabled: false },
      { ...base, agentId: "busy", enabled: true },
      { ...base, agentId: "bg", enabled: true, background: true },
      { ...base, agentId: "goneBg", enabled: true, background: true },
      { ...base, agentId: "gonePlain", enabled: true },
    ],
  }));
  const { resumer, sent, workspaceReads } = await setup({
    fg: { provider: "codex", title: "Foreground sub", workspaceId: "wks-1", labels: SUBAGENT_LABEL },
    off: { provider: "codex", workspaceId: "wks-1", labels: SUBAGENT_LABEL },
    busy: { provider: "codex", status: "running", workspaceId: "wks-1", labels: SUBAGENT_LABEL },
    bg: { provider: "codex", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
  }, {
    readSettings: async () => settings,
    backgroundWorkspaces: ["wks-bg"],
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });

  // Flip background off without sweeping so deliver() itself must prioritize subagent over background_off.
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  clock = new Date(CODEX_DUE);
  await resumer.tick();

  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.deepEqual(await recorded(), [
    "fg canceled/subagent",
    "off canceled/subagent",
    "busy canceled/subagent",
    "bg canceled/subagent",
    "goneBg canceled/background_off",
    "gonePlain canceled/agent_missing",
  ]);
  assert.equal((await history.list()).find((entry) => entry.agentId === "fg")?.title, "Foreground sub");
});

test("Resume now cancels a pre-existing subagent reservation immediately with manual trigger and no usage check", async () => {
  let inspections = 0;
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [{
      agentId: "sub", provider: "codex", resetAt: null, dueAt: CODEX_DUE,
      baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: false, background: true,
    }],
  }));
  const { api, resumer, sent, workspaceReads } = await setup({
    sub: { provider: "codex", title: "Delegated worker", status: "running", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
  }, {
    readSettings: async () => settings,
    backgroundWorkspaces: ["wks-bg"],
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });

  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  assert.deepEqual(await resumer.resumeNow(api, "sub", await pinOf(store, "sub")), { result: "canceled", reason: "subagent" });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.deepEqual(await recorded(), ["sub canceled/subagent (manual)"]);
  assert.equal((await history.list())[0]?.title, "Delegated worker");
});

test("pre-existing pending, sent, and sending subagent rows still clean up accurately on turn_ended", async () => {
  let inspections = 0;
  const { api, agents, resumer, timelineReads } = await setup({
    s1: { provider: "codex", labels: SUBAGENT_LABEL },
    s2: { provider: "codex", labels: SUBAGENT_LABEL },
    s3: { provider: "codex", labels: SUBAGENT_LABEL },
    s4: { provider: "claude", labels: SUBAGENT_LABEL },
    s5: { provider: "codex", labels: SUBAGENT_LABEL },
  }, {
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });
  const seed = (agentId: string, provider: string, state: "pending" | "sent" | "sending") =>
    store.update(agentId, () => ({
      id: `job-${agentId}`, agentId, provider, resetAt: "2026-10-06T05:00:00.000Z", dueAt: CODEX_DUE,
      baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state, enabled: true,
    }));

  // 1. pending + finished turn -> canceled/turn_finished
  await seed("s1", "codex", "pending");
  await resumer.onTurnEnded(turnEnded("s1", "codex", { kind: "completed" }, undefined, "parent-1"), api);
  assert.equal((await store.list()).find((j) => j.agentId === "s1"), undefined);
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished"]);

  // 2. sent + finished turn -> cleared silently
  await seed("s2", "codex", "sent");
  await resumer.onTurnEnded(turnEnded("s2", "codex", { kind: "completed" }, undefined, "parent-1"), api);
  assert.equal((await store.list()).find((j) => j.agentId === "s2"), undefined);
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished"]);

  // 3. pending + new_message + limit stop -> canceled/new_message and does not schedule
  await seed("s3", "codex", "pending");
  agents.set("s3", { provider: "codex", labels: SUBAGENT_LABEL, lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnEnded(turnEnded("s3", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  assert.equal((await store.list()).find((j) => j.agentId === "s3"), undefined);
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished", "s3 canceled/new_message"]);

  // 4. pending + limit stop without new message -> neither mis-canceled as turn_finished nor replanned
  await seed("s4", "claude", "pending");
  const beforeS4 = (await store.list()).find((j) => j.agentId === "s4");
  await resumer.onTurnEnded(turnEnded("s4", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT), "parent-1"), api);
  assert.deepEqual((await store.list()).find((j) => j.agentId === "s4"), beforeS4);
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished", "s3 canceled/new_message"]);

  // 5. sending -> fast-path skips timeline read and leaves sending claim untouched
  await seed("s5", "codex", "sending");
  timelineReads.length = 0;
  await resumer.onTurnEnded(turnEnded("s5", "codex", { kind: "completed" }, undefined, "parent-1"), api);
  assert.deepEqual(timelineReads, []);
  assert.equal((await store.list()).find((j) => j.agentId === "s5")?.state, "sending");

  assert.equal(inspections, 0);
});

test("rememberSession skips caching launch context and automation tokens for subagents", async () => {
  const seen = new Map<string, { launch: unknown; tokens: unknown }>();
  const { api, resumer } = await setup({
    "sub-id": { provider: "codex" },
    "top-id": { provider: "codex" },
  }, {
    readSubscription: async (_api, agent, _source, _at, launch, _mode, tokens) => {
      seen.set(agent.id, { launch, tokens });
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });

  resumer.rememberSession({
    agentId: "sub-id",
    purpose: "interactive",
    env: { CODEX_HOME: join(dir, "sub-home"), CODEX_ACCESS_TOKEN: "tok-sub" },
    labels: SUBAGENT_LABEL,
  });
  resumer.rememberSession({
    agentId: "top-id",
    purpose: "interactive",
    env: { CODEX_HOME: join(dir, "top-home"), CODEX_ACCESS_TOKEN: "tok-top" },
    labels: {},
  });

  await resumer.onTurnEnded(turnEnded("sub-id", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("top-id", "codex", failed(CODEX_LIMIT)), api);

  assert.deepEqual(seen.get("sub-id"), { launch: undefined, tokens: undefined });
  const top = seen.get("top-id") as { launch?: { env: Record<string, string> }; tokens?: Record<string, string> };
  assert.equal(top.launch?.env.CODEX_HOME, join(dir, "top-home"));
  assert.equal(top.tokens?.CODEX_ACCESS_TOKEN, "tok-top");
});

test("startup attach and background-off reconciliation leave live background subagents for due-time or Resume now delivery", async () => {
  let inspections = 0;
  let settings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude"] };
  const base = { resetAt: null, dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending" as const, enabled: true, background: true };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [
      { ...base, agentId: "bgSubFuture", provider: "codex" },
      { ...base, agentId: "bgSubDue", provider: "codex", dueAt: "2026-10-06T02:30:00.000Z" },
      { ...base, agentId: "offProviderSub", provider: "claude" },
      { ...base, agentId: "goneBg", provider: "codex" },
      { ...base, agentId: "topBg", provider: "codex" },
    ],
  }));
  const { api, resumer, workspaceReads } = await setup({
    bgSubFuture: { provider: "codex", title: "Future background worker", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
    bgSubDue: { provider: "codex", title: "Due background worker", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
    offProviderSub: { provider: "claude", title: "Off-provider sub", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
    topBg: { provider: "codex", title: "Top background agent", background: true, workspaceId: "wks-bg" },
    toggleSub: { provider: "codex", title: "Toggled worker", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
  }, {
    readSettings: async () => settings,
    backgroundWorkspaces: ["wks-bg"],
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });

  // Startup attach cancels disabled-provider and confirmed non-subagent background rows, and its
  // tick cancels the already-due subagent; the future-due subagent stays pending for Resume now.
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["bgSubFuture"]);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.deepEqual(await recorded(), [
    "offProviderSub canceled/provider_off",
    "goneBg canceled/background_off",
    "topBg canceled/background_off",
    "bgSubDue canceled/subagent",
  ]);
  assert.equal((await history.list()).find((entry) => entry.agentId === "bgSubDue")?.title, "Due background worker");

  assert.deepEqual(await resumer.resumeNow(api, "bgSubFuture", await pinOf(store, "bgSubFuture")), { result: "canceled", reason: "subagent" });
  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.equal((await history.list()).find((entry) => entry.agentId === "bgSubFuture")?.title, "Future background worker");

  // Toggling Resume background agents off after attach also leaves a live subagent for delivery.
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await store.update("toggleSub", () => ({
    id: "job-toggleSub", agentId: "toggleSub", provider: "codex", resetAt: null, dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true, background: true,
  }));
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  await resumer.reconcileProviders();
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["toggleSub"]);

  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.deepEqual(await recorded(), [
    "offProviderSub canceled/provider_off",
    "goneBg canceled/background_off",
    "topBg canceled/background_off",
    "bgSubDue canceled/subagent",
    "bgSubFuture canceled/subagent (manual)",
    "toggleSub canceled/subagent",
  ]);
  assert.equal((await history.list()).find((entry) => entry.agentId === "toggleSub")?.title, "Toggled worker");
});

test("reconcileProviders never falls back to background_off when API is unattached or agent refresh fails", async () => {
  const settings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude"] };
  const base = { resetAt: null, dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending" as const, enabled: true, background: true };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [
      { ...base, agentId: "bgSub", provider: "codex" },
      { ...base, agentId: "offSub", provider: "claude" },
    ],
  }));
  const agents = new Map<string, Partial<PaseoAgent>>([
    ["bgSub", { provider: "codex", title: "Subagent", background: true, labels: SUBAGENT_LABEL }],
    ["offSub", { provider: "claude", background: true, labels: SUBAGENT_LABEL }],
  ]);
  const fakeOptions: FakeOptions = {};
  const { api } = fakePaseo(agents, fakeOptions);
  const resumer = createResumer({ store, history, now: () => clock, readSettings: async () => settings });

  // Pre-attach: disabled provider cancels, while background subagent stays for attach/delivery.
  await resumer.reconcileProviders();
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["bgSub"]);
  assert.deepEqual(await recorded(), ["offSub canceled/provider_off"]);

  // Transient snapshot failure after attach also leaves the background subagent untouched.
  fakeOptions.refreshError = new Error("transient refresh error");
  await resumer.attach(api);
  assert.deepEqual((await store.list()).map((job) => job.agentId), ["bgSub"]);
  assert.deepEqual(await recorded(), ["offSub canceled/provider_off"]);

  // Once snapshots work again, Resume now cancels it with subagent (not background_off).
  fakeOptions.refreshError = undefined;
  assert.deepEqual(await resumer.resumeNow(api, "bgSub", await pinOf(store, "bgSub")), { result: "canceled", reason: "subagent" });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["offSub canceled/provider_off", "bgSub canceled/subagent (manual)"]);
});

test("a connection-closed agent refresh during reconcileProviders does not block later provider-off cancellations", async () => {
  const settings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude"] };
  const base = { resetAt: null, dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending" as const, enabled: true };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [
      { ...base, agentId: "bgFirst", provider: "codex", background: true },
      { ...base, agentId: "offLater", provider: "claude" },
    ],
  }));
  const closed = new Error("Daemon client closed");
  await setup({
    bgFirst: { provider: "codex", background: true, labels: SUBAGENT_LABEL },
    offLater: { provider: "claude" },
  }, {
    readSettings: async () => settings,
    refreshError: closed,
  });

  assert.deepEqual((await store.list()).map((job) => job.agentId), ["bgFirst"]);
  assert.deepEqual(await recorded(), ["offLater canceled/provider_off"]);
});

test("reconcileProviders does not cancel a new background reservation created after background resumption is re-enabled mid-refresh", async () => {
  let settings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let hold = false;
  let reached!: () => void;
  const refreshing = new Promise<void>((resolve) => { reached = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { resumer } = await setup({
    bg: { provider: "codex", background: true },
  }, {
    readSettings: async () => settings,
    duringAgentRefresh: async (agentId) => {
      if (agentId !== "bg" || !hold) return;
      hold = false;
      reached();
      await gate;
    },
  });
  await store.update("bg", () => ({
    id: "old-bg", agentId: "bg", provider: "codex", resetAt: null, dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true, background: true,
  }));

  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  hold = true;
  const reconciling = resumer.reconcileProviders();
  await refreshing;

  // User turns background resumption back on and a replacement reservation is saved while refresh was paused.
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await store.update("bg", () => ({
    id: "new-bg", agentId: "bg", provider: "codex", resetAt: null, dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true, background: true,
  }));
  release();
  await reconciling;

  assert.equal((await store.list()).find((job) => job.agentId === "bg")?.id, "new-bg");
  assert.deepEqual(await recorded(), []);
});

test("hook parentAgentId prevents replanning a legacy subagent row even when the refreshed snapshot omits labels", async () => {
  let inspections = 0;
  const { api, resumer } = await setup({
    p1: { provider: "codex" },
    s1: { provider: "codex" },
    p2: { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" },
  }, {
    readSubscription: async () => {
      inspections += 1;
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });
  const seed = (agentId: string, state: "pending" | "sent") =>
    store.update(agentId, () => ({
      id: `job-${agentId}`, agentId, provider: "codex", resetAt: "2026-10-06T04:00:00.000Z", dueAt: "2026-10-06T04:02:00.000Z",
      baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state, enabled: true,
    }));

  await seed("p1", "pending");
  const beforeP1 = (await store.list()).find((job) => job.agentId === "p1");
  await resumer.onTurnEnded(turnEnded("p1", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  assert.deepEqual((await store.list()).find((job) => job.agentId === "p1"), beforeP1);

  await seed("s1", "sent");
  const beforeS1 = (await store.list()).find((job) => job.agentId === "s1");
  await resumer.onTurnEnded(turnEnded("s1", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  assert.deepEqual((await store.list()).find((job) => job.agentId === "s1"), beforeS1);

  await seed("p2", "pending");
  await resumer.onTurnEnded(turnEnded("p2", "codex", failed(CODEX_LIMIT), undefined, "parent-1"), api);
  assert.equal((await store.list()).find((job) => job.agentId === "p2"), undefined);
  assert.deepEqual(await recorded(), ["p2 canceled/new_message"]);
  assert.equal(inspections, 0);
});

test("legacy subagent turn-end cleanup acts only on the reservation seen before reading the timeline", async () => {
  let replaced = false;
  const { api, resumer } = await setup({
    sub: { provider: "codex", labels: SUBAGENT_LABEL },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId !== "sub" || replaced) return;
      replaced = true;
      await store.update("sub", () => ({
        id: "replacement-2", agentId: "sub", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z", dueAt: CODEX_DUE,
        baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true,
      }));
    },
  });
  await store.update("sub", () => ({
    id: "legacy-1", agentId: "sub", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z", dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true,
  }));

  await resumer.onTurnEnded(turnEnded("sub", "codex", { kind: "completed" }, undefined, "parent-1"), api);
  assert.equal((await store.list()).find((job) => job.agentId === "sub")?.id, "replacement-2");
  assert.deepEqual(await recorded(), []);
});

test("delivery cancels with subagent when a parent link is added during the usage check", async () => {
  let duringUsage: (agentId: string) => void = () => {};
  const { api, agents, resumer, sent } = await setup({
    a1: { provider: "codex", title: "Adopted auto" },
    a2: { provider: "codex", title: "Adopted manual" },
  }, {
    readSubscription: async (_api, agent, _source, _at, _launch, mode) => {
      if (mode !== "identity") duringUsage(agent.id);
      return { auth: "subscription", status: "ready", identity: "account" };
    },
  });

  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);

  duringUsage = (agentId) => {
    const existing = agents.get(agentId);
    if (existing) agents.set(agentId, { ...existing, labels: SUBAGENT_LABEL });
  };

  // Manual Resume now
  assert.deepEqual(await resumer.resumeNow(api, "a2", await pinOf(store, "a2")), { result: "canceled", reason: "subagent" });
  assert.deepEqual(sent, []);
  assert.equal((await history.list()).find((entry) => entry.agentId === "a2")?.title, "Adopted manual");

  // Automatic due-time tick
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), [
    "a2 canceled/subagent (manual)",
    "a1 canceled/subagent",
  ]);
  assert.equal((await history.list()).find((entry) => entry.agentId === "a1")?.title, "Adopted auto");
});

test("delivery re-reads provider, background and Labs settings after the final agent refresh before claiming", async () => {
  let settings: ProviderSettings | null = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let resumeSettings: ResumeSettings | null = labs;
  let onFinalRefresh: (() => void) | undefined;
  let refreshCount = 0;
  const { api, resumer, sent } = await setup({
    p1: { provider: "codex", title: "Provider off" },
    b1: { provider: "codex", title: "Background off", background: true },
    l1: { provider: "codex", title: "Labs off" },
    u1: { provider: "codex", title: "Unreadable settings" },
  }, {
    readSettings: async () => settings,
    readResumeSettings: async () => resumeSettings,
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "account" }),
    duringAgentRefresh: async () => {
      refreshCount += 1;
      // Only trigger on the post-usage final refresh (second refresh inside deliver).
      if (refreshCount === 2) onFinalRefresh?.();
    },
  });

  // 1. Provider turned off during final agent refresh (manual Resume now)
  await resumer.onTurnEnded(turnEnded("p1", "codex", failed(CODEX_LIMIT)), api);
  refreshCount = 0;
  onFinalRefresh = () => { settings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] }; };
  assert.deepEqual(await resumer.resumeNow(api, "p1", await pinOf(store, "p1")), { result: "canceled", reason: "provider_off" });
  assert.deepEqual(sent, []);

  // 2. Background switch turned off during final agent refresh (automatic tick)
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  onFinalRefresh = undefined;
  await resumer.onTurnEnded(turnEnded("b1", "codex", failed(CODEX_LIMIT)), api);
  refreshCount = 0;
  onFinalRefresh = () => { settings = { ...DEFAULT_PROVIDER_SETTINGS }; };
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list()).find((job) => job.agentId === "b1"), undefined);

  // 3. Labs turned off during final agent refresh on overload reservation (manual Resume now)
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  resumeSettings = labs;
  onFinalRefresh = undefined;
  clock = START;
  await resumer.onTurnEnded(turnEnded("l1", "codex", failed(CAPACITY)), api);
  refreshCount = 0;
  onFinalRefresh = () => { resumeSettings = { ...labs, overloadRetry: false }; };
  assert.deepEqual(await resumer.resumeNow(api, "l1", await pinOf(store, "l1")), { result: "canceled", reason: "overload_off" });
  assert.deepEqual(sent, []);

  // 4. Provider settings become unreadable during final agent refresh (holds without sending)
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  resumeSettings = labs;
  onFinalRefresh = undefined;
  await resumer.onTurnEnded(turnEnded("u1", "codex", failed(CODEX_LIMIT)), api);
  refreshCount = 0;
  onFinalRefresh = () => { settings = null; };
  assert.deepEqual(await resumer.resumeNow(api, "u1", await pinOf(store, "u1")), { result: "unavailable" });
  assert.deepEqual(sent, []);
  assert.equal((await store.list()).find((job) => job.agentId === "u1")?.state, "pending");

  assert.deepEqual(await recorded(), [
    "p1 canceled/provider_off (manual)",
    "b1 canceled/background_off",
    "l1 canceled/overload_off (manual)",
  ]);
});

test("delivery retries a failed workspace background check in Step 11 for pre-upgrade rows", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [
      { agentId: "w1", provider: "codex", resetAt: null, dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: true },
      { agentId: "w2", provider: "codex", resetAt: null, dueAt: CODEX_DUE, baseline: "2026-10-06T02:00:00.000Z", attempts: 0, state: "pending", enabled: true },
    ],
  }));
  const workspaceFailOnce = new Set(["w1", "w2"]);
  let currentWorkspaceError: Error | undefined;
  let activeAgent: string | null = null;
  const { api, resumer, sent } = await setup({
    w1: { provider: "codex", workspaceId: "wks-bg" },
    w2: { provider: "codex", workspaceId: "wks-bg" },
  }, {
    backgroundWorkspaces: ["wks-bg"],
    readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }),
    duringAgentRefresh: async (agentId) => { activeAgent = agentId; },
    duringWorkspaceRead: async () => {
      if (activeAgent && workspaceFailOnce.delete(activeAgent)) throw new Error("transient workspace failure");
      if (currentWorkspaceError) throw currentWorkspaceError;
    },
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "account" }),
  });

  // Manual Resume now: Step 2 workspace read fails (fallback false), Step 11 retries and sees background.
  assert.deepEqual(await resumer.resumeNow(api, "w1", await pinOf(store, "w1")), { result: "canceled", reason: "background_off" });
  assert.deepEqual(sent, []);

  // Automatic due-time tick: same recovery in Step 11.
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), [
    "w1 canceled/background_off (manual)",
    "w2 canceled/background_off",
  ]);
});

test("delivery checks Labs after the final provider-settings read before claiming", async () => {
  let resumeSettings: ResumeSettings = labs;
  let readSettingsCalls = 0;
  let flipOnFinalSettingsRead = false;
  const { api, resumer, sent } = await setup({
    o1: { provider: "codex", title: "Overload job" },
  }, {
    readSettings: async () => {
      readSettingsCalls += 1;
      if (flipOnFinalSettingsRead && readSettingsCalls === 2) {
        resumeSettings = { ...labs, overloadRetry: false };
      }
      return DEFAULT_PROVIDER_SETTINGS;
    },
    readResumeSettings: async () => resumeSettings,
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "account" }),
  });

  await resumer.onTurnEnded(turnEnded("o1", "codex", failed(CAPACITY)), api);
  readSettingsCalls = 0;
  flipOnFinalSettingsRead = true;
  assert.deepEqual(await resumer.resumeNow(api, "o1", await pinOf(store, "o1")), { result: "canceled", reason: "overload_off" });
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["o1 canceled/overload_off (manual)"]);
});

test("due-time delivery cancels as new_message when timeline has a newer user_message than a stale crash snapshot", async () => {
  const { api, resumer, sent } = await setup({
    c1: { provider: "claude", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  }, {
    timelineEntries: {
      c1: [
        { seqStart: 1, timestamp: "2026-10-06T02:00:00.000Z", item: { type: "user_message", text: "first" } },
        { seqStart: 2, timestamp: "2026-10-06T02:00:10.000Z", item: { type: "assistant_message", text: CLAUDE_LIMIT } },
      ],
    },
  });

  await resumer.onTurnEnded(turnEnded("c1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.equal((await store.list()).length, 1);

  // Simulate Paseo 0.19 crash after a new user message was committed to SQLite timeline
  // while agents/<id>.json still kept the older lastUserMessageAt.
  const freshEntries = [
    { seqStart: 1, timestamp: "2026-10-06T02:00:00.000Z", item: { type: "user_message" as const, text: "first" } },
    { seqStart: 2, timestamp: "2026-10-06T02:00:10.000Z", item: { type: "assistant_message" as const, text: CLAUDE_LIMIT } },
    { seqStart: 3, timestamp: "2026-10-06T02:05:00.000Z", item: { type: "user_message" as const, text: "Keep working while the daemon stops." } },
  ];
  const { resumer: restarted, sent: restartedSent } = await setup({
    c1: { provider: "claude", status: "closed", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  }, {
    timelineEntries: { c1: freshEntries },
  });
  clock = new Date("2026-10-06T06:02:00.000Z");
  await restarted.tick();

  assert.deepEqual(sent, []);
  assert.deepEqual(restartedSent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["c1 canceled/new_message"]);
});

test("startup recovery grace holds due delivery after an external interactive resume until turn activity, close, or timeout", async () => {
  const { api, resumer, sent } = await setup({
    r1: { provider: "claude", status: "idle" },
  }, {
    resumeOnStartup: true,
  });

  await resumer.onTurnEnded(turnEnded("r1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  clock = new Date("2026-10-06T06:02:00.000Z");

  // External Paseo restartRecovery reopens the session while agent snapshot still reads idle.
  resumer.rememberSession({ agentId: "r1", purpose: "interactive", reason: "resume", env: {} });
  await resumer.tick();
  assert.deepEqual(sent, [], "tick waits while startup recovery is starting the turn");
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(await resumer.resumeNow(api, "r1", await pinOf(store, "r1")), { result: "busy" });

  // Once the agent closes (or grace expires with no turn), recovery grace clears and delivery proceeds.
  resumer.onAgentClosed("r1");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "r1", text: CONTINUE_PROMPT }]);
});

test("plugin's own send reopening a closed agent does not arm startup recovery grace", async () => {
  let reopenHookRan = false;
  const { api, resumer, sent } = await setup({
    r2: { provider: "claude", status: "closed" },
  }, {
    resumeOnStartup: true,
  });
  await resumer.onTurnEnded(turnEnded("r2", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  overrideSend(api, async (text, original) => {
    reopenHookRan = true;
    resumer.rememberSession({ agentId: "r2", purpose: "interactive", reason: "resume", env: {} });
    return original(text);
  });

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.equal(reopenHookRan, true);
  assert.deepEqual(sent, [{ agentId: "r2", text: CONTINUE_PROMPT }]);

  // A subsequent limit stop and due tick is not blocked by our own earlier reopen.
  await resumer.onTurnEnded(turnEnded("r2", "claude", { kind: "completed" }, claudeNotice("You've hit your limit · resets 5pm (Asia/Seoul)")), api);
  clock = new Date("2026-10-06T08:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 2);
});

test("host message queue gate cancels on user messages and provider switches, and waits on non-user or held queues", async () => {
  const queues: NonNullable<FakeOptions["queues"]> = {};
  const { api, resumer, sent, usageReads } = await setup({
    qSwitch: { provider: "claude" },
    qUser: { provider: "claude" },
    qUserHeld: { provider: "claude" },
    qNotify: { provider: "claude" },
    qHeldNotify: { provider: "claude" },
  }, {
    queues,
    usage: [{ providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "5h", usedPct: 10 }] }],
  });

  for (const id of ["qSwitch", "qUser", "qUserHeld", "qNotify", "qHeldNotify"]) {
    await resumer.onTurnEnded(turnEnded(id, "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  }
  queues.qSwitch = { held: false, items: [{ sender: { kind: "user" }, providerSwitch: { provider: "codex" } }] };
  queues.qUser = { held: false, items: [{ sender: { kind: "user" }, held: false }] };
  queues.qUserHeld = { held: true, items: [{ sender: { kind: "user" }, held: true }] };
  queues.qNotify = { held: false, items: [{ sender: { kind: "agent_notification" }, held: false }] };
  queues.qHeldNotify = { held: true, items: [{ sender: { kind: "agent_message" }, held: true }] };

  const usageBefore = usageReads();
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();

  assert.equal(sent.length, 0);
  assert.equal(usageReads(), usageBefore, "queued gates decide before reading usage");
  assert.deepEqual((await store.list()).map((j) => j.agentId).sort(), ["qHeldNotify", "qNotify"]);
  assert.deepEqual(await resumer.resumeNow(api, "qNotify", await pinOf(store, "qNotify")), { result: "busy" });
  assert.deepEqual(await resumer.resumeNow(api, "qHeldNotify", await pinOf(store, "qHeldNotify")), { result: "busy" });
  assert.deepEqual(await recorded(), [
    "qSwitch canceled/provider_changed",
    "qUser canceled/new_message",
    "qUserHeld canceled/new_message",
  ]);

  // Once the non-user queue clears, delivery proceeds.
  queues.qNotify = { held: false, items: [] };
  queues.qHeldNotify = { held: false, items: [] };
  await resumer.tick();
  assert.deepEqual(sent.map((entry) => entry.agentId).sort(), ["qHeldNotify", "qNotify"]);
});

test("host queue added during usage lookup is caught on the pre-claim recheck", async () => {
  const queues: NonNullable<FakeOptions["queues"]> = { qRace: { held: false, items: [] } };
  const { api, resumer, sent } = await setup({
    qRace: { provider: "claude" },
  }, {
    queues,
    usage: [{ providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "5h", usedPct: 10 }] }],
    duringListUsage: async () => {
      queues.qRace = { held: true, items: [{ sender: { kind: "user" }, held: true }] };
    },
  });

  await resumer.onTurnEnded(turnEnded("qRace", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();

  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["qRace canceled/new_message"]);
});

test("queue check degrades cleanly on pre-0.19 hosts and fails closed on transient or reconnect 0.19 queue errors", async () => {
  // Pre-0.19 host: SDK has no `.queue` handle (omit queues / queueError / onQueueList).
  const { api, resumer, sent } = await setup({
    oldHost: { provider: "claude" },
  });

  await resumer.onTurnEnded(turnEnded("oldHost", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "oldHost", text: CONTINUE_PROMPT }]);

  // Paseo 0.19+ reconnect negotiation error holds even on the very first attempt before any queue read succeeded.
  clock = START;
  const reconnOpts: FakeOptions = {
    queueError: new Error("Update the host to view or manage an agent's message queue."),
  };
  const reconn = await setup({ reconnHost: { provider: "claude" } }, reconnOpts);
  await reconn.resumer.onTurnEnded(turnEnded("reconnHost", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), reconn.api);
  clock = new Date("2026-10-06T06:02:00.000Z");
  const reconnLogged = mock.method(console, "error", () => {});
  try {
    await reconn.resumer.tick();
  } finally {
    reconnLogged.mock.restore();
  }
  assert.deepEqual(reconn.sent, [], "first-attempt 0.19 reconnect error must hold delivery");
  assert.equal((await store.list()).filter((j) => j.agentId === "reconnHost").length, 1);
  reconnOpts.queueError = undefined;
  reconnOpts.queues = { reconnHost: { held: false, items: [{ sender: { kind: "user" }, held: false }] } };
  await reconn.resumer.tick();
  assert.deepEqual(reconn.sent, []);
  assert.equal((await store.list()).filter((j) => j.agentId === "reconnHost").length, 0);

  // Transient error on a 0.19+ host holds the reservation instead of sending.
  clock = START;
  const transientOpts: FakeOptions = { queueError: new Error("temporary queue failure") };
  const transient = await setup({ newHost: { provider: "claude" } }, transientOpts);
  await transient.resumer.onTurnEnded(turnEnded("newHost", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), transient.api);
  clock = new Date("2026-10-06T06:02:00.000Z");
  const transientLogged = mock.method(console, "error", () => {});
  try {
    await transient.resumer.tick();
  } finally {
    transientLogged.mock.restore();
  }
  assert.deepEqual(transient.sent, []);
  assert.equal((await store.list()).filter((j) => j.agentId === "newHost").length, 1);

  // Connection-closed error stops the tick cleanly without canceling.
  transientOpts.queueError = new Error("Daemon client closed");
  await transient.resumer.tick();
  assert.equal(transient.sent.length, 0);
  assert.equal((await store.list()).filter((j) => j.agentId === "newHost").length, 1);
});

test("stale turn-end after a provider switch neither schedules on the new provider nor cancels the new provider's reservation", async () => {
  const { api, agents, resumer, sent } = await setup({
    sw1: { provider: "claude" },
    sw2: { provider: "claude" },
  });

  // Case 1: claude hits a limit, but by the time onTurnEnded refreshes the agent it switched to codex.
  agents.set("sw1", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("sw1", "claude", failed("You've hit your 5-hour limit · resets 3pm (Asia/Seoul)")), api);
  assert.deepEqual((await store.list()).filter((j) => j.agentId === "sw1"), []);

  // Case 2: sw2 already had a claude reservation, switched to codex, and codex scheduled its own reservation;
  // a late claude turn-end (completed or failed) must leave codex's reservation intact.
  agents.set("sw2", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("sw2", "codex", failed(CODEX_LIMIT)), api);
  const codexJob = (await store.list()).find((j) => j.agentId === "sw2");
  assert.equal(codexJob?.provider, "codex");

  await resumer.onTurnEnded(turnEnded("sw2", "claude", { kind: "completed" }, []), api);
  await resumer.onTurnEnded(turnEnded("sw2", "claude", failed("You've hit your 5-hour limit · resets 3pm (Asia/Seoul)")), api);
  assert.deepEqual((await store.list()).find((j) => j.agentId === "sw2"), codexJob);
  assert.deepEqual(sent, []);

  // Case 3: sw3 has a pending claude reservation, switches to codex, and a stale claude turn-end arrives ->
  // old claude reservation is canceled as provider_changed and no codex reservation is scheduled.
  agents.set("sw3", { provider: "claude" });
  await resumer.onTurnEnded(turnEnded("sw3", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sw3")?.provider, "claude");
  agents.set("sw3", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("sw3", "claude", failed("You've hit your 5-hour limit · resets 4pm (Asia/Seoul)")), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sw3"), undefined);
  assert.deepEqual(await recorded(), ["sw3 canceled/provider_changed"]);

  // Case 4: turn start on the new provider clears an old provider's pending reservation as provider_changed.
  agents.set("sw4", { provider: "claude" });
  await resumer.onTurnEnded(turnEnded("sw4", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  agents.set("sw4", { provider: "codex" });
  await resumer.onTurnStarted("sw4", api, "codex");
  assert.equal((await store.list()).find((j) => j.agentId === "sw4"), undefined);
  assert.deepEqual(await recorded(), ["sw3 canceled/provider_changed", "sw4 canceled/provider_changed"]);
});

test("queue request timeout waits without aborting tick or rejecting Resume now", async () => {
  const timeoutError = Object.assign(new Error("No response to agent.queue.sync.request after 30000ms"), {
    name: "DaemonConnectionError",
    code: "DAEMON_REQUEST_TIMEOUT",
  });
  const opts: FakeOptions = { queueError: timeoutError };
  const { api, resumer, sent } = await setup({ qt1: { provider: "claude" } }, opts);
  await resumer.onTurnEnded(turnEnded("qt1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(await resumer.resumeNow(api, "qt1", await pinOf(store, "qt1")), { result: "busy" });

  // Once queue reads recover, delivery observes the queue (the timeout did not cache the host as unsupported).
  opts.queueError = undefined;
  opts.queues = { qt1: { held: false, items: [{ sender: { kind: "user" }, held: false }] } };
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["qt1 canceled/new_message"]);
});

/** Bounds race-test awaits so a regression fails fast instead of hanging the test suite. */
function withDeadline<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label} after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Reusable pause/release gate: releasing before park prevents a late hook from ever hanging. */
function createGate() {
  let released = false;
  let resolvePaused!: () => void;
  let resolveRelease!: () => void;
  const paused = new Promise<void>((resolve) => { resolvePaused = resolve; });
  const wait = new Promise<void>((resolve) => { resolveRelease = resolve; });
  return {
    paused,
    async park() {
      resolvePaused();
      if (!released) await wait;
    },
    release() {
      released = true;
      resolveRelease();
    },
  };
}

/** Tracks every in-flight promise in a race test so `finally` unblocks and awaits all of them. */
async function withTrackedCleanup(
  release: () => void,
  body: (
    track: <T>(promise: Promise<T>, label: string) => Promise<T>,
    trackBg: (promise: Promise<unknown>, label: string) => void,
  ) => Promise<void>,
): Promise<void> {
  const tracked: Array<{ promise: Promise<unknown>; label: string }> = [];
  const trackBg = (promise: Promise<unknown>, label: string) => {
    // Attach a handler immediately so an early rejection is never unhandled before cleanup awaits it.
    promise.catch(() => {});
    tracked.push({ promise, label });
  };
  const track = <T>(promise: Promise<T>, label: string): Promise<T> => {
    promise.catch(() => {});
    tracked.push({ promise, label });
    return withDeadline(promise, label);
  };
  let bodyFailed = false;
  try {
    await body(track, trackBg);
  } catch (error) {
    bodyFailed = true;
    throw error;
  } finally {
    release();
    const results = await Promise.allSettled(
      tracked.map(({ promise, label }) => withDeadline(promise, `${label} cleanup`)),
    );
    if (!bodyFailed) {
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (rejected) throw rejected.reason;
    }
  }
}

test("an in-flight old-provider stop never overwrites, schedules on, or retires the new provider's reservation", async () => {
  let gate = createGate();
  let claudeResult: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "claude-acct" };

  const { api, agents, resumer } = await setup({
    race1: { provider: "claude" },
    race2: { provider: "claude" },
    raceApiPending: { provider: "claude" },
    raceApiSent: { provider: "claude" },
  }, {
    readSubscription: async (_api, _agent, source) => {
      if (source === "claude") {
        await gate.park();
        return claudeResult;
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  const runPausedClaude = async (
    agentId: string,
    whilePaused: (track: <T>(promise: Promise<T>, label: string) => Promise<T>) => Promise<void>,
  ) => {
    gate = createGate();
    await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
      trackBg(resumer.onTurnEnded(turnEnded(agentId, "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api), `${agentId} inflight`);
      await withDeadline(gate.paused, `${agentId} pause`);
      await whilePaused(track);
    });
  };

  // Case 1: claude stop pauses in inspect(); meanwhile agent switches to codex and stores a codex reservation.
  let codexJob: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await runPausedClaude("race1", async (track) => {
    agents.set("race1", { provider: "codex" });
    await track(resumer.onTurnEnded(turnEnded("race1", "codex", failed(CODEX_LIMIT)), api), "race1 codex stop");
    codexJob = (await store.list()).find((j) => j.agentId === "race1");
    assert.equal(codexJob?.provider, "codex");
  });
  assert.deepEqual((await store.list()).find((j) => j.agentId === "race1"), codexJob, "codex reservation survives late claude stop");

  // Case 2: claude stop pauses in inspect(); meanwhile agent switches to codex with no codex reservation.
  await runPausedClaude("race2", async () => {
    agents.set("race2", { provider: "codex" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "race2"), undefined, "no claude reservation written after switch");

  // Case 3: claude stop resolves to API billing after switch while codex holds a pending reservation.
  claudeResult = { auth: "api", status: "unknown" };
  let codexPending: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await runPausedClaude("raceApiPending", async (track) => {
    agents.set("raceApiPending", { provider: "codex" });
    await track(resumer.onTurnEnded(turnEnded("raceApiPending", "codex", failed(CODEX_LIMIT)), api), "raceApiPending codex stop");
    codexPending = (await store.list()).find((j) => j.agentId === "raceApiPending");
    assert.equal(codexPending?.provider, "codex");
  });
  assert.deepEqual((await store.list()).find((j) => j.agentId === "raceApiPending"), codexPending, "API route on old provider never cancels new provider's pending row");

  // Case 4: claude stop resolves to API billing after switch while codex holds a sent row.
  let codexSent: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await runPausedClaude("raceApiSent", async (track) => {
    agents.set("raceApiSent", { provider: "codex" });
    await track(resumer.onTurnEnded(turnEnded("raceApiSent", "codex", failed(CODEX_LIMIT)), api), "raceApiSent codex stop");
    clock = new Date("2026-10-06T06:02:00.000Z");
    await track(resumer.tick(), "raceApiSent tick");
    codexSent = (await store.list()).find((j) => j.agentId === "raceApiSent");
    assert.equal(codexSent?.provider, "codex");
    assert.equal(codexSent?.state, "sent");
  });
  assert.deepEqual((await store.list()).find((j) => j.agentId === "raceApiSent"), codexSent, "API route on old provider never clears new provider's sent row");
  assert.deepEqual((await recorded()).filter((line) => line.includes("api_route")), []);
});

test("turn start or finish on a new provider clears the old provider's sent row", async () => {
  const { api, agents, resumer } = await setup({
    sentStart: { provider: "claude" },
    sentEnd: { provider: "claude" },
  });

  // Create sent claude rows for both agents.
  for (const id of ["sentStart", "sentEnd"]) {
    await resumer.onTurnEnded(turnEnded(id, "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  }
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.equal((await store.list()).find((j) => j.agentId === "sentStart")?.state, "sent");
  assert.equal((await store.list()).find((j) => j.agentId === "sentEnd")?.state, "sent");

  // Switch sentStart to codex and start a codex turn: old claude sent row must be cleared so
  // a later codex stop starts fresh at attempts: 0.
  agents.set("sentStart", { provider: "codex" });
  await resumer.onTurnStarted("sentStart", api, "codex");
  assert.equal((await store.list()).find((j) => j.agentId === "sentStart"), undefined);
  await resumer.onTurnEnded(turnEnded("sentStart", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sentStart")?.attempts, 0);

  // Switch sentEnd to codex and finish a codex turn: old claude sent row must be cleared too.
  agents.set("sentEnd", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("sentEnd", "codex", { kind: "completed" }, []), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sentEnd"), undefined);
});

test("startup scan lastError path synthesizes baseline from timeline so delivery does not self-cancel", async () => {
  const { api, resumer, sent } = await setup({
    err1: {
      provider: "codex",
      status: "error",
      lastError: CODEX_LIMIT,
      lastUserMessageAt: "2026-10-06T02:00:00.000Z",
    },
  }, {
    timelineEntries: {
      err1: [
        { seqStart: 1, timestamp: "2026-10-06T02:00:00.000Z", item: { type: "user_message", text: "earlier" } },
        { seqStart: 2, timestamp: "2026-10-06T02:05:00.000Z", item: { type: "user_message", text: "prompt that hit limit" } },
      ],
    },
  });

  const job = (await store.list()).find((j) => j.agentId === "err1");
  assert.equal(job?.baseline, "2026-10-06T02:05:00.000Z");

  assert.deepEqual(await resumer.resumeNow(api, "err1", await pinOf(store, "err1")), { result: "sent" });
  assert.deepEqual(sent, [{ agentId: "err1", text: CONTINUE_PROMPT }]);
});

test("request timeout fallback is scoped to queue reads and does not bypass workspace checks or drop send claims", async () => {
  const timeoutError = (label: string) => Object.assign(new Error(`No response to ${label} after 30000ms`), {
    name: "DaemonConnectionError",
    code: "DAEMON_REQUEST_TIMEOUT",
  });

  // Case 1: legacy pending job (no stored background flag) in a workspace whose refresh times out
  // while resumeBackground is off must NOT fall back to non-background and send.
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "legacy-bg", agentId: "bg1", provider: "codex", resetAt: null,
      dueAt: "2026-10-06T02:30:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0, state: "pending", enabled: true,
    }],
  }));
  const wsOpts: FakeOptions = {
    backgroundWorkspaces: ["wks-bg"],
    workspaceError: timeoutError("workspace.refresh"),
  };
  const wsFake = await setup({ bg1: { provider: "codex", workspaceId: "wks-bg" } }, wsOpts);
  await assert.rejects(
    () => wsFake.resumer.resumeNow(wsFake.api, "bg1", { id: "legacy-bg", dueAt: "2026-10-06T02:30:00.000Z" }),
    /No response to workspace\.refresh/,
  );
  assert.deepEqual(wsFake.sent, [], "workspace timeout must never send into a background workspace");
  assert.equal((await store.list()).find((j) => j.agentId === "bg1")?.state, "pending");

  // Case 2: send() acknowledgement timeout must preserve the sending claim instead of deleting it
  // and recording a definite send_failed.
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [] }));
  const sendOpts: FakeOptions = {};
  const sendFake = await setup({ s1: { provider: "codex" } }, sendOpts);
  await sendFake.resumer.onTurnEnded(turnEnded("s1", "codex", failed(CODEX_LIMIT)), sendFake.api);
  sendOpts.sendError = timeoutError("agent.send");
  const sendPin = await pinOf(store, "s1");
  await assert.rejects(
    () => sendFake.resumer.resumeNow(sendFake.api, "s1", sendPin),
    /No response to agent\.send/,
  );
  assert.equal((await store.list()).find((j) => j.agentId === "s1")?.state, "sending", "claim stays intact for restart recovery");
  assert.deepEqual((await recorded()).filter((line) => line.includes("send_failed")), []);
});

test("startup scan retires obsolete old-provider pending and sent rows before scheduling the current provider's missed stop", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [
      {
        id: "old-sent", agentId: "sc1", provider: "claude", resetAt: "2026-10-06T06:00:00.000Z",
        dueAt: "2026-10-06T06:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
        attempts: 3, retries: 2, state: "sent", enabled: true,
      },
      {
        id: "old-pending", agentId: "sc2", provider: "claude", resetAt: "2026-10-06T06:00:00.000Z",
        dueAt: "2026-10-06T06:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
        attempts: 2, retries: 1, state: "pending", enabled: true,
      },
    ],
  }));

  await setup({
    sc1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, title: "Switched from sent" },
    sc2: { provider: "codex", status: "error", lastError: CODEX_LIMIT, title: "Switched from pending" },
  });

  const jobs = await store.list();
  const sc1 = jobs.find((j) => j.agentId === "sc1");
  const sc2 = jobs.find((j) => j.agentId === "sc2");
  assert.equal(sc1?.provider, "codex");
  assert.equal(sc1?.state, "pending");
  assert.equal(sc1?.attempts, 0, "does not inherit old provider's sent attempts");
  assert.equal(sc2?.provider, "codex");
  assert.equal(sc2?.state, "pending");
  assert.equal(sc2?.attempts, 0, "does not inherit old provider's pending attempts");
  assert.deepEqual(await recorded(), ["sc2 canceled/provider_changed"]);
});

test("a delayed old-provider stop never uses or discards the new provider's remembered session launch", async () => {
  const gate = createGate();
  let pauseNextSettings = false;
  const seenTokens: Array<{ source: string; claudeSetupToken?: string }> = [];

  const { api, agents, resumer } = await setup({
    launch1: { provider: "codex" },
  }, {
    readSettings: async () => {
      if (pauseNextSettings) {
        pauseNextSettings = false;
        await gate.park();
      }
      return DEFAULT_PROVIDER_SETTINGS;
    },
    readSubscription: async (_api, _agent, source, _at, _launch, _mode, tokens) => {
      seenTokens.push({ source, claudeSetupToken: tokens?.CLAUDE_CODE_OAUTH_TOKEN });
      if (source === "codex") return { auth: "api", status: "unknown" };
      return { auth: "subscription", status: "ready", identity: "claude-acct" };
    },
  });

  // Pause the codex turn-end after loadAgent() (still codex) and right before schedule() runs.
  pauseNextSettings = true;
  await withTrackedCleanup(() => gate.release(), async (_track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("launch1", "codex", failed(CODEX_LIMIT)), api), "launch1 inflight");
    await withDeadline(gate.paused, "launch1 pause");

    // Switch agent to claude and open its session with a claude setup token.
    agents.set("launch1", { provider: "claude" });
    resumer.rememberSession({
      agentId: "launch1",
      provider: "claude",
      purpose: "interactive",
      reason: "create",
      env: { CLAUDE_CODE_OAUTH_TOKEN: "claude-secret-token" },
    });
  });
  assert.deepEqual(seenTokens, [{ source: "codex", claudeSetupToken: undefined }]);

  // Next claude stop must still receive claude's remembered session token.
  await resumer.onTurnEnded(turnEnded("launch1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  assert.deepEqual(seenTokens, [
    { source: "codex", claudeSetupToken: undefined },
    { source: "claude", claudeSetupToken: "claude-secret-token" },
  ]);
});

test("stale turn and close events from an old provider never clear the current provider's recovery grace", async () => {
  const { api, resumer, sent } = await setup({
    rg1: { provider: "codex", status: "idle" },
  }, {
    resumeOnStartup: true,
  });

  await resumer.onTurnEnded(turnEnded("rg1", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");

  // External Paseo restart recovery opens codex session while snapshot still reads idle.
  resumer.rememberSession({ agentId: "rg1", provider: "codex", purpose: "interactive", reason: "resume", env: {} });
  const pin = await pinOf(store, "rg1");
  assert.deepEqual(await resumer.resumeNow(api, "rg1", pin), { result: "busy" });

  // Stale events from an old claude runtime must leave codex's recovery hold intact.
  await resumer.onTurnStarted("rg1", api, "claude");
  await resumer.onTurnEnded(turnEnded("rg1", "claude", { kind: "completed" }, []), api);
  resumer.onAgentClosed("rg1", "claude");
  assert.deepEqual(await resumer.resumeNow(api, "rg1", pin), { result: "busy" });
  assert.deepEqual(sent, []);

  // Once codex itself starts a turn (or closes), recovery grace clears and delivery can proceed.
  resumer.onAgentClosed("rg1", "codex");
  assert.deepEqual(await resumer.resumeNow(api, "rg1", pin), { result: "sent" });
  assert.deepEqual(sent, [{ agentId: "rg1", text: CONTINUE_PROMPT }]);
});

test("startup scan never retires an old-provider row ahead of schedule when the agent switches back during inspection", async () => {
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "claude-row", agentId: "scBack", provider: "claude", resetAt: "2026-10-06T06:00:00.000Z",
      dueAt: "2026-10-06T06:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0, retries: 0, state: "pending", enabled: true,
    }],
  }));

  let agentsMap: Map<string, Partial<PaseoAgent>> | undefined;
  const fake = await setup({
    scBack: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
  }, {
    readSubscription: async () => {
      // While scan's schedule() inspects codex, the agent switches back to claude.
      agentsMap?.set("scBack", { provider: "claude", status: "idle" });
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });
  agentsMap = fake.agents;

  // Trigger a fresh scan after wiring agentsMap so readSubscription flips scBack mid-inspect.
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "claude-row", agentId: "scBack", provider: "claude", resetAt: "2026-10-06T06:00:00.000Z",
      dueAt: "2026-10-06T06:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0, retries: 0, state: "pending", enabled: true,
    }],
  }));
  fake.agents.set("scBack", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
  await fake.resumer.scan(fake.api);

  const row = (await store.list()).find((j) => j.agentId === "scBack");
  assert.equal(row?.id, "claude-row", "claude reservation must survive when scan aborts before writing");
  assert.equal(row?.provider, "claude");
});

test("a recovery turn starting during the final queue read holds delivery instead of sending a duplicate continue", async () => {
  let inPostUsageCheck = false;
  let fireRecovery: (() => Promise<void>) | null = null;
  const { api, resumer, sent } = await setup({
    qRec: { provider: "codex", status: "idle" },
  }, {
    resumeOnStartup: true,
    readSubscription: async (_api, _agent, _source, _at, _launch, mode) => {
      if (mode !== "identity") inPostUsageCheck = true;
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
    onQueueList: async (agentId) => {
      if (agentId !== "qRec" || !inPostUsageCheck) return;
      inPostUsageCheck = false;
      await fireRecovery?.();
    },
  });

  await resumer.onTurnEnded(turnEnded("qRec", "codex", failed(CODEX_LIMIT)), api);
  fireRecovery = async () => {
    resumer.rememberSession({ agentId: "qRec", provider: "codex", purpose: "interactive", reason: "resume", env: {} });
    await resumer.onTurnStarted("qRec", api, "codex");
  };

  const pin = await pinOf(store, "qRec");
  assert.deepEqual(await resumer.resumeNow(api, "qRec", pin), { result: "busy" });
  assert.deepEqual(sent, [], "never sends a second continue into a recovery turn that started mid-check");
});

test("an external recovery session opening during the final Labs read holds an overload retry", async () => {
  let inPostUsageCheck = false;
  let onFinalLabs: (() => void) | null = null;
  const { api, resumer, sent } = await setup({
    oRec: { provider: "codex", status: "idle" },
  }, {
    resumeOnStartup: true,
    readResumeSettings: async () => {
      if (inPostUsageCheck) {
        inPostUsageCheck = false;
        onFinalLabs?.();
      }
      return labs;
    },
    readSubscription: async (_api, _agent, _source, _at, _launch, mode) => {
      if (mode !== "identity") inPostUsageCheck = true;
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  await resumer.onTurnEnded(turnEnded("oRec", "codex", failed(CAPACITY)), api);
  onFinalLabs = () => {
    resumer.rememberSession({ agentId: "oRec", provider: "codex", purpose: "interactive", reason: "resume", env: {} });
  };

  const pin = await pinOf(store, "oRec");
  assert.deepEqual(await resumer.resumeNow(api, "oRec", pin), { result: "busy" });
  assert.deepEqual(sent, [], "never sends an overload retry while startup recovery is opening");
});

test("an in-flight API-billing stop after a provider switch retires the old provider's pending row as provider_changed", async () => {
  let pauseNext = false;
  const gate = createGate();
  let nextAuth: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "codex-acct" };

  const { api, agents, resumer } = await setup({
    apiSwitch: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseNext) {
        pauseNext = false;
        await gate.park();
      }
      return nextAuth;
    },
  });

  // Establish a pending codex reservation first.
  await resumer.onTurnEnded(turnEnded("apiSwitch", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "apiSwitch")?.provider, "codex");

  // A second codex stop starts account inspection; while paused, the agent switches to claude,
  // and the codex inspection resolves as API billing.
  pauseNext = true;
  nextAuth = { auth: "api", status: "unknown" };
  await withTrackedCleanup(() => gate.release(), async (_track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("apiSwitch", "codex", failed(CODEX_LIMIT)), api), "apiSwitch inflight");
    await withDeadline(gate.paused, "apiSwitch pause");
    agents.set("apiSwitch", { provider: "claude" });
  });

  assert.equal((await store.list()).find((j) => j.agentId === "apiSwitch"), undefined);
  assert.deepEqual(await recorded(), ["apiSwitch canceled/provider_changed"]);
});

test("an in-flight subscription stop after a provider switch retires the old provider's pending and sent rows", async () => {
  let pauseNext = false;
  let gate = createGate();

  const { api, agents, resumer } = await setup({
    subPending: { provider: "codex" },
    subSent: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseNext) {
        pauseNext = false;
        await gate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Case 1: pending codex row retired as provider_changed when switched to claude during inspect().
  await resumer.onTurnEnded(turnEnded("subPending", "codex", failed(CODEX_LIMIT)), api);
  pauseNext = true;
  await withTrackedCleanup(() => gate.release(), async (_track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("subPending", "codex", failed(CODEX_LIMIT)), api), "subPending inflight");
    await withDeadline(gate.paused, "subPending pause");
    agents.set("subPending", { provider: "claude" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "subPending"), undefined);
  assert.deepEqual(await recorded(), ["subPending canceled/provider_changed"]);

  // Case 2: sent codex row cleared quietly when switched to claude during inspect().
  await resumer.onTurnEnded(turnEnded("subSent", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal((await store.list()).find((j) => j.agentId === "subSent")?.state, "sent");

  gate = createGate();
  pauseNext = true;
  await withTrackedCleanup(() => gate.release(), async (_track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("subSent", "codex", failed(CODEX_LIMIT)), api), "subSent inflight");
    await withDeadline(gate.paused, "subSent pause");
    agents.set("subSent", { provider: "claude" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "subSent"), undefined);
  assert.deepEqual(await recorded(), ["subPending canceled/provider_changed", "subSent continued"]);
});

test("a refresh timeout during API-billing retirement preserves the live launch so the next delivery still excludes API billing", async () => {
  const timeoutError = Object.assign(new Error("No response to agent.refresh after 30000ms"), {
    name: "DaemonConnectionError",
    code: "DAEMON_REQUEST_TIMEOUT",
  });
  const realReader = createSubscriptionReader({ run: async () => { throw new Error("must not spawn agy"); } });
  let afterInspect = false;
  const opts: FakeOptions = {
    readSubscription: async (...args) => {
      const result = await realReader(...args);
      if (result.auth === "api") afterInspect = true;
      return result;
    },
  };
  // Uses the real default subscription reader for Antigravity (no CLI spawn, inspects GEMINI_API_KEY).
  const { api, resumer, sent } = await setup({
    agyApi: { provider: "antigravity" },
  }, opts);

  // Create a pending reservation before any API key is present in the session launch.
  await resumer.onTurnEnded(turnEnded("agyApi", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "agyApi")?.state, "pending");

  // Reopen the session with GEMINI_API_KEY (only in live launch, not in the saved job).
  resumer.rememberSession({
    agentId: "agyApi",
    provider: "antigravity",
    purpose: "interactive",
    reason: "resume",
    env: { GEMINI_API_KEY: "live-only-api-key" },
  });

  // Trigger a limit stop whose post-inspect refresh times out.
  opts.duringAgentRefresh = async () => {
    if (afterInspect) {
      afterInspect = false;
      throw timeoutError;
    }
  };
  await resumer.onTurnEnded(turnEnded("agyApi", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "agyApi")?.state, "pending", "timed-out stop left reservation pending");

  // Next Resume now must still observe the live launch's GEMINI_API_KEY and cancel as api_route.
  opts.duringAgentRefresh = undefined;
  assert.deepEqual(
    await resumer.resumeNow(api, "agyApi", await pinOf(store, "agyApi")),
    { result: "canceled", reason: "api_route" },
  );
  assert.deepEqual(sent, [], "never sends into an API-billed session after a refresh timeout");
});

test("a delayed stop that sees a provider switch never retires a replacement reservation written after it started", async () => {
  let pauseNext = false;
  const gate = createGate();

  const { api, agents, resumer } = await setup({
    swRep: { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  }, {
    readSubscription: async () => {
      if (pauseNext) {
        pauseNext = false;
        await gate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Establish initial codex reservation r1.
  await resumer.onTurnEnded(turnEnded("swRep", "codex", failed(CODEX_LIMIT)), api);
  const r1 = (await store.list()).find((j) => j.agentId === "swRep");
  assert.ok(r1);

  // Stop 1 observes r1 and pauses in inspect().
  pauseNext = true;
  let r2: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("swRep", "codex", failed(CODEX_LIMIT)), api), "swRep inflight");
    await withDeadline(gate.paused, "swRep pause");
    // Meanwhile a new user message + codex stop replaces r1 with r2, then the agent switches to claude.
    agents.set("swRep", { provider: "codex", lastUserMessageAt: "2026-10-06T02:10:00.000Z" });
    await track(resumer.onTurnEnded(turnEnded("swRep", "codex", failed(CODEX_LIMIT)), api), "swRep competing stop");
    r2 = (await store.list()).find((j) => j.agentId === "swRep");
    assert.ok(r2 && r2.id !== r1.id, "replacement reservation r2 was created");
    agents.set("swRep", { provider: "claude", lastUserMessageAt: "2026-10-06T02:10:00.000Z" });
  });

  assert.deepEqual((await store.list()).find((j) => j.agentId === "swRep"), r2, "delayed stop targeting r1 must not retire replacement r2");
  assert.deepEqual((await recorded()).filter((line) => line.includes("provider_changed")), []);
});

test("a live API-key session launch survives both an inconclusive store-read retirement and a successful retirement while open", async () => {
  const realStore = store;
  let simulateStoreReadFailure = false;
  store = {
    list: () => realStore.list(),
    update: (agentId, change) => {
      if (simulateStoreReadFailure) {
        simulateStoreReadFailure = false;
        return Promise.resolve(null);
      }
      return realStore.update(agentId, change);
    },
  };

  const { api, resumer, sent } = await setup({
    agyStore: { provider: "antigravity" },
    agyOpen: { provider: "antigravity" },
  }, {
    readSubscription: createSubscriptionReader({ run: async () => { throw new Error("must not spawn agy"); } }),
  });

  // Case 1: transient store-read failure leaves pending row intact; live API-key launch must remain for next delivery.
  await resumer.onTurnEnded(turnEnded("agyStore", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  resumer.rememberSession({
    agentId: "agyStore",
    provider: "antigravity",
    purpose: "interactive",
    reason: "resume",
    env: { GEMINI_API_KEY: "live-api-key" },
  });
  simulateStoreReadFailure = true;
  await resumer.onTurnEnded(turnEnded("agyStore", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "agyStore")?.state, "pending");
  assert.deepEqual(
    await resumer.resumeNow(api, "agyStore", await pinOf(store, "agyStore")),
    { result: "canceled", reason: "api_route" },
  );
  assert.deepEqual(sent, []);

  // Case 2: after a successful API retirement, a second limit stop in the same open session still excludes API billing.
  await resumer.onTurnEnded(turnEnded("agyOpen", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  resumer.rememberSession({
    agentId: "agyOpen",
    provider: "antigravity",
    purpose: "interactive",
    reason: "resume",
    env: { GEMINI_API_KEY: "live-api-key-2" },
  });
  await resumer.onTurnEnded(turnEnded("agyOpen", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "agyOpen"), undefined);
  await resumer.onTurnEnded(turnEnded("agyOpen", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "agyOpen"), undefined, "second stop in the same open API session must not schedule");
});

test("delivery adopts a fresher agent snapshot returned by Paseo 0.19 timeline refetch", async () => {
  const opts: FakeOptions = {};
  const { api, resumer, sent } = await setup({
    tlSwitch: { provider: "claude" },
    tlPerm: { provider: "claude" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("tlSwitch", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("tlPerm", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);

  opts.timelineAgents = {
    tlSwitch: { provider: "codex", title: "Switched in timeline" },
    tlPerm: { provider: "claude", attentionReason: "permission", title: "Waiting on permission" },
  };
  assert.deepEqual(
    await resumer.resumeNow(api, "tlSwitch", await pinOf(store, "tlSwitch")),
    { result: "canceled", reason: "provider_changed" },
  );
  assert.deepEqual(
    await resumer.resumeNow(api, "tlPerm", await pinOf(store, "tlPerm")),
    { result: "canceled", reason: "permission" },
  );
  assert.deepEqual(sent, []);
});

test("an unreadable timeline during delivery holds the reservation instead of trusting a stale snapshot", async () => {
  const opts: FakeOptions = {};
  const { api, resumer, sent } = await setup({
    tlFail: { provider: "codex" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("tlFail", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");

  const logged = mock.method(console, "error", () => {});
  try {
    for (const failure of ["page", "throw"] as const) {
      opts.timelineFailure = failure;
      await resumer.tick();
      assert.deepEqual(sent, [], `tick must not send on unreadable timeline (${failure})`);
      assert.equal((await store.list()).find((j) => j.agentId === "tlFail")?.state, "pending");
      assert.deepEqual(await resumer.resumeNow(api, "tlFail", await pinOf(store, "tlFail")), { result: "busy" });
    }
  } finally {
    logged.mock.restore();
  }

  opts.timelineFailure = undefined;
  assert.deepEqual(await resumer.resumeNow(api, "tlFail", await pinOf(store, "tlFail")), { result: "sent" });
  assert.deepEqual(sent, [{ agentId: "tlFail", text: CONTINUE_PROMPT }]);
});

test("a recovery turn that starts and finishes during usage inspection still holds Resume now", async () => {
  const gate = createGate();
  let pauseTurnEndTimeline = false;
  let inflightTurnEnd = null as Promise<void> | null;
  let triggerDuringUsage = false;

  const opts: FakeOptions = {
    resumeOnStartup: true,
    usage: [{ providerId: "codex", displayName: `Codex (${CODEX_EMAIL})`, windows: [{ id: "5h", usedPct: 10 }] }],
    duringTimelineRead: async (agentId) => {
      if (agentId === "recMid" && pauseTurnEndTimeline) {
        pauseTurnEndTimeline = false;
        await gate.park();
      }
    },
    duringListUsage: async () => {
      if (!triggerDuringUsage) return;
      triggerDuringUsage = false;
      resumer.rememberSession({ agentId: "recMid", provider: "codex", purpose: "interactive", reason: "resume", env: {} });
      await resumer.onTurnStarted("recMid", api, "codex");
      pauseTurnEndTimeline = true;
      inflightTurnEnd = resumer.onTurnEnded(turnEnded("recMid", "codex", { kind: "completed" }, []), api);
      inflightTurnEnd.catch(() => {});
      await withDeadline(gate.paused, "recMid turn-end timeline pause");
    },
  };
  const { api, resumer, sent } = await setup({
    recMid: { provider: "codex", status: "idle" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("recMid", "codex", failed(CODEX_LIMIT)), api);
  triggerDuringUsage = true;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    const pin = await pinOf(store, "recMid");
    try {
      assert.deepEqual(await track(resumer.resumeNow(api, "recMid", pin), "recMid resumeNow 1"), { result: "busy" });
      // A second attempt before the in-flight turn-end finishes settling must ALSO wait.
      assert.deepEqual(await track(resumer.resumeNow(api, "recMid", pin), "recMid resumeNow 2"), { result: "busy" });
      assert.deepEqual(sent, [], "never sends a duplicate continue while recovery turn-end is still settling");
    } finally {
      if (inflightTurnEnd) trackBg(inflightTurnEnd, "recMid turn-end");
    }
  });
  assert.deepEqual(await recorded(), ["recMid canceled/turn_finished"]);
});

test("startup scan finding API billing leaves existing same-provider sent and concurrent pending rows untouched", async () => {
  const realReader = createSubscriptionReader({ run: async () => { throw new Error("must not spawn agy"); } });
  let onInspectPending: (() => Promise<void>) | null = null;

  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "sent-agy", agentId: "scApiSent", provider: "antigravity", resetAt: "2026-10-06T05:00:00.000Z",
      dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 2, retries: 0, state: "sent", enabled: true,
    }],
  }));

  const { api, resumer } = await setup({
    scApiSent: { provider: "antigravity", status: "idle" },
    scApiPend: { provider: "antigravity", status: "idle" },
  }, {
    timelines: {
      scApiSent: [{ type: "assistant_message", text: ANTIGRAVITY_LIMIT }],
      scApiPend: [{ type: "assistant_message", text: ANTIGRAVITY_LIMIT }],
    },
    readSubscription: async (rApi, agent, source, at, launch, mode, tokens) => {
      const result = await realReader(rApi, agent, source, at, launch, mode, tokens);
      if (agent.id === "scApiPend" && onInspectPending) {
        const hook = onInspectPending;
        onInspectPending = null;
        await hook();
      }
      return result;
    },
  });

  // Re-run scan with live GEMINI_API_KEY sessions for both agents.
  await writeFile(join(dir, "jobs.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "sent-agy", agentId: "scApiSent", provider: "antigravity", resetAt: "2026-10-06T05:00:00.000Z",
      dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 2, retries: 0, state: "sent", enabled: true,
    }],
  }));
  resumer.rememberSession({ agentId: "scApiSent", provider: "antigravity", purpose: "interactive", reason: "resume", env: { GEMINI_API_KEY: "k1" } });
  resumer.rememberSession({ agentId: "scApiPend", provider: "antigravity", purpose: "interactive", reason: "resume", env: { GEMINI_API_KEY: "k2" } });
  onInspectPending = async () => {
    await store.update("scApiPend", () => ({
      id: "concurrent-pend", agentId: "scApiPend", provider: "antigravity", resetAt: "2026-10-06T05:00:00.000Z",
      dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0, retries: 0, state: "pending", enabled: true,
    }));
  };

  await resumer.scan(api);
  const jobs = await store.list();
  assert.equal(jobs.find((j) => j.agentId === "scApiSent")?.id, "sent-agy", "scan API result leaves same-provider sent row intact");
  assert.equal(jobs.find((j) => j.agentId === "scApiPend")?.id, "concurrent-pend", "scan API result leaves concurrently created pending row intact");
  assert.deepEqual((await recorded()).filter((line) => line.includes("api_route")), []);
});

test("a queue reconnect upgrade error on a known 0.19+ host holds the current delivery attempt", async () => {
  const queues: NonNullable<FakeOptions["queues"]> = { qReconn: { held: false, items: [] } };
  const opts: FakeOptions = {
    queues,
    usage: [{ providerId: "claude", displayName: `Claude (${MAIN_EMAIL})`, windows: [{ id: "5h", usedPct: 10 }] }],
    duringListUsage: async () => {
      // Simulate daemon reconnect clearing server info before the final pre-claim queue read.
      opts.queueError = new Error("Update the host to view or manage an agent's message queue.");
    },
  };
  const { api, resumer, sent } = await setup({
    qReconn: { provider: "claude" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("qReconn", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  const logged = mock.method(console, "error", () => {});
  try {
    assert.deepEqual(await resumer.resumeNow(api, "qReconn", await pinOf(store, "qReconn")), { result: "busy" });
    assert.deepEqual(sent, [], "must not bypass the queue gate during reconnect negotiation");
  } finally {
    logged.mock.restore();
  }

  // Once reconnected, the queued user message cancels the reservation.
  opts.duringListUsage = undefined;
  opts.queueError = undefined;
  queues.qReconn = { held: false, items: [{ sender: { kind: "user" }, held: false }] };
  assert.deepEqual(
    await resumer.resumeNow(api, "qReconn", await pinOf(store, "qReconn")),
    { result: "canceled", reason: "new_message" },
  );
  assert.deepEqual(sent, []);
});

test("delivery cancels as subagent when a parent link first appears on the timeline agent snapshot", async () => {
  const opts: FakeOptions = {};
  const { api, resumer, sent } = await setup({
    tlSub: { provider: "claude" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("tlSub", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  opts.timelineAgents = {
    tlSub: { provider: "claude", labels: SUBAGENT_LABEL, title: "Linked subagent" },
  };
  assert.deepEqual(
    await resumer.resumeNow(api, "tlSub", await pinOf(store, "tlSub")),
    { result: "canceled", reason: "subagent" },
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["tlSub canceled/subagent (manual)"]);
});

test("turn-end cleanup uses provider evidence from the timeline snapshot when refresh fails", async () => {
  const opts: FakeOptions = {};
  const { api, resumer } = await setup({
    teSw: { provider: "claude" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("teSw", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  opts.timelineAgents = { teSw: { provider: "codex" } };
  opts.refreshError = new Error("transient refresh error");
  await resumer.onTurnEnded(turnEnded("teSw", "claude", { kind: "completed" }, []), api);
  assert.equal((await store.list()).find((j) => j.agentId === "teSw"), undefined);
  assert.deepEqual(await recorded(), ["teSw canceled/provider_changed"]);
});

test("stale turn-end capturing an old timeline snapshot never erases a new provider's pending or sent row when refresh fails", async () => {
  const opts: FakeOptions = {};
  const { api, agents, resumer } = await setup({
    stalePend: { provider: "codex" },
    staleSent: { provider: "codex" },
  }, opts);

  // Create a sent codex row first, then a pending codex row (after switching away from claude).
  await resumer.onTurnEnded(turnEnded("staleSent", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  const codexSent = (await store.list()).find((j) => j.agentId === "staleSent");
  assert.equal(codexSent?.provider, "codex");
  assert.equal(codexSent?.state, "sent");

  await resumer.onTurnEnded(turnEnded("stalePend", "codex", failed(CODEX_LIMIT)), api);
  const codexPending = (await store.list()).find((j) => j.agentId === "stalePend");
  assert.equal(codexPending?.provider, "codex");
  assert.equal(codexPending?.state, "pending");

  // Simulate delayed claude turn-end whose timeline snapshot was captured before the switch (provider: claude)
  // and whose subsequent loadAgent() fails.
  opts.timelineAgents = {
    stalePend: { provider: "claude" },
    staleSent: { provider: "claude" },
  };
  opts.refreshError = new Error("transient refresh error");
  await resumer.onTurnEnded(turnEnded("stalePend", "claude", { kind: "completed" }, []), api);
  await resumer.onTurnEnded(turnEnded("staleSent", "claude", { kind: "completed" }, []), api);
  assert.deepEqual((await store.list()).find((j) => j.agentId === "stalePend"), codexPending, "stale claude snapshot must not cancel codex pending row");
  assert.deepEqual((await store.list()).find((j) => j.agentId === "staleSent"), codexSent, "stale claude snapshot must not clear codex sent row");
  assert.deepEqual((await recorded()).filter((line) => line.includes("provider_changed")), []);
  void agents;
});

test("an external startup-recovery session opening during a timeline read still holds delivery", async () => {
  let fireRecovery: (() => void) | null = null;
  const opts: FakeOptions = {
    resumeOnStartup: true,
    duringTimelineRead: async (agentId) => {
      if (agentId === "recTimeline" && fireRecovery) {
        const run = fireRecovery;
        fireRecovery = null;
        run();
      }
    },
  };
  const { api, resumer, sent } = await setup({
    recTimeline: { provider: "claude", status: "closed" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("recTimeline", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  fireRecovery = () => {
    resumer.rememberSession({ agentId: "recTimeline", provider: "claude", purpose: "interactive", reason: "resume", env: {} });
  };

  assert.deepEqual(await resumer.resumeNow(api, "recTimeline", await pinOf(store, "recTimeline")), { result: "busy" });
  assert.deepEqual(sent, [], "external recovery open during timeline read must hold delivery instead of sending a duplicate");
});

test("a delayed turn-end after switching away and back never erases a replacement reservation when refresh fails", async () => {
  let pauseNextResumeSettings = false;
  const gate = createGate();

  const opts: FakeOptions = {
    readResumeSettings: async () => {
      if (pauseNextResumeSettings) {
        pauseNextResumeSettings = false;
        await gate.park();
      }
      return DEFAULT_RESUME_SETTINGS;
    },
  };
  const { api, agents, resumer } = await setup({
    swBack: { provider: "codex" },
  }, opts);

  // Old Codex completion reads a Claude timeline snapshot and pauses right after readTimeline (in isOverloadStop).
  opts.timelineAgents = { swBack: { provider: "claude" } };
  pauseNextResumeSettings = true;
  await withTrackedCleanup(() => gate.release(), async (_track, trackBg) => {
    const oldComp = resumer.onTurnEnded(turnEnded("swBack", "codex", { kind: "completed" }, []), api);
    trackBg(oldComp, "swBack old completion");
    await withDeadline(gate.paused, "swBack old completion pause");
    // Meanwhile the agent switches back to Codex and a new limit stop arrives; refresh fails on the old completion.
    opts.timelineAgents = { swBack: { provider: "codex" } };
    agents.set("swBack", { provider: "codex" });
    opts.refreshError = new Error("transient refresh error");
    const replacementStop = resumer.onTurnEnded(turnEnded("swBack", "codex", failed(CODEX_LIMIT)), api);
    trackBg(replacementStop, "swBack replacement stop");
    gate.release();
    await withDeadline(oldComp, "swBack old completion finishes");
    opts.refreshError = undefined;
    await withDeadline(replacementStop, "swBack replacement stop finishes");
  });

  const replacement = (await store.list()).find((j) => j.agentId === "swBack");
  assert.equal(replacement?.provider, "codex", "replacement reservation created after old turn-end started must survive");
  assert.deepEqual((await recorded()).filter((line) => line.includes("provider_changed")), []);
});

test("turn-end cleanup uses a newer lastUserMessageAt from the timeline snapshot when refresh fails and the prompt is outside the tail", async () => {
  const opts: FakeOptions = {};
  const { api, resumer } = await setup({
    tlMsgFail: { provider: "claude", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
    tlMsgDone: { provider: "claude", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  }, opts);

  await resumer.onTurnEnded(turnEnded("tlMsgFail", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("tlMsgDone", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);

  // Timeline page has no user_message among the 20 tail items, but its agent snapshot carries the newer timestamp.
  opts.timelineEntries = { tlMsgFail: [], tlMsgDone: [] };
  opts.timelineAgents = {
    tlMsgFail: { provider: "claude", lastUserMessageAt: "2026-10-06T02:10:00.000Z" },
    tlMsgDone: { provider: "claude", lastUserMessageAt: "2026-10-06T02:10:00.000Z" },
  };
  opts.refreshError = new Error("transient refresh error");

  await resumer.onTurnEnded(turnEnded("tlMsgFail", "claude", failed("network hiccup")), api);
  await resumer.onTurnEnded(turnEnded("tlMsgDone", "claude", { kind: "completed" }, []), api);
  assert.deepEqual((await store.list()).filter((j) => j.agentId === "tlMsgFail" || j.agentId === "tlMsgDone"), []);
  assert.deepEqual(await recorded(), ["tlMsgFail canceled/new_message", "tlMsgDone canceled/new_message"]);
});

test("a delayed limit stop never rewrites a replacement reservation created after switching away and back", async () => {
  let pauseNext = false;
  const gate = createGate();

  const { api, agents, resumer } = await setup({
    swLim: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseNext) {
        pauseNext = false;
        await gate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Delayed Codex limit stop with reset in 4 hours (07:00) pauses in inspect().
  pauseNext = true;
  let replacement: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    trackBg(
      resumer.onTurnEnded(turnEnded("swLim", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")), api),
      "swLim delayed stop",
    );
    await withDeadline(gate.paused, "swLim pause");
    // Switch to Claude and back to Codex, then a new Codex stop creates a replacement with reset in 2 hours (05:00).
    agents.set("swLim", { provider: "claude" });
    agents.set("swLim", { provider: "codex" });
    await track(resumer.onTurnEnded(turnEnded("swLim", "codex", failed(CODEX_LIMIT)), api), "swLim replacement stop");
    replacement = (await store.list()).find((j) => j.agentId === "swLim");
    assert.equal(replacement?.resetAt, "2026-10-06T05:00:00.000Z");
  });

  assert.deepEqual((await store.list()).find((j) => j.agentId === "swLim"), replacement, "delayed stop must not rewrite replacement reset");
});

test("two same-provider limit stops sharing a user-message timestamp always keep the newer stop's reset in both write orders", async () => {
  const olderGate = createGate();
  const newerGate = createGate();
  let inspectCount = 0;

  const { api, resumer } = await setup({
    sameTs: { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  }, {
    readSubscription: async () => {
      inspectCount += 1;
      if (inspectCount === 1) await olderGate.park();
      else if (inspectCount === 2) await newerGate.park();
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Both stops start seeing an empty store and the same lastUserMessageAt; stop 1 (07:00) writes BEFORE stop 2 (05:00).
  await withTrackedCleanup(() => { olderGate.release(); newerGate.release(); }, async (_track, trackBg) => {
    const olderStop = resumer.onTurnEnded(
      turnEnded("sameTs", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")),
      api,
    );
    trackBg(olderStop, "sameTs older stop");
    await withDeadline(olderGate.paused, "sameTs older pause");

    const newerStop = resumer.onTurnEnded(turnEnded("sameTs", "codex", failed(CODEX_LIMIT)), api);
    trackBg(newerStop, "sameTs newer stop");
    await withDeadline(newerGate.paused, "sameTs newer pause");

    olderGate.release();
    await withDeadline(olderStop, "sameTs older write");

    newerGate.release();
    await withDeadline(newerStop, "sameTs newer write");
  });

  assert.equal(
    (await store.list()).find((j) => j.agentId === "sameTs")?.resetAt,
    "2026-10-06T05:00:00.000Z",
    "newer stop must win even when both stops saw an empty store and equal baseline",
  );
});

test("a newer stop that confirms the existing reset still blocks an older stop from overwriting it", async () => {
  let pauseNext = false;
  const gate = createGate();
  const { api, resumer } = await setup({
    confirmOrd: { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  }, {
    readSubscription: async () => {
      if (pauseNext) {
        pauseNext = false;
        await gate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Seed existing 05:00 reservation.
  await resumer.onTurnEnded(turnEnded("confirmOrd", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "confirmOrd")?.resetAt, "2026-10-06T05:00:00.000Z");

  // Older stop (07:00) pauses in inspect(); newer stop confirms the same 05:00 reset (no store write).
  pauseNext = true;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    trackBg(
      resumer.onTurnEnded(turnEnded("confirmOrd", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")), api),
      "confirmOrd older stop",
    );
    await withDeadline(gate.paused, "confirmOrd pause");
    await track(resumer.onTurnEnded(turnEnded("confirmOrd", "codex", failed(CODEX_LIMIT)), api), "confirmOrd confirming stop");
  });

  assert.equal((await store.list()).find((j) => j.agentId === "confirmOrd")?.resetAt, "2026-10-06T05:00:00.000Z");
});

test("delayed API and subscription stops respect turn order across switch-away-and-back and cancellations", async () => {
  let pauseNext = false;
  let gate = createGate();
  let nextAuth: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "codex-acct" };

  const { api, agents, resumer } = await setup({
    apiLate: { provider: "codex" },
    subLate: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseNext) {
        pauseNext = false;
        await gate.park();
      }
      return nextAuth;
    },
  });

  // Case 1: delayed Codex API-billing check must not cancel a replacement Codex subscription row after switching away and back.
  pauseNext = true;
  let replacement: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    nextAuth = { auth: "api", status: "unknown" };
    trackBg(resumer.onTurnEnded(turnEnded("apiLate", "codex", failed(CODEX_LIMIT)), api), "apiLate delayed api stop");
    await withDeadline(gate.paused, "apiLate pause");
    agents.set("apiLate", { provider: "claude" });
    agents.set("apiLate", { provider: "codex" });
    nextAuth = { auth: "subscription", status: "ready", identity: "codex-acct" };
    await track(resumer.onTurnEnded(turnEnded("apiLate", "codex", failed(CODEX_LIMIT)), api), "apiLate replacement stop");
    replacement = (await store.list()).find((j) => j.agentId === "apiLate");
    assert.ok(replacement);
    nextAuth = { auth: "api", status: "unknown" };
  });
  assert.deepEqual((await store.list()).find((j) => j.agentId === "apiLate"), replacement, "stale API check must not cancel newer subscription replacement");

  // Case 2: newer API stop cancels row; delayed older subscription stop must not recreate it.
  nextAuth = { auth: "subscription", status: "ready", identity: "codex-acct" };
  await resumer.onTurnEnded(turnEnded("subLate", "codex", failed(CODEX_LIMIT)), api);
  assert.ok((await store.list()).find((j) => j.agentId === "subLate"), "case 2 must start with a seeded pending reservation");
  gate = createGate();
  pauseNext = true;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    nextAuth = { auth: "subscription", status: "ready", identity: "codex-acct" };
    trackBg(resumer.onTurnEnded(turnEnded("subLate", "codex", failed(CODEX_LIMIT)), api), "subLate older sub stop");
    await withDeadline(gate.paused, "subLate pause");
    nextAuth = { auth: "api", status: "unknown" };
    await track(resumer.onTurnEnded(turnEnded("subLate", "codex", failed(CODEX_LIMIT)), api), "subLate newer api stop");
    assert.equal((await store.list()).find((j) => j.agentId === "subLate"), undefined);
    nextAuth = { auth: "subscription", status: "ready", identity: "codex-acct" };
  });
  assert.equal((await store.list()).find((j) => j.agentId === "subLate"), undefined, "older subscription stop must not recreate row canceled by newer API stop");
  assert.ok((await recorded()).includes("subLate canceled/api_route"), "newer API stop must record api_route cancellation");
});

test("older completions never cancel a newer same-ID plan, and older stops never schedule after a newer completion", async () => {
  let pauseTimeline = false;
  let pauseInspect = false;
  const tlGate = createGate();
  const inspectGate = createGate();

  const { api, resumer } = await setup({
    compOld: { provider: "codex" },
    stopOld: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "compOld" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async () => {
      if (pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Case 1: older completion pauses in readTimeline while a newer limit stop arrives; the newer 07:00 plan survives.
  await resumer.onTurnEnded(turnEnded("compOld", "codex", failed(CODEX_LIMIT)), api);
  pauseTimeline = true;
  await withTrackedCleanup(() => tlGate.release(), async (_track, trackBg) => {
    const oldComp = resumer.onTurnEnded(turnEnded("compOld", "codex", { kind: "completed" }, []), api);
    trackBg(oldComp, "compOld older completion");
    await withDeadline(tlGate.paused, "compOld timeline pause");
    const newerLimit = resumer.onTurnEnded(turnEnded("compOld", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")), api);
    trackBg(newerLimit, "compOld newer limit stop");
    tlGate.release();
    await withDeadline(oldComp, "compOld older completion finishes");
    await withDeadline(newerLimit, "compOld newer limit stop finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "compOld")?.resetAt, "2026-10-06T07:00:00.000Z");

  // Case 2: older limit stop pauses in inspect while a newer completion runs on an empty store.
  pauseInspect = true;
  await withTrackedCleanup(() => inspectGate.release(), async (track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("stopOld", "codex", failed(CODEX_LIMIT)), api), "stopOld older limit stop");
    await withDeadline(inspectGate.paused, "stopOld inspect pause");
    await track(resumer.onTurnEnded(turnEnded("stopOld", "codex", { kind: "completed" }, []), api), "stopOld newer completion");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "stopOld"), undefined, "older stop must not schedule after a newer completion");
});

test("a completion that settles while send is still awaiting acknowledgment prevents persisting a stale sent record and resets attempts for a later stop before ack", async () => {
  const sendGate = createGate();
  const { api, resumer } = await setup({
    fastAck: { provider: "codex" },
    fastAckStop: { provider: "codex" },
  });

  await resumer.onTurnEnded(turnEnded("fastAck", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(api, async (text, original) => {
    await sendGate.park();
    return original(text);
  });

  const pin = await pinOf(store, "fastAck");
  await withTrackedCleanup(() => sendGate.release(), async (track, trackBg) => {
    const delivery = resumer.resumeNow(api, "fastAck", pin);
    trackBg(delivery, "fastAck delivery");
    await withDeadline(sendGate.paused, "fastAck send pause");
    // The turn completes and settles BEFORE send() acknowledges.
    await track(resumer.onTurnEnded(turnEnded("fastAck", "codex", { kind: "completed" }, []), api), "fastAck completion");
    sendGate.release();
    assert.deepEqual(await withDeadline(delivery, "fastAck delivery result"), { result: "sent" });
  });

  assert.equal((await store.list()).find((j) => j.agentId === "fastAck"), undefined, "completed turn must not leave a stale sent row");
  await resumer.onTurnEnded(turnEnded("fastAck", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "fastAck")?.attempts, 0, "next unrelated limit starts at zero attempts");

  // Case 2: a later unrelated limit stop arrives AFTER the completion settled, still BEFORE send() acknowledges.
  const sendGate2 = createGate();
  await resumer.onTurnEnded(turnEnded("fastAckStop", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(api, async (text, original) => {
    await sendGate2.park();
    return original(text);
  });
  const pin2 = await pinOf(store, "fastAckStop");
  await withTrackedCleanup(() => sendGate2.release(), async (track, trackBg) => {
    const delivery2 = resumer.resumeNow(api, "fastAckStop", pin2);
    trackBg(delivery2, "fastAckStop delivery");
    await withDeadline(sendGate2.paused, "fastAckStop send pause");
    await track(resumer.onTurnEnded(turnEnded("fastAckStop", "codex", { kind: "completed" }, []), api), "fastAckStop completion");
    await track(resumer.onTurnEnded(turnEnded("fastAckStop", "codex", failed(CODEX_LIMIT)), api), "fastAckStop later limit");
    sendGate2.release();
    assert.deepEqual(await withDeadline(delivery2, "fastAckStop delivery result"), { result: "sent" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "fastAckStop")?.attempts, 0, "limit after pre-ack completion must start at zero attempts");
});

test("a completed turn clears its sent record even if the row transitioned from sending to sent during timeline read", async () => {
  let transitioned = false;
  const { api, resumer } = await setup({
    sendTrans: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId !== "sendTrans" || transitioned) return;
      transitioned = true;
      await store.update("sendTrans", (current) => (current ? { ...current, state: "sent" } : undefined));
    },
  });

  // Seed a row in state "sending" (same id will become "sent" during onTurnEnded's timeline read).
  await store.update("sendTrans", () => ({
    id: "sent-same-id", agentId: "sendTrans", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0, retries: 0, state: "sending", enabled: true,
  }));

  await resumer.onTurnEnded(turnEnded("sendTrans", "codex", { kind: "completed" }, []), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sendTrans"), undefined, "sent record must be cleared by completed turn");

  // Next limit stop starts fresh at attempts: 0.
  await resumer.onTurnEnded(turnEnded("sendTrans", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sendTrans")?.attempts, 0);

  // Also verify same-ID pending -> sent transition during timeline read clears quietly (no canceled history).
  await store.update("sendTrans", () => ({
    id: "pend-to-sent-id", agentId: "sendTrans", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0, retries: 0, state: "pending", enabled: true,
  }));
  transitioned = false;
  await resumer.onTurnEnded(turnEnded("sendTrans", "codex", { kind: "completed" }, []), api);
  assert.equal((await store.list()).find((j) => j.agentId === "sendTrans"), undefined, "same-id pending -> sent record must be cleared quietly");
  assert.deepEqual(await recorded(), []);
});

test("onTurnEnded samples observedAt before awaiting the store read so a stated reset is not pushed to the next day", async () => {
  const realStore = store;
  let bumpClockOnList = false;
  store = {
    list: async () => {
      if (bumpClockOnList) {
        bumpClockOnList = false;
        // Advance 2 seconds across 15:00 Asia/Seoul (06:00:00Z).
        clock = new Date("2026-10-06T06:00:01.000Z");
      }
      return realStore.list();
    },
    update: (agentId, change) => realStore.update(agentId, change),
  };

  const { api, resumer } = await setup({
    obsClock: { provider: "claude" },
  });

  clock = new Date("2026-10-06T05:59:59.000Z");
  bumpClockOnList = true;
  await resumer.onTurnEnded(turnEnded("obsClock", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api);
  const job = (await realStore.list()).find((j) => j.agentId === "obsClock");
  assert.equal(job?.resetAt, "2026-10-06T06:00:00.000Z", "stated reset must stay on the same day");
  assert.equal(job?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("a delayed subscription stop never rewrites a scan-created replacement after switching away and back", async () => {
  const gate = createGate();
  let pauseFirst = false;

  const { api, agents, resumer } = await setup({
    scanSub: { provider: "codex", status: "idle" },
  }, {
    readSubscription: async () => {
      if (pauseFirst) {
        pauseFirst = false;
        await gate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  await resumer.attach(api);
  pauseFirst = true;
  let replacement: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await withTrackedCleanup(() => gate.release(), async (track, trackBg) => {
    trackBg(
      resumer.onTurnEnded(turnEnded("scanSub", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")), api),
      "scanSub delayed 07:00 stop",
    );
    await withDeadline(gate.paused, "scanSub inspect pause");
    agents.set("scanSub", { provider: "claude", status: "idle" });
    agents.set("scanSub", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
    await track(resumer.scanIfAttached(), "scanSub startup scan replacement");
    replacement = (await store.list()).find((j) => j.agentId === "scanSub");
    assert.equal(replacement?.resetAt, "2026-10-06T04:30:00.000Z", "scan must create the 04:30 replacement");
  });

  const final = (await store.list()).find((j) => j.agentId === "scanSub");
  assert.deepEqual(final, replacement, "delayed stop must not rewrite scan-created replacement");
});

test("newer canceled or ordinary failed turns never suppress an earlier limit stop or completion", async () => {
  const inspectGate = createGate();
  const tlGate = createGate();
  let pauseInspect = false;
  let pauseTimeline = false;

  const { api, resumer } = await setup({
    noopLimit: { provider: "codex" },
    noopFail: { provider: "codex" },
    noopComp: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "noopComp" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async () => {
      if (pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Case 1: canceled turn while earlier limit stop is inspecting must not drop the reservation.
  pauseInspect = true;
  await withTrackedCleanup(() => inspectGate.release(), async (track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("noopLimit", "codex", failed(CODEX_LIMIT)), api), "noopLimit earlier limit");
    await withDeadline(inspectGate.paused, "noopLimit inspect pause");
    await track(resumer.onTurnEnded(turnEnded("noopLimit", "codex", { kind: "canceled", reason: "interrupted" }, []), api), "noopLimit canceled turn");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "noopLimit")?.resetAt, "2026-10-06T05:00:00.000Z");

  // Case 2: ordinary failed turn while earlier limit stop is inspecting must not drop the reservation.
  const inspectGate2 = createGate();
  let pauseInspect2 = true;
  const { api: api2, resumer: resumer2 } = await setup({
    noopFail2: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseInspect2) {
        pauseInspect2 = false;
        await inspectGate2.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });
  await withTrackedCleanup(() => inspectGate2.release(), async (track, trackBg) => {
    trackBg(resumer2.onTurnEnded(turnEnded("noopFail2", "codex", failed(CODEX_LIMIT)), api2), "noopFail2 earlier limit");
    await withDeadline(inspectGate2.paused, "noopFail2 inspect pause");
    await track(resumer2.onTurnEnded(turnEnded("noopFail2", "codex", failed("network hiccup")), api2), "noopFail2 ordinary failure");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "noopFail2")?.resetAt, "2026-10-06T05:00:00.000Z");

  // Case 3: canceled turn while earlier completion is reading timeline must not prevent clearing sent row.
  await store.update("noopComp", () => ({
    id: "sent-noop-comp", agentId: "noopComp", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
    attempts: 1, retries: 0, state: "sent", enabled: true,
  }));
  pauseTimeline = true;
  await withTrackedCleanup(() => tlGate.release(), async (_track, trackBg) => {
    const comp = resumer.onTurnEnded(turnEnded("noopComp", "codex", { kind: "completed" }, []), api);
    trackBg(comp, "noopComp completion");
    await withDeadline(tlGate.paused, "noopComp timeline pause");
    const canceledTurn = resumer.onTurnEnded(turnEnded("noopComp", "codex", { kind: "canceled", reason: "interrupted" }, []), api);
    trackBg(canceledTurn, "noopComp canceled turn");
    tlGate.release();
    await withDeadline(comp, "noopComp completion finishes");
    await withDeadline(canceledTurn, "noopComp canceled turn finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "noopComp"), undefined, "earlier completion must still clear sent row");
});

test("delayed pre-ack completion still resets later attempts, and failed replacement writes preserve the completion marker", async () => {
  const realStore = store;
  let failNextReplacementWrite = false;
  store = {
    list: () => realStore.list(),
    update: async (agentId, change) => {
      if (agentId === "writeFail" && failNextReplacementWrite) {
        let threw = false;
        await realStore.update(agentId, (current) => {
          const next = change(current);
          if (next && next.state === "pending") {
            failNextReplacementWrite = false;
            threw = true;
            throw new Error("simulated disk write failure");
          }
          return next;
        }).catch((error) => {
          if (threw) throw error;
          throw error;
        });
        return null;
      }
      return realStore.update(agentId, change);
    },
  };

  const sendGate = createGate();
  const tlGate = createGate();
  let pauseTimeline = false;
  let countingTurnReads = false;
  let compReleased = false;
  let timelineReads = 0;

  const { api, resumer } = await setup({
    delayComp: { provider: "codex" },
    writeFail: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId !== "delayComp" || !countingTurnReads) return;
      timelineReads += 1;
      if (pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
        compReleased = true;
      } else if (timelineReads > 1) {
        assert.equal(compReleased, true, "second turn must not read timeline before first completion settles Phase 1");
      }
    },
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
  });

  // Case 1: completion paused in timeline read must serialize ahead of a later limit (even with 23 prior attempts and no inspect delay).
  await realStore.update("delayComp", () => ({
    id: "delay-comp-23", agentId: "delayComp", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
    attempts: 23, retries: 0, state: "pending", enabled: true, identity: "codex-acct",
  }));
  overrideSend(api, async (text, original) => {
    await sendGate.park();
    return original(text);
  });
  const pin = await pinOf(realStore, "delayComp");
  await withTrackedCleanup(() => { tlGate.release(); sendGate.release(); }, async (_track, trackBg) => {
    const delivery = resumer.resumeNow(api, "delayComp", pin);
    trackBg(delivery, "delayComp delivery");
    await withDeadline(sendGate.paused, "delayComp send pause");
    countingTurnReads = true;
    pauseTimeline = true;
    const comp = resumer.onTurnEnded(turnEnded("delayComp", "codex", { kind: "completed" }, []), api);
    trackBg(comp, "delayComp completion");
    await withDeadline(tlGate.paused, "delayComp timeline pause");
    // Fire the later limit with zero inspect pause while completion is still awaiting readTimeline.
    const laterLimit = resumer.onTurnEnded(turnEnded("delayComp", "codex", failed(CODEX_LIMIT)), api);
    trackBg(laterLimit, "delayComp later limit");
    // Confirm the active sending claim is still untouched on disk (observable store I/O, no timer sleep).
    assert.equal((await realStore.list()).find((j) => j.agentId === "delayComp")?.state, "sending");
    assert.equal(timelineReads, 1, "queued limit must wait behind completion's timeline read");
    tlGate.release();
    await withDeadline(comp, "delayComp completion settles");
    await withDeadline(laterLimit, "delayComp later limit settles");
    sendGate.release();
    assert.deepEqual(await withDeadline(delivery, "delayComp delivery result"), { result: "sent" });
  });
  const afterDelayComp = (await realStore.list()).find((j) => j.agentId === "delayComp");
  assert.equal(afterDelayComp?.attempts, 0, "delayed completion must prevent inheriting 23 prior attempts and giving up early");

  // Case 2: a failed replacement write must not consume the completion marker before persistence.
  const sendGate2 = createGate();
  await resumer.onTurnEnded(turnEnded("writeFail", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(api, async (text, original) => {
    await sendGate2.park();
    return original(text);
  });
  const pin2 = await pinOf(realStore, "writeFail");
  await withTrackedCleanup(() => sendGate2.release(), async (track, trackBg) => {
    const delivery2 = resumer.resumeNow(api, "writeFail", pin2);
    trackBg(delivery2, "writeFail delivery");
    await withDeadline(sendGate2.paused, "writeFail send pause");
    await track(resumer.onTurnEnded(turnEnded("writeFail", "codex", { kind: "completed" }, []), api), "writeFail completion");
    failNextReplacementWrite = true;
    await assert.rejects(
      withDeadline(resumer.onTurnEnded(turnEnded("writeFail", "codex", failed(CODEX_LIMIT)), api), "writeFail failing replacement"),
      /simulated disk write failure/,
    );
    sendGate2.release();
    assert.deepEqual(await withDeadline(delivery2, "writeFail delivery result"), { result: "sent" });
  });
  assert.equal((await realStore.list()).find((j) => j.agentId === "writeFail"), undefined, "completion marker must survive a failed replacement write");
});

test("a limit stop on another provider never replaces an active sending claim before send acknowledges", async () => {
  const sendGate = createGate();
  const { api, agents, resumer } = await setup({
    crossSend: { provider: "codex" },
  }, {
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "acct" }),
  });

  await resumer.onTurnEnded(turnEnded("crossSend", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(api, async (text, original) => {
    await sendGate.park();
    return original(text);
  });
  const pin = await pinOf(store, "crossSend");
  await withTrackedCleanup(() => sendGate.release(), async (track, trackBg) => {
    const delivery = resumer.resumeNow(api, "crossSend", pin);
    trackBg(delivery, "crossSend delivery");
    await withDeadline(sendGate.paused, "crossSend send pause");
    agents.set("crossSend", { provider: "claude" });
    await track(
      resumer.onTurnEnded(turnEnded("crossSend", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)), api),
      "crossSend claude limit during codex send",
    );
    const duringSend = (await store.list()).find((j) => j.agentId === "crossSend");
    assert.equal(duringSend?.state, "sending", "active codex sending claim must stay on disk until send finishes");
    assert.equal(duringSend?.provider, "codex");
    sendGate.release();
    assert.deepEqual(await withDeadline(delivery, "crossSend delivery result"), { result: "sent" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "crossSend"), undefined, "obsolete codex claim drops once send finishes");
});

test("older limit stops never recreate a reservation while completion or API retirement is writing history", async () => {
  const realHistory = history;
  let historyGate = createGate();
  let pauseHistoryFor: string | null = null;
  history = {
    list: () => realHistory.list(),
    append: async (entry) => {
      if (entry.agentId === pauseHistoryFor) {
        pauseHistoryFor = null;
        await historyGate.park();
      }
      return realHistory.append(entry);
    },
  };

  let inspectGate = createGate();
  let pauseInspect = false;
  let nextAuth: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "codex-acct" };

  const { api, resumer } = await setup({
    histComp: { provider: "codex" },
    histApi: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return nextAuth;
    },
  });

  // Case 1: completion deletes pending row, pauses in history.append; older limit must not recreate it.
  await resumer.onTurnEnded(turnEnded("histComp", "codex", failed(CODEX_LIMIT)), api);
  assert.ok((await store.list()).find((j) => j.agentId === "histComp"));
  pauseInspect = true;
  pauseHistoryFor = "histComp";
  await withTrackedCleanup(() => { inspectGate.release(); historyGate.release(); }, async (_track, trackBg) => {
    const olderLimit = resumer.onTurnEnded(turnEnded("histComp", "codex", failed(CODEX_LIMIT)), api);
    trackBg(olderLimit, "histComp older limit");
    await withDeadline(inspectGate.paused, "histComp inspect pause");
    const comp = resumer.onTurnEnded(turnEnded("histComp", "codex", { kind: "completed" }, []), api);
    trackBg(comp, "histComp completion");
    await withDeadline(historyGate.paused, "histComp history pause");
    inspectGate.release();
    await withDeadline(olderLimit, "histComp older limit finishes during history write");
    historyGate.release();
    await withDeadline(comp, "histComp completion finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "histComp"), undefined, "older limit must not recreate row canceled during history write");

  // Case 2: API-billing retirement deletes pending row, pauses in history.append; older subscription stop must not recreate it.
  nextAuth = { auth: "subscription", status: "ready", identity: "codex-acct" };
  await resumer.onTurnEnded(turnEnded("histApi", "codex", failed(CODEX_LIMIT)), api);
  assert.ok((await store.list()).find((j) => j.agentId === "histApi"));
  inspectGate = createGate();
  historyGate = createGate();
  pauseInspect = true;
  pauseHistoryFor = "histApi";
  await withTrackedCleanup(() => { inspectGate.release(); historyGate.release(); }, async (_track, trackBg) => {
    const olderSub = resumer.onTurnEnded(turnEnded("histApi", "codex", failed(CODEX_LIMIT)), api);
    trackBg(olderSub, "histApi older sub stop");
    await withDeadline(inspectGate.paused, "histApi inspect pause");
    nextAuth = { auth: "api", status: "unknown" };
    const apiStop = resumer.onTurnEnded(turnEnded("histApi", "codex", failed(CODEX_LIMIT)), api);
    trackBg(apiStop, "histApi newer api stop");
    await withDeadline(historyGate.paused, "histApi history pause");
    nextAuth = { auth: "subscription", status: "ready", identity: "codex-acct" };
    inspectGate.release();
    await withDeadline(olderSub, "histApi older sub stop finishes during history write");
    historyGate.release();
    await withDeadline(apiStop, "histApi newer api stop finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "histApi"), undefined, "older subscription stop must not recreate row retired during history write");
});

test("canceled turn new_message and other-provider turn-start retirement both block older limit stops from recreating the row", async () => {
  let inspectGate = createGate();
  let pauseInspect = false;

  const { api, agents, resumer } = await setup({
    cancelMsg: { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
    startSw: { provider: "codex" },
  }, {
    readSubscription: async () => {
      if (pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Case 1: canceled turn seeing a newer user message deletes pending row; delayed older limit must not recreate it.
  await resumer.onTurnEnded(turnEnded("cancelMsg", "codex", failed(CODEX_LIMIT)), api);
  assert.ok((await store.list()).find((j) => j.agentId === "cancelMsg"));
  pauseInspect = true;
  await withTrackedCleanup(() => inspectGate.release(), async (track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("cancelMsg", "codex", failed(CODEX_LIMIT)), api), "cancelMsg older limit");
    await withDeadline(inspectGate.paused, "cancelMsg inspect pause");
    agents.set("cancelMsg", { provider: "codex", lastUserMessageAt: "2026-10-06T03:05:00.000Z" });
    await track(resumer.onTurnEnded(turnEnded("cancelMsg", "codex", { kind: "canceled", reason: "interrupted" }, []), api), "cancelMsg canceled with newer message");
    assert.equal((await store.list()).find((j) => j.agentId === "cancelMsg"), undefined);
    assert.ok((await recorded()).includes("cancelMsg canceled/new_message"), "canceled turn must record new_message cancellation");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "cancelMsg"), undefined, "older limit must not recreate row canceled by newer message");

  // Case 2: Claude turn-start retires Codex row; switching back to Codex before delayed Codex inspect returns must not recreate it.
  await resumer.onTurnEnded(turnEnded("startSw", "codex", failed(CODEX_LIMIT)), api);
  assert.ok((await store.list()).find((j) => j.agentId === "startSw"));
  inspectGate = createGate();
  pauseInspect = true;
  await withTrackedCleanup(() => inspectGate.release(), async (track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("startSw", "codex", failed(CODEX_LIMIT)), api), "startSw older codex limit");
    await withDeadline(inspectGate.paused, "startSw inspect pause");
    agents.set("startSw", { provider: "claude" });
    await track(resumer.onTurnStarted("startSw", api, "claude"), "startSw claude turn start");
    assert.equal((await store.list()).find((j) => j.agentId === "startSw"), undefined);
    agents.set("startSw", { provider: "codex" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "startSw"), undefined, "delayed codex check must not recreate row retired by claude turn-start");
});

test("a delayed scan response carrying an obsolete error never overrides a newer completion or live limit", async () => {
  let listGate = createGate();
  let inspectGate = createGate();
  let pauseList = false;
  let pauseInspect = false;

  const { api, agents, resumer } = await setup({
    scanComp: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
    scanLive: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
  }, {
    readSubscription: async (_api, agent) => {
      if (agent.id === "scanLive" && pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  await resumer.attach(api);
  // Clear rows created by initial attach scan so we can drive the delayed scan cleanly.
  await store.update("scanComp", () => null);
  await store.update("scanLive", () => null);

  const origList = api.agents.list.bind(api.agents);
  api.agents.list = (async (query) => {
    const snapshot = await origList(query);
    if (pauseList) {
      pauseList = false;
      await listGate.park();
    }
    return snapshot;
  }) as typeof api.agents.list;

  // Case 1: scan captures obsolete error snapshot; live completion finishes before list resolves; scan must not recreate.
  pauseList = true;
  await withTrackedCleanup(() => listGate.release(), async (track, trackBg) => {
    const delayedScan = resumer.scanIfAttached();
    trackBg(delayedScan, "scanComp delayed scan");
    await withDeadline(listGate.paused, "scanComp list pause");
    agents.set("scanComp", { provider: "codex", status: "idle", lastError: undefined });
    await track(resumer.onTurnEnded(turnEnded("scanComp", "codex", { kind: "completed" }, []), api), "scanComp live completion");
    listGate.release();
    await withDeadline(delayedScan, "scanComp delayed scan finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "scanComp"), undefined, "delayed obsolete scan must not schedule after newer completion");

  // Case 2: scan captures obsolete 04:30 error; newer live 07:00 limit pauses in inspect; scan writes first, live 07:00 must still win.
  await store.update("scanLive", () => null);
  listGate = createGate();
  inspectGate = createGate();
  pauseList = true;
  pauseInspect = true;
  await withTrackedCleanup(() => { listGate.release(); inspectGate.release(); }, async (_track, trackBg) => {
    const delayedScan = resumer.scanIfAttached();
    trackBg(delayedScan, "scanLive delayed scan");
    await withDeadline(listGate.paused, "scanLive list pause");
    const liveLimit = resumer.onTurnEnded(turnEnded("scanLive", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")), api);
    trackBg(liveLimit, "scanLive live 07:00 limit");
    await withDeadline(inspectGate.paused, "scanLive inspect pause");
    listGate.release();
    await withDeadline(delayedScan, "scanLive delayed scan finishes");
    inspectGate.release();
    await withDeadline(liveLimit, "scanLive live limit finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "scanLive")?.resetAt, "2026-10-06T07:00:00.000Z", "newer live 07:00 limit must win over delayed obsolete scan");
});

test("a turn-start cancellation never suppresses the same turn's limit stop when both arrive together", async () => {
  const { api, agents, resumer } = await setup({
    startSame: { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" },
  });

  await resumer.onTurnEnded(turnEnded("startSame", "codex", failed(CODEX_LIMIT)), api);
  assert.ok((await store.list()).find((j) => j.agentId === "startSame"));

  // A new user message starts a turn and its limit hook arrives before onTurnStarted finishes settling.
  agents.set("startSame", { provider: "codex", lastUserMessageAt: "2026-10-06T03:05:00.000Z" });
  const start = resumer.onTurnStarted("startSame", api, "codex");
  const limit = resumer.onTurnEnded(turnEnded("startSame", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")), api);
  await Promise.all([
    withDeadline(start, "startSame turn start"),
    withDeadline(limit, "startSame same-turn limit"),
  ]);

  const row = (await store.list()).find((j) => j.agentId === "startSame");
  assert.equal(row?.resetAt, "2026-10-06T07:00:00.000Z", "same-turn limit must not be discarded by its own turn-start cancellation");
  assert.equal(row?.baseline, "2026-10-06T03:05:00.000Z");
});

test("a newer completion that initially saw an empty store still cancels an older limit written during its timeline read", async () => {
  const inspectGate = createGate();
  const tlGate = createGate();
  let pauseInspect = false;
  let pauseTimeline = false;

  const { api, resumer } = await setup({
    midComp: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "midComp" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async (_api, agent) => {
      if (agent.id === "midComp" && pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  pauseInspect = true;
  await withTrackedCleanup(() => { inspectGate.release(); tlGate.release(); }, async (_track, trackBg) => {
    const olderLimit = resumer.onTurnEnded(turnEnded("midComp", "codex", failed(CODEX_LIMIT)), api);
    trackBg(olderLimit, "midComp older limit");
    await withDeadline(inspectGate.paused, "midComp inspect pause");
    pauseTimeline = true;
    const newerComp = resumer.onTurnEnded(turnEnded("midComp", "codex", { kind: "completed" }, []), api);
    trackBg(newerComp, "midComp newer completion");
    await withDeadline(tlGate.paused, "midComp timeline pause");
    // Older limit writes while newer completion is still awaiting readTimeline.
    inspectGate.release();
    await withDeadline(olderLimit, "midComp older limit writes");
    assert.ok((await store.list()).find((j) => j.agentId === "midComp"), "older limit wrote while completion waited");
    tlGate.release();
    await withDeadline(newerComp, "midComp newer completion settles");
  });

  assert.equal((await store.list()).find((j) => j.agentId === "midComp"), undefined, "newer completion must cancel older limit written during timeline read");
  assert.deepEqual(await recorded(), ["midComp canceled/turn_finished"]);
});

test("empty-store or queued other-provider turn-starts block old stops after switch-back, and queued pre-switch completions spare scan replacements", async () => {
  const inspectGate = createGate();
  const tlGate = createGate();
  let pauseInspect = false;
  let pauseTimeline = false;

  const { api, agents, resumer } = await setup({
    emptyStart: { provider: "codex" },
    queuedComp: { provider: "codex", status: "idle" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "queuedComp" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async (_api, agent) => {
      if (agent.id === "emptyStart" && pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Case 1: empty store -> delayed Codex limit -> Claude turn-start -> switch back to Codex -> delayed Codex limit must not write.
  pauseInspect = true;
  await withTrackedCleanup(() => inspectGate.release(), async (track, trackBg) => {
    trackBg(resumer.onTurnEnded(turnEnded("emptyStart", "codex", failed(CODEX_LIMIT)), api), "emptyStart delayed codex limit");
    await withDeadline(inspectGate.paused, "emptyStart inspect pause");
    agents.set("emptyStart", { provider: "claude" });
    await track(resumer.onTurnStarted("emptyStart", api, "claude"), "emptyStart claude turn start");
    agents.set("emptyStart", { provider: "codex" });
  });
  assert.equal((await store.list()).find((j) => j.agentId === "emptyStart"), undefined, "claude turn-start on empty store must block delayed codex stop after switch-back");

  // Case 2: queued pre-switch Codex completion must not cancel a fresh scan-created Codex replacement after Codex -> Claude -> Codex.
  await resumer.attach(api);
  pauseTimeline = true;
  let replacement: Awaited<ReturnType<typeof store.list>>[number] | undefined;
  await withTrackedCleanup(() => tlGate.release(), async (track, trackBg) => {
    // First Codex turn holds the Phase-1 queue while a second pre-switch Codex completion queues behind it.
    const holder = resumer.onTurnEnded(turnEnded("queuedComp", "codex", failed("ordinary error")), api);
    trackBg(holder, "queuedComp queue holder");
    await withDeadline(tlGate.paused, "queuedComp holder timeline pause");
    const preSwitchComp = resumer.onTurnEnded(turnEnded("queuedComp", "codex", { kind: "completed" }, []), api);
    trackBg(preSwitchComp, "queuedComp pre-switch completion");
    // Agent switches Codex -> Claude -> Codex and scan creates a fresh Codex replacement.
    agents.set("queuedComp", { provider: "claude", status: "idle" });
    agents.set("queuedComp", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
    const scanRun = resumer.scanIfAttached();
    trackBg(scanRun, "queuedComp scan replacement");
    tlGate.release();
    await withDeadline(holder, "queuedComp holder finishes");
    await withDeadline(preSwitchComp, "queuedComp pre-switch completion finishes");
    await withDeadline(scanRun, "queuedComp scan replacement finishes");
    replacement = (await store.list()).find((j) => j.agentId === "queuedComp");
  });
  assert.equal(replacement?.resetAt, "2026-10-06T04:30:00.000Z", "fresh scan replacement must survive queued pre-switch completion");
});

test("a newer overload no-op on a pending reservation never suppresses an intervening limit updating its reset", async () => {
  const firstGate = createGate();
  const secondGate = createGate();
  const overloadGate = createGate();
  let inspectCall = 0;

  const { api, resumer } = await setup({
    ovNoop: { provider: "codex" },
  }, {
    readResumeSettings: async () => labs,
    readSubscription: async (_api, agent) => {
      if (agent.id === "ovNoop") {
        inspectCall += 1;
        if (inspectCall === 1) await firstGate.park();
        else if (inspectCall === 2) await secondGate.park();
        else if (inspectCall === 3) await overloadGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // All three stops enter Phase 2 from an empty store: 05:00 limit -> 07:00 limit -> newer overload.
  await withTrackedCleanup(() => { firstGate.release(); secondGate.release(); overloadGate.release(); }, async (_track, trackBg) => {
    const lim05 = resumer.onTurnEnded(turnEnded("ovNoop", "codex", failed(CODEX_LIMIT)), api);
    trackBg(lim05, "ovNoop 05:00 limit");
    await withDeadline(firstGate.paused, "ovNoop 05:00 inspect pause");
    const lim07 = resumer.onTurnEnded(
      turnEnded("ovNoop", "codex", failed("You've hit your usage limit. Upgrade to Pro or try again in 4 hours.")),
      api,
    );
    trackBg(lim07, "ovNoop 07:00 limit");
    await withDeadline(secondGate.paused, "ovNoop 07:00 inspect pause");
    const ov = resumer.onTurnEnded(turnEnded("ovNoop", "codex", failed(CAPACITY)), api);
    trackBg(ov, "ovNoop newer overload");
    await withDeadline(overloadGate.paused, "ovNoop overload inspect pause");
    // 05:00 writes first, then newer overload sees 05:00 pending and returns no-op, then 07:00 finishes.
    firstGate.release();
    await withDeadline(lim05, "ovNoop 05:00 finishes");
    overloadGate.release();
    await withDeadline(ov, "ovNoop overload finishes");
    secondGate.release();
    await withDeadline(lim07, "ovNoop 07:00 finishes");
  });

  assert.equal((await store.list()).find((j) => j.agentId === "ovNoop")?.resetAt, "2026-10-06T07:00:00.000Z", "overload no-op must not suppress intervening 07:00 limit");
});

test("a scan waits for an in-flight completion to clear a sent row before planning so attempts start at zero", async () => {
  const tlGate = createGate();
  let pauseTimeline = false;
  let compSettled = false;
  let scanInspectedEarly = false;

  const { api, agents, resumer } = await setup({
    scanSent: { provider: "codex", status: "idle" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "scanSent" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async (_api, agent) => {
      if (agent.id === "scanSent" && !compSettled) {
        scanInspectedEarly = true;
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  await resumer.attach(api);
  await store.update("scanSent", () => ({
    id: "sent-before-scan", agentId: "scanSent", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
    attempts: 2, retries: 0, state: "sent", enabled: true, identity: "codex-acct",
  }));

  pauseTimeline = true;
  await withTrackedCleanup(() => tlGate.release(), async (_track, trackBg) => {
    const comp = resumer.onTurnEnded(turnEnded("scanSent", "codex", { kind: "completed" }, []), api).then(() => {
      compSettled = true;
    });
    trackBg(comp, "scanSent completion");
    await withDeadline(tlGate.paused, "scanSent timeline pause");
    agents.set("scanSent", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
    const scanRun = resumer.scanIfAttached();
    trackBg(scanRun, "scanSent scan");
    assert.equal((await store.list()).find((j) => j.agentId === "scanSent")?.state, "sent");
    tlGate.release();
    await withDeadline(comp, "scanSent completion finishes");
    await withDeadline(scanRun, "scanSent scan finishes");
  });

  assert.equal(scanInspectedEarly, false, "scan must wait for in-flight completion Phase 1 before inspecting");
  const job = (await store.list()).find((j) => j.agentId === "scanSent");
  assert.equal(job?.attempts, 0, "scan after in-flight completion must start fresh at zero attempts");
});

test("queued other-provider turn-start confirms switch immediately without reusing a stale snapshot to cancel a fresh replacement", async () => {
  const tlGate = createGate();
  const inspectGate = createGate();
  let pauseTimeline = false;
  let pauseInspect = false;

  const { api, agents, resumer } = await setup({
    qStartCancel: { provider: "codex", status: "idle" },
    qStartConfirm: { provider: "codex", status: "idle" },
  }, {
    duringTimelineRead: async (agentId) => {
      if ((agentId === "qStartCancel" || agentId === "qStartConfirm") && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async (_api, agent) => {
      if (agent.id === "qStartConfirm" && pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Case 1 (STANDARDS-37/SPEC-29): Claude turn-start captures Claude snapshot while queue is held;
  // agent switches back to Codex and scan creates a fresh Codex row; queued Claude start must not cancel it.
  await resumer.attach(api);
  pauseTimeline = true;
  await withTrackedCleanup(() => tlGate.release(), async (_track, trackBg) => {
    const holder = resumer.onTurnEnded(turnEnded("qStartCancel", "codex", failed("ordinary error")), api);
    trackBg(holder, "qStartCancel holder");
    await withDeadline(tlGate.paused, "qStartCancel holder pause");
    agents.set("qStartCancel", { provider: "claude", status: "idle" });
    const claudeStart = resumer.onTurnStarted("qStartCancel", api, "claude");
    trackBg(claudeStart, "qStartCancel queued claude start");
    // Wait for entry refresh to capture the Claude snapshot before switching back to Codex.
    await withDeadline(api.agents.ref("qStartCancel").refresh(), "qStartCancel entry refresh");
    agents.set("qStartCancel", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
    // Pre-write a fresh Codex row (as an in-flight scan completing before claudeStart runs would).
    const scanBefore = resumer.scan(api);
    trackBg(scanBefore, "qStartCancel scan");
    tlGate.release();
    await withDeadline(holder, "qStartCancel holder finishes");
    await withDeadline(claudeStart, "qStartCancel claude start finishes");
    await withDeadline(scanBefore, "qStartCancel scan finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "qStartCancel")?.resetAt, "2026-10-06T04:30:00.000Z", "scan-created Codex row must survive queued claude turn-start");
  // Also test the direct order where a fresh Codex row already exists when queued claudeStart runs.
  const tlGate2 = createGate();
  let pauseTimeline2 = false;
  const { api: api2, agents: agents2, resumer: resumer2 } = await setup({
    qStartCancel2: { provider: "codex", status: "idle" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "qStartCancel2" && pauseTimeline2) {
        pauseTimeline2 = false;
        await tlGate2.park();
      }
    },
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
  });
  pauseTimeline2 = true;
  await withTrackedCleanup(() => tlGate2.release(), async (_track, trackBg) => {
    const holder2 = resumer2.onTurnEnded(turnEnded("qStartCancel2", "codex", failed("ordinary error")), api2);
    trackBg(holder2, "qStartCancel2 holder");
    await withDeadline(tlGate2.paused, "qStartCancel2 holder pause");
    agents2.set("qStartCancel2", { provider: "claude", status: "idle" });
    const claudeStart2 = resumer2.onTurnStarted("qStartCancel2", api2, "claude");
    trackBg(claudeStart2, "qStartCancel2 queued claude start");
    await withDeadline(api2.agents.ref("qStartCancel2").refresh(), "qStartCancel2 entry refresh");
    agents2.set("qStartCancel2", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
    // Fresh Codex row written while claudeStart2 is still queued.
    await store.update("qStartCancel2", () => ({
      id: "fresh-codex-row", agentId: "qStartCancel2", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
      dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0, retries: 0, state: "pending", enabled: true, identity: "codex-acct",
    }));
    tlGate2.release();
    await withDeadline(holder2, "qStartCancel2 holder finishes");
    await withDeadline(claudeStart2, "qStartCancel2 claude start finishes");
  });
  assert.equal((await store.list()).find((j) => j.agentId === "qStartCancel2")?.id, "fresh-codex-row", "queued claude turn-start must not reuse stale Claude snapshot to cancel fresh Codex row");

  // Case 2 (STANDARDS-48/SPEC-29): Claude turn-start confirms switch immediately while queued,
  // blocking an older Codex check from writing even before the queue drains.
  const tlGate3 = createGate();
  let pauseTimeline3 = false;
  let refreshCount = 0;
  let onClaudeRefreshed: (() => void) | null = null;
  const claudeRefreshed = new Promise<void>((resolve) => { onClaudeRefreshed = resolve; });
  const { api: api3, agents: agents3, resumer: resumer3 } = await setup({
    qStartConfirm3: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "qStartConfirm3" && pauseTimeline3) {
        pauseTimeline3 = false;
        await tlGate3.park();
      }
    },
    readSubscription: async () => {
      if (pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });
  const origRef = api3.agents.ref.bind(api3.agents);
  api3.agents.ref = (id) => {
    const handle = origRef(id);
    const origRefresh = handle.refresh.bind(handle);
    handle.refresh = async () => {
      const res = await origRefresh();
      if (id === "qStartConfirm3" && res?.agent?.provider === "claude") {
        refreshCount += 1;
        onClaudeRefreshed?.();
      }
      return res;
    };
    return handle;
  };
  pauseInspect = true;
  await withTrackedCleanup(() => { inspectGate.release(); tlGate3.release(); }, async (_track, trackBg) => {
    const oldCodex = resumer3.onTurnEnded(turnEnded("qStartConfirm3", "codex", failed(CODEX_LIMIT)), api3);
    trackBg(oldCodex, "qStartConfirm3 old codex limit");
    await withDeadline(inspectGate.paused, "qStartConfirm3 inspect pause");
    // Hold the Phase-1 queue with an ordinary turn while Claude turn-start arrives.
    pauseTimeline3 = true;
    const holder3 = resumer3.onTurnEnded(turnEnded("qStartConfirm3", "codex", failed("ordinary error")), api3);
    trackBg(holder3, "qStartConfirm3 queue holder");
    await withDeadline(tlGate3.paused, "qStartConfirm3 holder pause");
    agents3.set("qStartConfirm3", { provider: "claude" });
    const claudeStart3 = resumer3.onTurnStarted("qStartConfirm3", api3, "claude");
    trackBg(claudeStart3, "qStartConfirm3 queued claude start");
    await withDeadline(claudeRefreshed, "qStartConfirm3 claude entry refresh");
    assert.ok(refreshCount >= 1);
    // Switch back to Codex and release oldCodex BEFORE tlGate3 drains.
    agents3.set("qStartConfirm3", { provider: "codex" });
    inspectGate.release();
    await withDeadline(oldCodex, "qStartConfirm3 old codex finishes while queue still held");
    assert.equal((await store.list()).find((j) => j.agentId === "qStartConfirm3"), undefined, "queued claude turn-start must confirm switch immediately before queue drains");
    tlGate3.release();
    await withDeadline(holder3, "qStartConfirm3 holder finishes");
    await withDeadline(claudeStart3, "qStartConfirm3 claude start finishes");
  });
});

test("a scan paused before listing agents still schedules a fresh missed limit observed after an intervening completion", async () => {
  const settingsGate = createGate();
  let pauseSettings = false;

  const { api, agents, resumer } = await setup({
    scanFresh: { provider: "codex", status: "idle" },
  }, {
    readSettings: async () => {
      if (pauseSettings) {
        pauseSettings = false;
        await settingsGate.park();
      }
      return DEFAULT_PROVIDER_SETTINGS;
    },
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
  });

  await resumer.attach(api);
  pauseSettings = true;
  await withTrackedCleanup(() => settingsGate.release(), async (track, trackBg) => {
    const scanRun = resumer.scanIfAttached();
    trackBg(scanRun, "scanFresh scan paused before agents.list");
    await withDeadline(settingsGate.paused, "scanFresh settings pause");
    // An intervening turn completes, then a fresh missed limit occurs BEFORE agents.list runs.
    await track(resumer.onTurnEnded(turnEnded("scanFresh", "codex", { kind: "completed" }, []), api), "scanFresh intervening completion");
    agents.set("scanFresh", { provider: "codex", status: "error", lastError: CODEX_LIMIT });
    settingsGate.release();
    await withDeadline(scanRun, "scanFresh scan finishes");
  });

  const job = (await store.list()).find((j) => j.agentId === "scanFresh");
  assert.equal(job?.resetAt, "2026-10-06T04:30:00.000Z", "fresh missed limit observed after intervening completion must be scheduled");
});

test("a finished turn that saw a reservation never cancels a different replacement reservation ID", async () => {
  const tlGate = createGate();
  const inspectGate = createGate();
  let pauseTimeline = false;
  let pauseInspect = false;

  const { api, resumer } = await setup({
    repId: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "repId" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async (_api, agent) => {
      if (agent.id === "repId" && pauseInspect) {
        pauseInspect = false;
        await inspectGate.park();
      }
      return { auth: "subscription", status: "ready", identity: "codex-acct" };
    },
  });

  // Older limit starts from empty store (seq = 1) and pauses in inspect; another row (R0) is written,
  // then completion (seq = 2) reads seenRow = R0 and pauses in readTimeline.
  // While completion waits, R0 is cleared and the older limit (seq = 1) writes a different ID (R1).
  pauseInspect = true;
  await withTrackedCleanup(() => { inspectGate.release(); tlGate.release(); }, async (_track, trackBg) => {
    const olderLimit = resumer.onTurnEnded(turnEnded("repId", "codex", failed(CODEX_LIMIT)), api);
    trackBg(olderLimit, "repId older limit");
    await withDeadline(inspectGate.paused, "repId inspect pause");
    await store.update("repId", () => ({
      id: "seen-row-r0", agentId: "repId", provider: "codex", resetAt: "2026-10-06T05:00:00.000Z",
      dueAt: "2026-10-06T05:02:00.000Z", baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0, retries: 0, state: "pending", enabled: true, identity: "codex-acct",
    }));
    pauseTimeline = true;
    const comp = resumer.onTurnEnded(turnEnded("repId", "codex", { kind: "completed" }, []), api);
    trackBg(comp, "repId completion seeing R0");
    await withDeadline(tlGate.paused, "repId timeline pause");
    // R0 is removed and replaced by a different ID written by olderLimit.
    await store.update("repId", () => null);
    inspectGate.release();
    await withDeadline(olderLimit, "repId older limit writes R1");
    const replacement = (await store.list()).find((j) => j.agentId === "repId");
    assert.ok(replacement && replacement.id !== "seen-row-r0");
    tlGate.release();
    await withDeadline(comp, "repId completion finishes");
    assert.equal((await store.list()).find((j) => j.agentId === "repId")?.id, replacement.id, "completion that saw R0 must never cancel a different replacement ID");
  });
});

test("a queued other-provider turn-start still retires the pre-switch reservation even if the agent switches back before settlement", async () => {
  const tlGate = createGate();
  let pauseTimeline = false;

  const { api, agents, resumer, sent } = await setup({
    swRetire: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "swRetire" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
  });

  await resumer.onTurnEnded(turnEnded("swRetire", "codex", failed(CODEX_LIMIT)), api);
  const oldPin = await pinOf(store, "swRetire");

  pauseTimeline = true;
  await withTrackedCleanup(() => tlGate.release(), async (_track, trackBg) => {
    const holder = resumer.onTurnEnded(turnEnded("swRetire", "codex", failed("ordinary error")), api);
    trackBg(holder, "swRetire queue holder");
    await withDeadline(tlGate.paused, "swRetire holder pause");
    agents.set("swRetire", { provider: "claude" });
    const claudeStart = resumer.onTurnStarted("swRetire", api, "claude");
    trackBg(claudeStart, "swRetire queued claude start");
    await withDeadline(api.agents.ref("swRetire").refresh(), "swRetire claude entry refresh");
    // Agent switches back to Codex BEFORE the queue drains.
    agents.set("swRetire", { provider: "codex" });
    tlGate.release();
    await withDeadline(holder, "swRetire holder finishes");
    await withDeadline(claudeStart, "swRetire claude start finishes");
  });

  assert.equal((await store.list()).find((j) => j.agentId === "swRetire"), undefined, "pre-switch Codex reservation must be retired as provider_changed");
  assert.ok((await recorded()).includes("swRetire canceled/provider_changed"));
  assert.deepEqual(await resumer.resumeNow(api, "swRetire", oldPin), { result: "changed" });
  assert.deepEqual(sent, []);
});

test("a write failure during eager turn-start retirement never emits an unhandledRejection while the turn queue is held", async () => {
  const realStore = store;
  let failNextUpdate = false;
  store = {
    list: () => realStore.list(),
    update: async (agentId, change) => {
      if (agentId === "unhRej" && failNextUpdate) {
        failNextUpdate = false;
        throw new Error("simulated retirement write error");
      }
      return realStore.update(agentId, change);
    },
  };

  const tlGate = createGate();
  let pauseTimeline = false;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);

  try {
    const { api, agents, resumer } = await setup({
      unhRej: { provider: "codex" },
    }, {
      duringTimelineRead: async (agentId) => {
        if (agentId === "unhRej" && pauseTimeline) {
          pauseTimeline = false;
          await tlGate.park();
        }
      },
      readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
    });

    await resumer.onTurnEnded(turnEnded("unhRej", "codex", failed(CODEX_LIMIT)), api);
    pauseTimeline = true;
    await withTrackedCleanup(() => tlGate.release(), async (_track, trackBg) => {
      const holder = resumer.onTurnEnded(turnEnded("unhRej", "codex", failed("ordinary error")), api);
      trackBg(holder, "unhRej holder");
      await withDeadline(tlGate.paused, "unhRej holder pause");
      agents.set("unhRej", { provider: "claude" });
      failNextUpdate = true;
      const claudeStart = resumer.onTurnStarted("unhRej", api, "claude");
      // Attach a catch handler to the returned hook promise (as callers do).
      const caught = claudeStart.then(() => null, (err: unknown) => err);
      // Let the eager retirement fail while the queue is still held.
      await withDeadline(realStore.list(), "unhRej flush store turn");
      await new Promise((r) => setImmediate(r));
      tlGate.release();
      await withDeadline(holder, "unhRej holder finishes");
      const err = await withDeadline(caught, "unhRej claudeStart rejects cleanly");
      assert.match(String(err), /simulated retirement write error/);
    });
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.deepEqual(unhandled, [], "failed eager retirement must not emit unhandledRejection");
});

test("a confirmed other-provider turn-start marks an in-flight sending claim so switch-back acknowledgment drops it", async () => {
  const sendGate = createGate();
  const tlGate = createGate();
  let pauseTimeline = false;

  const { api, agents, resumer } = await setup({
    swSend: { provider: "codex" },
  }, {
    duringTimelineRead: async (agentId) => {
      if (agentId === "swSend" && pauseTimeline) {
        pauseTimeline = false;
        await tlGate.park();
      }
    },
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
  });

  await resumer.onTurnEnded(turnEnded("swSend", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(api, async (text, original) => {
    await sendGate.park();
    return original(text);
  });
  const pin = await pinOf(store, "swSend");

  await withTrackedCleanup(() => { sendGate.release(); tlGate.release(); }, async (_track, trackBg) => {
    const delivery = resumer.resumeNow(api, "swSend", pin);
    trackBg(delivery, "swSend delivery");
    await withDeadline(sendGate.paused, "swSend send pause");
    // Hold the turn queue while Claude turn-start confirms the switch, then switch back before queue drains.
    pauseTimeline = true;
    const holder = resumer.onTurnEnded(turnEnded("swSend", "codex", failed("ordinary error")), api);
    trackBg(holder, "swSend holder");
    await withDeadline(tlGate.paused, "swSend holder pause");
    agents.set("swSend", { provider: "claude" });
    const claudeStart = resumer.onTurnStarted("swSend", api, "claude");
    trackBg(claudeStart, "swSend claude start");
    await withDeadline(api.agents.ref("swSend").refresh(), "swSend entry refresh");
    agents.set("swSend", { provider: "codex" });
    // Flush the store queue so eager switch handling finishes before ack.
    await withDeadline(store.list(), "swSend flush store");
    sendGate.release();
    assert.deepEqual(await withDeadline(delivery, "swSend delivery finishes"), { result: "sent" });
    tlGate.release();
    await withDeadline(holder, "swSend holder finishes");
    await withDeadline(claudeStart, "swSend claude start finishes");
  });

  assert.equal((await store.list()).find((j) => j.agentId === "swSend"), undefined, "obsolete sending claim must drop on ack instead of persisting sent");
  await resumer.onTurnEnded(turnEnded("swSend", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list()).find((j) => j.agentId === "swSend")?.attempts, 0, "fresh post-switch limit must start at zero attempts");
});

test("Resume now cannot claim and send a pre-switch reservation once another provider's turn-start confirms the switch", async () => {
  const realStore = store;
  const retireGate = createGate();
  let pauseNextUpdate = false;
  store = {
    list: () => realStore.list(),
    update: async (agentId, change) => {
      if (agentId === "swClaim" && pauseNextUpdate) {
        pauseNextUpdate = false;
        await retireGate.park();
      }
      return realStore.update(agentId, change);
    },
  };

  const { api, agents, resumer, sent } = await setup({
    swClaim: { provider: "codex" },
  }, {
    readSubscription: async () => ({ auth: "subscription", status: "ready", identity: "codex-acct" }),
  });

  await resumer.onTurnEnded(turnEnded("swClaim", "codex", failed(CODEX_LIMIT)), api);
  const oldPin = await pinOf(realStore, "swClaim");

  await withTrackedCleanup(() => retireGate.release(), async (_track, trackBg) => {
    agents.set("swClaim", { provider: "claude" });
    pauseNextUpdate = true;
    const claudeStart = resumer.onTurnStarted("swClaim", api, "claude");
    trackBg(claudeStart, "swClaim claude start");
    // Wait until claudeStart confirmed Claude and reached its retirement store.update (still parked before writing).
    await withDeadline(retireGate.paused, "swClaim retirement update pause");
    agents.set("swClaim", { provider: "codex" });
    // Even if Resume now reaches its claim store.update ahead of retirement, it must refuse to claim or send.
    const res = await withDeadline(resumer.resumeNow(api, "swClaim", oldPin), "swClaim resumeNow");
    assert.equal(res.result, "changed", "Resume now must refuse to claim pre-switch reservation after confirmed switch");
    assert.deepEqual(sent, []);
    retireGate.release();
    await withDeadline(claudeStart, "swClaim claude start finishes");
  });
  assert.equal((await realStore.list()).find((j) => j.agentId === "swClaim"), undefined);
});
