import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import disk, { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { PaseoAgent } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookEvents, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { Paseo } from "./paseo/paseo";
import { createPaseoBinder, type RawPaseo } from "./paseo/paseo-adapter";
import { createResumer } from "./resumer";
import { createJobStore, type JobStore } from "./reservations/store";
import { edited, pinOf } from "./reservations/test-pins";
import { createHistoryStore, type HistoryStore } from "./reservations/history";
import {
  DEFAULT_PROVIDER_SETTINGS,
  DEFAULT_RESUME_SETTINGS,
  type ProviderSettings,
  type ResumeSettings,
} from "../shared/settings";
import { DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { continuePrompt } from "./reservations/continue-prompt";
import { discoverProviders } from "./accounts/providers";
import type { SubscriptionReader } from "./accounts/account-request";
import { createSubscriptionReader } from "./accounts/subscription";
import { unknownCheck, type SubscriptionCheck } from "./accounts/quota";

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
const turnTimelines = new Map<string, AgentTimelineItem[]>();
const rowTimes = new WeakMap<AgentTimelineItem, string>();
const rowTurns = new WeakMap<AgentTimelineItem, string>();
const EARLY_ROW = "2026-10-06T00:00:00.000Z";
/** A prompt Paseo recorded as it was submitted, so it carries the client's message ID. */
const recordedPrompt = (timestamp: string, text = "Keep going"): AgentTimelineItem => {
  const item: AgentTimelineItem = {
    type: "user_message",
    text,
    clientMessageId: `client-${timestamp}`,
  };
  rowTimes.set(item, timestamp);
  return item;
};
/** A prompt Paseo rebuilt from the provider's history: no client message ID, and the rebuild's time. */
const replayedPrompt = (timestamp: string, text = "Implement the feature"): AgentTimelineItem => {
  const item: AgentTimelineItem = { type: "user_message", text };
  rowTimes.set(item, timestamp);
  return item;
};
const savedCodexHome = process.env.CODEX_HOME;

const jwt = (claims: Record<string, unknown>) =>
  ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");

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
  await signIn(join(dir, "claude-sub"), ".claude.json", {
    oauthAccount: { emailAddress: SUB_EMAIL },
  });
  await signIn(join(dir, "codex"), "auth.json", {
    tokens: { id_token: jwt({ email: CODEX_EMAIL }), access_token: "opaque" },
  });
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

async function recorded(): Promise<string[]> {
  return (await history.list())
    .reverse()
    .map(
      ({ agentId, outcome, reason, trigger }) =>
        `${agentId} ${outcome}${reason ? `/${reason}` : ""}${trigger ? ` (${trigger})` : ""}`,
    );
}

interface FakeOptions {
  readSubscription?: SubscriptionReader;
  readCodexConfig?: Parameters<typeof createResumer>[0]["readCodexConfig"];
  timelines?: Record<string, AgentTimelineItem[]>;
  timelineFailure?: "page" | "throw";
  backgroundAgents?: string[];
  backgroundWorkspaces?: string[];
  workspaceFailure?: boolean;
  duringWorkspaceRead?: () => Promise<void>;
  duringTimelineRead?: (agentId: string) => Promise<void>;
  duringAgentRefresh?: (agentId: string) => Promise<void>;
  listError?: Error;
  refreshError?: Error;
  sendError?: Error;
  workspaceError?: Error;
  timelineError?: Error;
  usage?: Array<{
    providerId: string;
    displayName: string;
    status?: string;
    windows: Array<Record<string, unknown>>;
  }>;
  duringListUsage?: () => Promise<void>;
  claudeConfigDir?: string;
  claudeAliasEnv?: Record<string, string>;
  readSettings?: () => Promise<ProviderSettings | null>;
  readResumeSettings?: () => Promise<ResumeSettings | null>;
  providerSnapshot?: () => Array<{ provider: string; label?: string }>;
}

async function signedInAs(raw: RawPaseo, provider: string): Promise<string | null> {
  return (
    (
      await discoverProviders({
        configuration: () => raw.config.get(),
        providers: async () => ({ entries: [{ provider }] }),
      })
    )[0]?.account ?? null
  );
}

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
  const raw = {
    agents: {
      list: async (query: { filter?: { statuses?: string[]; includeBackground?: boolean } }) => {
        listCalls.push(query);
        if (options.listError) throw options.listError;
        return {
          entries: [...agents]
            .filter(
              ([agentId]) =>
                query.filter?.includeBackground || !options.backgroundAgents?.includes(agentId),
            )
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
            if (options.timelineFailure === "page")
              return { error: "timeline unavailable", entries: [] };
            return {
              error: null,
              entries: (turnTimelines.get(agentId) ?? options.timelines?.[agentId] ?? []).map(
                (item, seqStart) => ({
                  item,
                  seqStart,
                  turnId: rowTurns.get(item),
                  timestamp: rowTimes.get(item) ?? EARLY_ROW,
                }),
              ),
            };
          },
        },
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
          return {
            id: workspaceId,
            background: options.backgroundWorkspaces?.includes(workspaceId) ?? false,
          };
        },
      }),
    },
    config: {
      get: async () => ({
        requestId: "r",
        config: {
          providers: {
            "claude-main": {
              extends: "claude",
              env: options.claudeAliasEnv ?? {
                CLAUDE_CONFIG_DIR: options.claudeConfigDir ?? join(dir, "claude"),
              },
            },
            claude: {
              env: { CLAUDE_CONFIG_DIR: options.claudeConfigDir ?? join(dir, "claude") },
            },
            "claude-sub": {
              extends: "claude",
              env: { CLAUDE_CONFIG_DIR: join(dir, "claude-sub") },
            },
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
  } as unknown as RawPaseo;
  const readSubscription: SubscriptionReader =
    options.readSubscription ??
    (async ({ agent, source, mode }) => {
      if (source === "antigravity") return { auth: "subscription", status: "ready" };
      const email = await signedInAs(raw, agent.provider);
      if (!email) return unknownCheck();
      const identity = `${source}:${email}`;
      if (mode === "identity") return { auth: "subscription", status: "unknown", identity };
      if (options.usage === undefined && !options.duringListUsage)
        return { auth: "subscription", status: "ready", identity };
      const result = await raw.providers.listUsage();
      const entry = result.providers.find(
        (e) =>
          e.providerId === source &&
          e.displayName.toLowerCase().endsWith(` (${email.toLowerCase()})`),
      );
      if (!entry || entry.status !== "available" || !entry.windows.length)
        return { auth: "subscription", status: "unknown", identity };
      const windows = entry.windows.map((w) => ({
        id: w.id,
        usedPct: w.usedPct ?? 100 - (w.remainingPct ?? 0),
        resetAt: w.resetsAt ?? null,
      }));
      return {
        auth: "subscription",
        status: windows.some((w) => w.usedPct >= 100) ? "limited" : "ready",
        identity,
        windows,
      };
    });
  return {
    raw,
    api: createPaseoBinder()(raw),
    sent,
    sendOptions,
    listCalls,
    timelineReads,
    readSubscription,
    usageReads: () => usageReads,
    workspaceReads: () => workspaceReads,
  };
}

function turnEnded(
  agentId: string,
  provider: string,
  outcome: PluginTurnOutcome,
  timeline: AgentTimelineItem[] = [{ type: "user_message", text: "Implement the feature" }],
  parentAgentId: string | null = null,
): PluginHookEvents["agent.turn.after"] {
  turnTimelines.set(agentId, timeline);
  return {
    agent: {
      id: agentId,
      workspaceId: "wks",
      parentAgentId,
      provider,
      cwd: "/repo",
      title: null,
      metadata: {},
      background: false,
    },
    turnId: "turn-1",
    outcome,
  };
}

function overrideSend(
  raw: RawPaseo,
  send: (text: string, original: (text: string) => Promise<unknown>) => Promise<unknown>,
) {
  const originalRef = raw.agents.ref;
  raw.agents.ref = (id) => {
    const handle = originalRef(id);
    const original = handle.send;
    return Object.assign(handle, { send: (text: string) => send(text, original) });
  };
}

const failed = (message: string): PluginTurnOutcome => ({ kind: "failed", error: { message } });
const claudeNotice = (text: string): AgentTimelineItem[] => [
  { type: "user_message", text: "Implement the feature" },
  {
    type: "tool_call",
    callId: "c1",
    name: "Bash",
    status: "completed",
    detail: { type: "unknown" },
  } as unknown as AgentTimelineItem,
  { type: "assistant_message", text },
];

async function setup(agents: Record<string, Partial<PaseoAgent>>, options?: FakeOptions) {
  const map = new Map(Object.entries(agents));
  const fake = fakePaseo(map, options);
  const resumer = createResumer({
    store,
    history,
    now: () => clock,
    readSettings: options?.readSettings,
    readResumeSettings: options?.readResumeSettings,
    readSubscription: fake.readSubscription,
    readCodexConfig: options?.readCodexConfig,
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
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
  assert.equal((await store.list())[0]?.state, "sent");

  await resumer.tick();
  assert.equal(sent.length, 1, "one continue per limit stop");

  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 continued"], "clearing a sent continue adds nothing");
});

test("a structured limit takes a missing reset only from unambiguous notices in the ended turn", async () => {
  const notice = (message = CLAUDE_LIMIT): AgentTimelineItem => ({
    type: "notification",
    level: "warning",
    message,
  });
  const current = (item: AgentTimelineItem) => {
    rowTurns.set(item, "turn-1");
    return item;
  };
  const old = notice(CODEX_LIMIT);
  rowTurns.set(old, "turn-0");
  const cases: [string, AgentTimelineItem[], string | null][] = [
    ["warning", [old, current(notice())], "2026-10-06T06:00:00.000Z"],
    [
      "closing",
      [current({ type: "assistant_message", text: CLAUDE_LIMIT }), pluginRow],
      "2026-10-06T06:00:00.000Z",
    ],
    ["before-prompt", [current(notice()), current(replayedPrompt(EARLY_ROW))], null],
    [
      "not-closing",
      [
        current({ type: "assistant_message", text: CLAUDE_LIMIT }),
        { type: "assistant_message", text: "Done" },
      ],
      null,
    ],
    ["unknown", [notice()], null],
    ["old", [old], null],
    ["conflict", [current(notice()), current({ type: "error", message: CODEX_LIMIT })], null],
    [
      "two-windows",
      [
        current(
          notice("5-hour limit reached. Resets in 1 hour. Weekly limit reached. Resets in 2 days."),
        ),
      ],
      null,
    ],
    [
      "same-time",
      [current(notice("Usage limit reached. Retry in 1 hour. Resets in 60 minutes."))],
      "2026-10-06T04:00:00.000Z",
    ],
    [
      "log-time",
      [current(notice("Too Many Requests. Request logged at 2026-10-06T06:00:00Z"))],
      null,
    ],
    [
      "iso-reset",
      [current(notice("Usage limit reached. Resets at 2026-10-06T07:00:00Z"))],
      "2026-10-06T07:00:00.000Z",
    ],
    ["logged-error", [current(notice())], "2026-10-06T06:00:00.000Z"],
    [
      "unrelated",
      [
        current(notice("Retry in 2 hours")),
        current({ type: "notification", level: "info", message: CLAUDE_LIMIT }),
      ],
      null,
    ],
    ["authoritative", [current(notice())], "2026-10-06T05:00:00.000Z"],
  ];
  const { api, resumer } = await setup(
    Object.fromEntries(cases.map(([id]) => [id, { provider: "claude" }])),
  );
  for (const [id, items, expected] of cases) {
    const message =
      id === "authoritative"
        ? "Retry in 2 hours"
        : id === "logged-error"
          ? "Request logged at 2026-10-06T07:00:00Z"
          : "Request rejected";
    await resumer.onTurnEnded(
      turnEnded(id, "claude", { kind: "failed", error: { code: "rate_limit", message } }, items),
      api,
    );
    assert.equal((await store.list()).find((job) => job.agentId === id)?.resetAt, expected, id);
  }
});

test("claude limit: continues after the reset in the notice", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );

  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a long answer followed by a separate Claude limit notice schedules and resumes once", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, [
      { type: "user_message", text: "Continue the research" },
      {
        type: "assistant_message",
        text: "Research is still running. ".padEnd(834, "."),
        messageId: "answer",
      },
      { type: "assistant_message", text: CLAUDE_LIMIT, messageId: "limit" },
    ]),
    api,
  );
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
  await setup(
    { m1: { provider: "claude" } },
    {
      timelines: {
        m1: [
          { type: "user_message", text: "Continue the research" },
          {
            type: "assistant_message",
            text: "Research is still running. ".padEnd(834, "."),
            messageId: "answer",
          },
          { type: "assistant_message", text: CLAUDE_LIMIT, messageId: "limit" },
        ],
      },
    },
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

const pluginRow: AgentTimelineItem = {
  type: "plugin",
  id: "r1",
  pluginId: "stats",
  kind: "turn-stats",
  version: 1,
  data: { ms: 42_000 },
};

test("a later turn end whose timeline still closes on the notice behind a plugin row keeps the reservation", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  const before = await store.list();
  assert.equal(before[0]?.dueAt, "2026-10-06T06:02:00.000Z");

  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, [...claudeNotice(CLAUDE_LIMIT), pluginRow]),
    api,
  );
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: DEFAULT_CONTINUE_PROMPT }]);
});

function taskNotification(turnId: string): AgentTimelineItem {
  const item: AgentTimelineItem = {
    type: "tool_call",
    callId: "task_notification_1",
    name: "task_notification",
    status: "completed",
    error: null,
    detail: { type: "plain_text", label: "Background command completed", icon: "wrench" },
    metadata: { synthetic: true, source: "claude_task_notification" },
  };
  rowTurns.set(item, turnId);
  return item;
}

test("a Claude background command notification alone leaves the original continue due", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  const notice = claudeNotice(CLAUDE_LIMIT);
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed(CLAUDE_LIMIT), notice), api);
  const before = await store.list();
  assert.equal(before[0]?.dueAt, "2026-10-06T06:02:00.000Z");

  const turnId = "autonomous-turn-2";
  const end = turnEnded("m1", "claude", { kind: "completed" }, [
    ...notice,
    taskNotification(turnId),
  ]);
  await resumer.onTurnEnded({ ...end, turnId }, api);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a completion with no provider row leaves the continue due when the old prompt falls out of the tail", async () => {
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } });
  const notice = claudeNotice(CLAUDE_LIMIT);
  for (const item of notice) rowTurns.set(item, "turn-1");
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed(CLAUDE_LIMIT), notice), api);
  const before = await store.list();
  assert.equal(before[0]?.state, "pending");
  assert.equal(before[0]?.dueAt, "2026-10-06T06:02:00.000Z");

  const stats = Array.from({ length: 19 }, (_, i) => {
    const item: AgentTimelineItem = {
      type: "plugin",
      id: "stats-" + i,
      pluginId: "stats",
      kind: "turn-stats",
      version: 1,
      data: {},
    };
    rowTurns.set(item, "turn-3");
    return item;
  });
  for (const [id, items] of [
    ["turn-2", notice],
    ["turn-3", [...notice, ...stats].slice(-20)],
  ] as const) {
    const end = turnEnded("m1", "claude", { kind: "completed" }, [...items]);
    await resumer.onTurnEnded({ ...end, turnId: id }, api);
    assert.deepEqual(await store.list(), before, id);
    assert.deepEqual(await recorded(), [], id);
  }

  clock = new Date("2026-10-06T06:01:59.999Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
  advance(1);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: DEFAULT_CONTINUE_PROMPT }]);
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.equal((await store.list())[0]?.state, "sent");
  assert.deepEqual(await recorded(), ["m1 continued"]);
});

for (const shape of ["synthetic", "no match", "no match with older prompt"] as const) {
  test(`${shape}: a newer message retires pending; only an ordinary finish clears sent`, async () => {
    const { api, agents, resumer } = await setup(
      { m1: { provider: "claude-sub" } },
      {
        readResumeSettings: async () => ({ ...DEFAULT_RESUME_SETTINGS, overloadRetry: true }),
      },
    );
    const earlier: AgentTimelineItem = { type: "assistant_message", text: "Earlier work" };
    rowTurns.set(earlier, "turn-0");
    const prompt: AgentTimelineItem = { type: "user_message", text: "Go" };
    rowTurns.set(prompt, "turn-1");
    const base = shape === "no match with older prompt" ? [earlier, prompt] : [earlier];
    const overload = shape === "no match";
    const error = failed(overload ? "API Error: 529 Overloaded" : CLAUDE_LIMIT);
    await resumer.onTurnEnded(turnEnded("m1", "claude-sub", error, base), api);
    const before = await store.list();
    assert.equal(before[0]?.state, "pending");
    if (overload) assert.equal(before[0]?.overloadStep, 1);
    else assert.equal(before[0]?.resetAt, "2026-10-06T06:00:00.000Z");

    const end = () => {
      const items =
        shape === "synthetic"
          ? [...base, taskNotification("turn-2"), pluginRow, taskNotification("turn-2"), pluginRow]
          : base;
      return { ...turnEnded("m1", "claude-sub", { kind: "completed" }, items), turnId: "turn-2" };
    };
    await resumer.onTurnEnded(end(), api);
    assert.deepEqual(await store.list(), before);
    assert.deepEqual(await recorded(), []);

    agents.set("m1", { provider: "claude-sub", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
    await resumer.onTurnEnded(end(), api);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await recorded(), ["m1 canceled/new_message"]);

    await store.update("m1", () => ({ ...before[0]!, state: "sent", attempts: 1 }));
    const sent = await store.list();
    assert.equal(sent[0]?.state, "sent");
    await resumer.onTurnEnded(end(), api);
    assert.deepEqual(await store.list(), sent);
    const output: AgentTimelineItem = { type: "assistant_message", text: "Done" };
    rowTurns.set(output, "turn-3");
    const finished = turnEnded("m1", "claude-sub", { kind: "completed" }, [...base, output]);
    await resumer.onTurnEnded({ ...finished, turnId: "turn-3" }, api);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await recorded(), ["m1 canceled/new_message"]);
  });
}

test("real work or uncertain notification evidence keeps normal completion handling", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude" } });
  const notice = claudeNotice(CLAUDE_LIMIT);
  const marker = taskNotification("turn-1");
  const output: AgentTimelineItem = { type: "assistant_message", text: "Done" };
  rowTurns.set(output, "turn-1");
  const lookalike = taskNotification("turn-1");
  if (lookalike.type === "tool_call") lookalike.metadata = { source: "claude_task_notification" };
  const statsOnly: AgentTimelineItem = { ...pluginRow };
  rowTurns.set(statsOnly, "turn-1");
  const unnamed: AgentTimelineItem = { type: "assistant_message", text: "Done" };
  rowTurns.set(unnamed, " ");
  const ownPrompt: AgentTimelineItem = { type: "user_message", text: "A silent command" };
  rowTurns.set(ownPrompt, "turn-1");
  const earlier: AgentTimelineItem = { type: "assistant_message", text: "Earlier work" };
  rowTurns.set(earlier, "turn-0");
  const canceled: string[] = [];
  for (const [name, timeline, turnId] of [
    ["work before", [...notice, output, marker], "turn-1"],
    ["work after", [...notice, marker, output], "turn-1"],
    ["not synthetic", [...notice, lookalike], "turn-1"],
    ["missing hook ID", [...notice, marker], null],
    ["blank hook ID", [...notice, marker], " "],
    ["no provider ID", [unnamed, statsOnly], "turn-2"],
    ["own prompt alone", [earlier, ownPrompt], "turn-1"],
    ["possibly clipped", [marker], "turn-1"],
    [
      "unattributed output",
      [...notice, marker, { type: "assistant_message", text: "Done" }],
      "turn-1",
    ],
  ] as const) {
    await resumer.onTurnEnded(turnEnded("m1", "claude", failed(CLAUDE_LIMIT), notice), api);
    assert.equal((await store.list())[0]?.state, "pending", name);
    const end = turnEnded("m1", "claude", { kind: "completed" }, [...timeline]);
    await resumer.onTurnEnded({ ...end, turnId }, api);
    assert.deepEqual(await store.list(), [], name);
    canceled.push("m1 canceled/turn_finished");
    assert.deepEqual(await recorded(), canceled, name);
  }
});

test("a turn that finishes with new output after the notice and a plugin row still cancels", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, [
      ...claudeNotice(CLAUDE_LIMIT),
      pluginRow,
      { type: "assistant_message", text: "The subagent finished; all tests pass." },
      pluginRow,
    ]),
    api,
  );
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["m1 canceled/turn_finished"]);
});

test("startup scan detects a limit notice behind a plugin row", async () => {
  await setup(
    { m1: { provider: "claude" } },
    { timelines: { m1: [...claudeNotice(CLAUDE_LIMIT), pluginRow] } },
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("a turn end reads the Claude notice from the agent's latest timeline", async () => {
  const { api, sent, timelineReads, resumer } = await setup({ m1: { provider: "claude" } });
  timelineReads.length = 0;
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );

  const tail = { agentId: "m1", query: { direction: "tail", limit: 20 } };
  assert.deepEqual(
    timelineReads,
    [tail, tail],
    "classify the stop and check for a successor before writing",
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a turn end carries no timeline, so the agent's timeline read classifies it", async () => {
  const { api, resumer, timelineReads } = await setup({ m1: { provider: "claude" } });
  timelineReads.length = 0;
  const event = turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT));
  assert.deepEqual(Object.keys(event).sort(), ["agent", "outcome", "turnId"]);
  await resumer.onTurnEnded(event, api);

  const tail = { agentId: "m1", query: { direction: "tail", limit: 20 } };
  assert.deepEqual(
    timelineReads,
    [tail, tail],
    "classify the stop and check for a successor before writing",
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("a canceled turn reads no timeline", async () => {
  const { api, timelineReads, resumer } = await setup({ m1: { provider: "claude" } });
  timelineReads.length = 0;
  await resumer.onTurnEnded(
    turnEnded(
      "m1",
      "claude",
      { kind: "canceled", reason: "interrupted" },
      claudeNotice(CLAUDE_LIMIT),
    ),
    api,
  );
  assert.deepEqual(timelineReads, []);
  assert.deepEqual(await store.list(), []);
});

test("a notice before the latest user message is not this turn's", async () => {
  const { api, resumer } = await setup({ m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, [
      ...claudeNotice(CLAUDE_LIMIT),
      { type: "user_message", text: "Continue" },
      { type: "assistant_message", text: "Done." },
    ]),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

for (const failure of ["page", "throw"] as const) {
  test(`a timeline that cannot be read (${failure}) is logged and leaves the outcome to decide`, async () => {
    const { api, resumer } = await setup(
      { a1: { provider: "codex" }, m1: { provider: "claude" } },
      { timelineFailure: failure },
    );
    const logged = mock.method(console, "error", () => {});
    try {
      await resumer.onTurnEnded(
        turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
        api,
      );
      assert.deepEqual(await store.list(), [], "no notice was read");
      assert.deepEqual(
        logged.mock.calls.map((call) => call.arguments[0]),
        ["[usage-auto-resume] could not read the timeline of m1"],
      );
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
    await setup(
      {
        m1: { provider: "claude" },
        a1: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
      },
      { timelineFailure: "throw" },
    );
    assert.deepEqual(
      (await store.list()).map((job) => job.agentId),
      ["a1"],
    );
    assert.deepEqual(
      logged.mock.calls.map((call) => call.arguments[0]),
      ["[usage-auto-resume] could not read the timeline of m1"],
    );
  } finally {
    logged.mock.restore();
  }
});

test("a structured limit code uses the existing usage-window fallback", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    {
      usage: [
        {
          providerId: "claude",
          displayName: `Claude (${MAIN_EMAIL})`,
          windows: [
            {
              id: "five_hour",
              label: "Session",
              usedPct: 100,
              resetsAt: "2026-10-06T04:00:00.000Z",
            },
          ],
        },
      ],
    },
  );
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", {
      kind: "failed",
      error: { code: "rate_limit_exceeded", message: "Request rejected" },
    }),
    api,
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T04:02:00.000Z");
});

test("every provider built on Claude, Codex, Antigravity, or OpenCode resumes by default; other CLIs never do", async () => {
  const { api, sent, resumer } = await setup({
    s1: { provider: "claude-sub" },
    m1: { provider: "claude-main" },
    r1: { provider: "codex-reserve" },
    o1: { provider: "pi" },
  });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude-main", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("s1", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("o1", "pi", failed(CODEX_LIMIT)), api);

  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["m1", "r1", "s1"]);
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["m1", "r1", "s1"]);
});

test("a provider turned off is not scheduled, even when another provider shares its account", async () => {
  const { api, sent, resumer } = await setup(
    { c1: { provider: "codex" }, r1: { provider: "codex-reserve" } },
    {
      readSettings: async () => ({
        ...DEFAULT_PROVIDER_SETTINGS,
        disabledProviders: ["codex-reserve"],
      }),
    },
  );
  await resumer.onTurnEnded(turnEnded("c1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["c1"],
  );
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["c1"],
  );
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
  agents.set("a1", {
    provider: "codex",
    status: "running",
    lastUserMessageAt: "2026-10-06T03:30:00.000Z",
  });
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
  assert.deepEqual(await store.list(), []);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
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
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
  assert.deepEqual(await store.list(), before);

  agents.set("a1", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), before, "the same reset changes nothing");

  advance(30 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  let [job] = await store.list();
  assert.equal(job?.resetAt, "2026-10-06T05:30:00.000Z");
  assert.deepEqual(
    [job?.dueAt, job?.enabled, job?.note],
    [dueAt, false, "Rerun the failing test first."],
  );

  advance(3 * 60 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  [job] = await store.list();
  assert.deepEqual(
    [job?.dueAt, job?.enabled, job?.note],
    ["2026-10-06T08:32:00.000Z", false, "Rerun the failing test first."],
  );
  assert.equal(job?.userChosenTime, undefined, "the time is the plan's again");
  assert.deepEqual(await recorded(), []);

  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 canceled/turn_finished"]);
});

test("a snapshot read before a message was recorded never cancels the reservation that message made", async () => {
  const { api, resumer, agents } = await setup({
    a1: { provider: "codex", lastUserMessageAt: "2026-10-06T02:30:00.000Z" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.baseline, "2026-10-06T02:30:00.000Z");
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T02:00:00.000Z" });
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
  assert.equal((await store.list()).length, 1);
  assert.deepEqual(await recorded(), []);
});

test("a turn the user stopped still cancels for a message recorded after it started", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }),
    api,
  );
  assert.equal((await store.list()).length, 1, "a stopped turn alone changes nothing");
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }),
    api,
  );
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

function inTurn(turnId: string, item: AgentTimelineItem): AgentTimelineItem {
  rowTurns.set(item, turnId);
  return item;
}

test("a queued prompt submitted before the failed turn's hook cancels the pending job without replacing it", async () => {
  const { agents, api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const submitted = "2026-10-06T03:00:01.000Z";
  advance(MINUTE);
  agents.set("a1", {
    provider: "codex",
    lastUserMessageAt: submitted,
    activeTurn: { turnId: "turn-2", startedAt: submitted },
  });
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [
      inTurn("turn-1", { type: "error", message: CODEX_LIMIT }),
      inTurn("turn-2", recordedPrompt(submitted)),
    ]),
    api,
  );
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a delayed failure cannot adopt a later prompt after the next turn has already ended", async () => {
  const submitted = "2026-10-06T02:59:00.000Z";
  const { api, resumer } = await setup({ a1: { provider: "codex", lastUserMessageAt: submitted } });
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [
      inTurn("turn-1", recordedPrompt(EARLY_ROW)),
      inTurn("turn-2", recordedPrompt(submitted)),
      inTurn("turn-2", { type: "assistant_message", text: "Done" }),
    ]),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

test("the next turn's provider notices cannot schedule a completed turn", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    { readResumeSettings: async () => labs },
  );
  for (const item of [
    { type: "assistant_message", text: CLAUDE_LIMIT },
    { type: "notification", level: "warning", message: CLAUDE_LIMIT },
    { type: "error", message: CLAUDE_LIMIT },
    { type: "assistant_message", text: "API Error: 529 Overloaded" },
  ] as const) {
    await resumer.onTurnEnded(
      turnEnded("m1", "claude", { kind: "completed" }, [
        inTurn("turn-1", { type: "assistant_message", text: "Done" }),
        inTurn("turn-2", item),
      ]),
      api,
    );
    assert.deepEqual(await store.list(), [], item.type);
  }
});

test("a later prompt appearing during the timeline read cannot become the failed turn's baseline", async () => {
  let armed = false;
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      duringTimelineRead: async () => {
        if (armed)
          agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T02:59:00.000Z" });
      },
    },
  );
  armed = true;
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [inTurn("turn-1", recordedPrompt(EARLY_ROW))]),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

test("a late completion leaves the next turn's reservation intact", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  const rows = [
    inTurn("turn-1", { type: "assistant_message", text: "Done" }),
    inTurn("turn-2", recordedPrompt(EARLY_ROW)),
  ];
  await resumer.onTurnEnded(
    { ...turnEnded("a1", "codex", failed(CODEX_LIMIT), rows), turnId: "turn-2" },
    api,
  );
  const before = await store.list();
  assert.equal(before.length, 1);
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }, rows), api);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
});

test("a prompt between matching rows needs its own turn ID to count as steering", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  const prompt = recordedPrompt("2026-10-06T01:59:59.999Z");
  const event = turnEnded("a1", "codex", failed(CODEX_LIMIT), [
    inTurn("turn-1", { type: "assistant_message", text: "Working" }),
    prompt,
    inTurn("turn-1", { type: "error", message: CODEX_LIMIT }),
  ]);
  await resumer.onTurnEnded(event, api);
  assert.deepEqual(await store.list(), []);
  rowTurns.set(prompt, "turn-1");
  await resumer.onTurnEnded(event, api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T05:00:00.000Z");
});

test("a live stop finding API billing cannot retire a replacement installed during the account check", async () => {
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        await store.update("a1", () => ({
          id: "replacement",
          agentId: "a1",
          provider: "codex",
          resetAt: null,
          dueAt: CODEX_DUE,
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          retries: 0,
          state: "pending",
          enabled: true,
        }));
        return { auth: "api", status: "unknown" };
      },
    },
  );
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [inTurn("turn-1", recordedPrompt(EARLY_ROW))]),
    api,
  );
  assert.equal((await store.list())[0]?.id, "replacement");
  assert.deepEqual(await recorded(), []);
});

test("a later prompt without client or turn IDs after identified output blocks a stale stop", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [
      inTurn("turn-1", { type: "error", message: CODEX_LIMIT }),
      { type: "user_message", text: "New request" },
    ]),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

test("a newer turn visible only on the last timeline read prevents a stale write", async () => {
  const rows = [inTurn("turn-1", recordedPrompt(EARLY_ROW))];
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        rows.push(inTurn("turn-2", recordedPrompt("2026-10-06T02:59:00.000Z")));
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT), rows), api);
  assert.deepEqual(await store.list(), []);
});

test("a new stop still schedules when the previous end cancels the old reservation during its read", async () => {
  let duringRead: (() => Promise<void>) | undefined;
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      duringTimelineRead: async () => {
        const run = duringRead;
        duringRead = undefined;
        await run?.();
      },
    },
  );
  const rows = [inTurn("turn-1", recordedPrompt(EARLY_ROW))];
  const previous = turnEnded("a1", "codex", failed(CODEX_LIMIT), rows);
  await resumer.onTurnEnded(previous, api);
  const [old] = await store.list();
  assert.ok(old);
  const marker = "2026-10-06T02:59:00.000Z";
  agents.set("a1", { provider: "codex", lastUserMessageAt: marker });
  rows.push(inTurn("turn-2", recordedPrompt(marker)));
  duringRead = () => resumer.onTurnEnded(previous, api);
  await resumer.onTurnEnded({ ...previous, turnId: "turn-2" }, api);
  const [next] = await store.list();
  assert.equal(next?.baseline, marker);
  assert.notEqual(next?.id, old.id);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
  await resumer.onTurnEnded(previous, api);
  assert.deepEqual(await store.list(), [next]);
});

test("an unavailable first snapshot is distinct from an observed empty message time", async () => {
  let fail = false;
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      duringAgentRefresh: async () => {
        if (!fail) return;
        fail = false;
        throw new Error("snapshot unavailable");
      },
    },
  );
  fail = true;
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [inTurn("turn-1", recordedPrompt(EARLY_ROW))]),
    api,
  );
  assert.equal((await store.list())[0]?.baseline, "2026-10-06T02:00:00.000Z");
});

test("an initially empty tail can reveal the next prompt during the account check", async () => {
  const rows: AgentTimelineItem[] = [];
  const marker = "2026-10-06T02:59:00.000Z";
  const { api, resumer } = await setup(
    { a1: { provider: "codex", lastUserMessageAt: marker } },
    {
      readSubscription: async () => {
        rows.push(inTurn("turn-2", recordedPrompt(marker)));
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT), rows), api);
  assert.deepEqual(await store.list(), []);
});

test("a matching prompt gaining its turn ID during inspection confirms a standalone failure", async () => {
  const prompt = recordedPrompt(EARLY_ROW);
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        rowTurns.set(prompt, "turn-1");
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT), [prompt]), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T05:00:00.000Z");
});

test("two unavailable snapshots cannot turn the original prompt into evidence of a successor", async () => {
  let failures = 0;
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      duringAgentRefresh: async () => {
        if (failures > 0) {
          failures--;
          throw new Error("snapshot unavailable");
        }
      },
    },
  );
  failures = 2;
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [inTurn("turn-1", recordedPrompt(EARLY_ROW))]),
    api,
  );
  assert.equal((await store.list())[0]?.baseline, "2026-10-06T02:00:00.000Z");
});

test("an observed null message time still detects a first prompt arriving during the read", async () => {
  let armed = false;
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex", lastUserMessageAt: null } },
    {
      duringTimelineRead: async () => {
        if (armed)
          agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T02:59:00.000Z" });
      },
    },
  );
  armed = true;
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [
      inTurn("turn-1", { type: "error", message: CODEX_LIMIT }),
    ]),
    api,
  );
  assert.deepEqual(await store.list(), []);
});

async function seedTurnRow() {
  const row = {
    id: "original",
    agentId: "a1",
    provider: "claude",
    resetAt: null,
    dueAt: "2026-10-06T04:00:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    retries: 0,
    state: "pending" as const,
    enabled: true,
  };
  await store.update("a1", () => row);
  return row;
}

for (const scenario of [
  "successor",
  "replacement",
  "new message",
  "active turn",
  "new baseline",
] as const) {
  test(`API billing found by the account check leaves the reservation alone (meanwhile: ${scenario})`, async () => {
    const rows: AgentTimelineItem[] = [
      inTurn("turn-1", { type: "notification", level: "warning", message: CLAUDE_LIMIT }),
    ];
    const { api, resumer, agents } = await setup(
      { a1: { provider: "claude" } },
      {
        readSubscription: async () => {
          if (scenario === "active turn")
            agents.set("a1", {
              provider: "claude",
              activeTurn: { turnId: "turn-2", startedAt: null },
            });
          if (scenario === "new baseline")
            await store.update("a1", edited({ baseline: START.toISOString() }));
          if (scenario === "successor") rows.push(inTurn("turn-2", recordedPrompt(EARLY_ROW)));
          if (scenario === "replacement") await store.update("a1", edited({ id: "new" }));
          if (scenario === "new message")
            agents.set("a1", { provider: "claude", lastUserMessageAt: "2026-10-06T03:01:00.000Z" });
          return { auth: "api", status: "unknown" };
        },
      },
    );
    const job = await seedTurnRow();
    await resumer.onTurnEnded(turnEnded("a1", "claude", { kind: "completed" }, rows), api);
    const expected =
      scenario === "replacement"
        ? { ...job, id: "new" }
        : scenario === "new baseline"
          ? { ...job, baseline: START.toISOString() }
          : job;
    assert.deepEqual(await store.list(), scenario === "new message" ? [] : [expected]);
    assert.deepEqual(
      await recorded(),
      scenario === "new message" ? ["a1 canceled/new_message"] : [],
    );
  });
}

for (const meanwhile of ["nothing", "replacement", "sending"] as const) {
  test(`a later prompt retires only the pending reservation its turn saw (meanwhile: ${meanwhile})`, async () => {
    const { api, agents, resumer } = await setup(
      { a1: { provider: "claude" } },
      {
        duringTimelineRead: async () => {
          if (meanwhile === "replacement") await store.update("a1", edited({ id: "replacement" }));
          if (meanwhile === "sending") await store.update("a1", edited({ state: "sending" }));
        },
      },
    );
    const job = await seedTurnRow();
    agents.set("a1", { provider: "claude", lastUserMessageAt: "2026-10-06T02:59:00.000Z" });
    await resumer.onTurnEnded(
      turnEnded("a1", "claude", { kind: "completed" }, [
        { type: "assistant_message", text: "Done" },
      ]),
      api,
    );
    const kept =
      meanwhile === "replacement"
        ? { ...job, id: "replacement" }
        : meanwhile === "sending"
          ? { ...job, state: "sending" }
          : null;
    assert.deepEqual(await store.list(), kept ? [kept] : []);
    assert.deepEqual(await recorded(), kept ? [] : ["a1 canceled/new_message"]);
  });
}

test("a newer prompt no turn-end read could show still cancels the reservation at its due time", async () => {
  let unreadable = false;
  const { api, agents, resumer, sent } = await setup(
    { a1: { provider: "claude" } },
    {
      duringAgentRefresh: async () => {
        if (unreadable) throw new Error("snapshot unavailable");
      },
    },
  );
  const job = await seedTurnRow();
  agents.set("a1", { provider: "claude", lastUserMessageAt: "2026-10-06T02:59:00.000Z" });
  unreadable = true;
  await resumer.onTurnEnded(
    turnEnded("a1", "claude", { kind: "completed" }, [
      { type: "assistant_message", text: CLAUDE_LIMIT },
    ]),
    api,
  );
  assert.deepEqual(await store.list(), [job]);
  unreadable = false;
  clock = new Date(job.dueAt);
  await resumer.tick();
  assert.deepEqual(
    [sent, await store.list(), await recorded()],
    [[], [], ["a1 canceled/new_message"]],
  );
});

test("an older second snapshot cannot restore pending priority over a newer prompt's overload", async () => {
  const marker = "2026-10-06T02:59:00.000Z";
  let armed = false;
  const { api, agents, resumer } = await setup(
    { a1: { provider: "claude" } },
    {
      readResumeSettings: async () => labs,
      duringTimelineRead: async () => {
        if (armed) agents.set("a1", { provider: "claude" });
      },
    },
  );
  const original = await seedTurnRow();
  agents.set("a1", { provider: "claude", lastUserMessageAt: marker });
  armed = true;
  await resumer.onTurnEnded(
    turnEnded("a1", "claude", failed("API Error: 529 Overloaded"), [
      inTurn("turn-1", recordedPrompt(marker)),
    ]),
    api,
  );
  const [next] = await store.list();
  assert.equal(next?.kind, "overload");
  assert.notEqual(next.id, original.id);
  assert.equal(next.baseline, marker);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a prompt the timeline recorded after the stop cancels at the due time though the agent's message time lags", async () => {
  // Paseo 0.19.0 and 0.19.1 save the prompt's timeline row first; a crash before the agent record
  // is saved again leaves its lastUserMessageAt at the stop's prompt.
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [
      recordedPrompt("2026-10-06T02:00:00.000Z"),
      { type: "assistant_message", text: CODEX_LIMIT },
    ]),
    api,
  );
  assert.equal((await store.list())[0]?.baseline, "2026-10-06T02:00:00.000Z");
  turnTimelines.set("a1", [
    ...turnTimelines.get("a1")!,
    recordedPrompt("2026-10-06T03:30:00.000Z"),
  ]);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a prompt Paseo rebuilt from provider history after a restart is not a new message", async () => {
  // Paseo 0.16 to 0.18 reopen a closed agent, and 0.19 opens one with no saved rows, from the
  // provider's history: the rows have no client message ID and the time of the rebuild.
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "codex", status: "closed" });
  turnTimelines.set("a1", [
    replayedPrompt("2026-10-06T05:01:30.000Z"),
    { type: "assistant_message", text: CODEX_LIMIT },
  ]);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

test("the stop's own prompt never cancels its reservation when its row is stamped after the agent's message time", async () => {
  // Paseo 0.18 sets lastUserMessageAt just before it stamps the prompt's row.
  const prompt = recordedPrompt("2026-10-06T02:00:00.001Z");
  const { api, sent, resumer } = await setup(
    {
      a1: { provider: "codex" },
      a2: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
    },
    { timelines: { a2: [prompt] } },
  );
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed(CODEX_LIMIT), [
      prompt,
      { type: "assistant_message", text: CODEX_LIMIT },
    ]),
    api,
  );
  assert.equal((await store.list()).length, 2);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent.map((entry) => entry.agentId).sort(), ["a1", "a2"]);
});

test("a limit from the provider the agent has since switched from plans nothing", async () => {
  // Paseo 0.19 switches a conversation's provider under the same agent ID; the old provider's turn
  // end can be read after the switch.
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "claude", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.provider, "codex");
});

test("a reservation saved before stops recorded their time is decided by the agent's message time alone", async () => {
  // Paseo 0.18 stamps a prompt's row just after it sets lastUserMessageAt, so the row of the
  // stop's own prompt reads as later than the baseline an earlier version saved.
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a1", edited({ baseline: "2026-10-06T02:00:00.000Z", stoppedAt: undefined }));
  turnTimelines.set("a1", [
    recordedPrompt("2026-10-06T02:00:00.001Z"),
    { type: "assistant_message", text: CODEX_LIMIT },
  ]);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a stop planned while its timeline could not be read is not canceled by its own prompt's row", async () => {
  const logged = mock.method(console, "error", () => {});
  try {
    const options: FakeOptions = { timelineError: new Error("timeline unavailable") };
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, options);
    await resumer.onTurnEnded(
      turnEnded("a1", "codex", failed(CODEX_LIMIT), [
        recordedPrompt("2026-10-06T02:00:00.001Z"),
        { type: "assistant_message", text: CODEX_LIMIT },
      ]),
      api,
    );
    assert.equal((await store.list()).length, 1);
    delete options.timelineError;

    advance(3 * 60 * MINUTE);
    await resumer.tick();
    assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
  } finally {
    logged.mock.restore();
  }
});

test("a prompt recorded after a missed stop cancels the reservation the startup scan plans for it", async () => {
  // Paseo 0.19.0 and 0.19.1 save a prompt's row before the agent record, so a crash right after the
  // user answered a Codex limit leaves the record at the error and the previous prompt's time.
  const { sent, resumer } = await setup(
    { a1: { provider: "codex", status: "error", lastError: CODEX_LIMIT } },
    {
      timelines: {
        a1: [
          { type: "assistant_message", text: CODEX_LIMIT },
          recordedPrompt("2026-10-06T02:45:00.000Z"),
        ],
      },
    },
  );
  assert.equal((await store.list()).length, 1);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a prompt recorded while the turn end is being read is not taken for the stop's own", async () => {
  let armed = false;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      duringTimelineRead: async (agentId) => {
        if (!armed) return;
        armed = false;
        turnTimelines.get(agentId)!.push(recordedPrompt("2026-10-06T03:00:01.000Z"));
      },
    },
  );
  const event = turnEnded("a1", "codex", failed(CODEX_LIMIT));
  armed = true;
  await resumer.onTurnEnded(event, api);
  assert.equal((await store.list()).length, 1);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a continue that usage still holds reads no timeline, at the tick or from Resume now", async () => {
  // On Paseo 0.18 and earlier, reading a closed agent's timeline loads its session.
  const usage: FakeOptions["usage"] = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T07:30:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer, timelineReads } = await setup(
    { a1: { provider: "codex" } },
    { usage },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  timelineReads.length = 0;

  assert.equal(
    (await resumer.resumeNow(api, "a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z")))
      .result,
    "used_up",
  );
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(
    (await store.list())[0]?.dueAt,
    "2026-10-06T07:32:00.000Z",
    "postponed to the renewal",
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(timelineReads, []);
});

test("a limit whose agent switches provider while the stop is being planned plans nothing", async () => {
  let armed = false;
  let live: Map<string, Partial<PaseoAgent>> | undefined;
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (armed) live!.set("a1", { provider: "claude" });
        armed = false;
        return { auth: "subscription", status: "unknown", identity: `codex:${CODEX_EMAIL}` };
      },
    },
  );
  live = agents;
  armed = true;
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
});

test("a limit whose agent is archived or deleted while the stop is being planned plans nothing", async () => {
  for (const change of ["archived", "deleted"] as const) {
    let armed = false;
    let live: Map<string, Partial<PaseoAgent>> | undefined;
    const { api, resumer, agents } = await setup(
      { a1: { provider: "codex" } },
      {
        readSubscription: async () => {
          if (armed && change === "archived")
            live!.set("a1", { provider: "codex", archivedAt: "2026-10-06T03:00:01.000Z" });
          if (armed && change === "deleted") live!.delete("a1");
          armed = false;
          return { auth: "subscription", status: "unknown", identity: `codex:${CODEX_EMAIL}` };
        },
      },
    );
    live = agents;
    armed = true;
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    assert.deepEqual(await store.list(), [], change);
  }
});

test("a stop that finds API billing after its agent switched provider leaves the new provider's reservation", async () => {
  let armed = false;
  let live: Map<string, Partial<PaseoAgent>> | undefined;
  const claudeRow = {
    id: "c1",
    agentId: "a1",
    provider: "claude",
    resetAt: null,
    dueAt: "2026-10-06T06:02:00.000Z",
    baseline: "2026-10-06T03:00:01.000Z",
    stoppedAt: "2026-10-06T03:00:02.000Z",
    attempts: 0,
    retries: 0,
    state: "pending" as const,
    enabled: true,
  };
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (armed) {
          armed = false;
          live!.set("a1", { provider: "claude", lastUserMessageAt: "2026-10-06T03:00:01.000Z" });
          await store.update("a1", () => claudeRow);
        }
        return { auth: "api", status: "unknown" };
      },
    },
  );
  live = agents;
  armed = true;
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(
    (await store.list()).map((job) => job.id),
    ["c1"],
  );
  assert.deepEqual(await recorded(), []);
});

test("a stop on the provider the agent switched to does not count what the previous provider's reservation did", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
  agents.set("a1", { provider: "claude" });
  await resumer.onTurnEnded(
    turnEnded("a1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  const [job] = await store.list();
  assert.deepEqual([job?.provider, job?.state, job?.attempts], ["claude", "pending", 0]);
});

test("a stop on the provider the agent switched to replaces the reservation it left", async () => {
  const { api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "claude" });
  await resumer.onTurnEnded(
    turnEnded("a1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  const [job] = await store.list();
  assert.deepEqual([job?.provider, job?.state, job?.attempts], ["claude", "pending", 0]);
  assert.deepEqual(await recorded(), ["a1 canceled/provider_changed"]);
});

test("a finished turn on either provider ends the chain, so switching back starts a fresh one", async () => {
  const { api, sent, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
  agents.set("a1", { provider: "claude" });
  await resumer.onTurnEnded(turnEnded("a1", "claude", { kind: "completed" }), api);
  assert.deepEqual(await store.list(), [], "the sent record is cleared");

  agents.set("a1", { provider: "codex" });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.deepEqual([job?.provider, job?.attempts, job?.retries], ["codex", 0, 0]);
});

test("a stop that finds API billing keeps the session it checked, so a later stop checks the same route", async () => {
  const launches: Array<Record<string, boolean> | undefined> = [];
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    {
      readSubscription: async ({ session }) => {
        launches.push(session?.launch?.authEnv);
        return { auth: "api", status: "unknown" };
      },
    },
  );
  resumer.rememberSession({
    agentId: "m1",
    provider: "claude",
    purpose: "interactive",
    env: { ANTHROPIC_BASE_URL: "https://gateway.example" },
  });
  for (let stop = 0; stop < 2; stop += 1) {
    await resumer.onTurnEnded(
      turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
      api,
    );
  }
  assert.deepEqual(launches, [{ ANTHROPIC_BASE_URL: true }, { ANTHROPIC_BASE_URL: true }]);
  assert.deepEqual(await store.list(), []);
});

test("a stop that finds API billing touches only its own provider's rows", async () => {
  const claudeSent = {
    id: "c1",
    agentId: "a1",
    provider: "claude",
    resetAt: null,
    dueAt: "2026-10-06T02:40:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    stoppedAt: "2026-10-06T02:30:00.000Z",
    attempts: 0,
    retries: 0,
    state: "sent" as const,
    enabled: true,
  };
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({ auth: "api", status: "unknown" }),
    },
  );
  await store.update("a1", () => claudeSent);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(
    (await store.list()).map((job) => job.id),
    ["c1"],
  );
});

test("an account check never uses the session or saved launch of a provider the agent has left", async () => {
  const launches: Array<string | undefined> = [];
  const { api, resumer } = await setup(
    { a1: { provider: "codex-reserve" } },
    {
      readSubscription: async ({ session }) => {
        launches.push(session?.launch?.env.CODEX_HOME);
        return { auth: "subscription", status: "unknown", identity: "codex:reserve@example.com" };
      },
    },
  );
  resumer.rememberSession({
    agentId: "a1",
    provider: "codex",
    purpose: "interactive",
    env: { CODEX_HOME: join(dir, "main-home") },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.deepEqual(launches, [undefined], "the other profile's session");

  await store.update(
    "a1",
    edited({
      provider: "codex",
      launch: { env: { CODEX_HOME: join(dir, "main-home") }, authEnv: {} },
    }),
  );
  launches.length = 0;
  await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.deepEqual(launches, [undefined], "the other profile's saved reservation");
});

test("a stop that finds API billing keeps the session the agent opened on the provider it switched to", async () => {
  // Paseo 0.19 opens the target provider's session before it commits a switch, so the outgoing
  // Codex profile's stop can still confirm its own provider afterwards.
  const launches: Array<string | undefined> = [];
  let route: "api" | "subscription" = "api";
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async ({ agent, session }) => {
        if (agent.provider === "codex-reserve") launches.push(session?.launch?.env.CODEX_HOME);
        return route === "api"
          ? { auth: "api", status: "unknown" }
          : { auth: "subscription", status: "unknown", identity: "codex:reserve@example.com" };
      },
    },
  );
  resumer.rememberSession({
    agentId: "a1",
    provider: "codex-reserve",
    purpose: "interactive",
    env: { CODEX_HOME: join(dir, "reserve-home") },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  route = "subscription";
  agents.set("a1", { provider: "codex-reserve" });
  await resumer.onTurnEnded(turnEnded("a1", "codex-reserve", failed(CODEX_LIMIT)), api);
  assert.deepEqual(launches, [join(dir, "reserve-home")]);
});

test("a provider switch during the due-time timeline read still cancels before the claim", async () => {
  let armed = false;
  const { api, sent, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      duringTimelineRead: async () => {
        if (!armed) return;
        armed = false;
        agents.set("a1", { provider: "claude" });
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  armed = true;
  assert.deepEqual(
    await resumer.resumeNow(api, "a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z")),
    { result: "canceled", reason: "provider_changed" },
  );
  assert.deepEqual(sent, []);
});

test("a turn that fails without a limit keeps the reservation", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", failed("stream disconnected before completion")),
    api,
  );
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
  await unreadable.resumer.onTurnEnded(
    turnEnded("a2", "codex", failed(CODEX_LIMIT)),
    unreadable.api,
  );
  const offline = createResumer({
    store,
    history,
    now: () => clock,
    readSettings: async () => null,
    readSubscription: unreadable.readSubscription,
  });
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
    agentId: "g1",
    provider: "antigravity",
    resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: "2026-10-06T05:02:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 4,
    state: "pending",
    enabled: true,
    retries: 3,
  }));
  await resumer.onTurnEnded(
    turnEnded("g1", "antigravity", failed("RESOURCE_EXHAUSTED: Quota exceeded")),
    api,
  );
  const [job] = await store.list();
  assert.deepEqual(
    [job?.state, job?.attempts, job?.retries, job?.dueAt],
    ["pending", 4, 3, "2026-10-06T04:00:00.000Z"],
  );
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
    let agents: Map<string, Partial<PaseoAgent>> | undefined;
    let armed = false;
    const base = { provider: "codex", model: "gpt-a" } as Partial<PaseoAgent>;
    const ready: SubscriptionReader = async () => {
      if (armed && change) agents!.set("a1", { ...base, ...change });
      else if (armed) agents!.delete("a1");
      return { auth: "subscription", status: "ready", identity: "account-model" };
    };
    const fake = await setup({ a1: base }, { readSubscription: ready });
    agents = fake.agents;
    await fake.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), fake.api);
    armed = true;
    const outcome = await fake.resumer.resumeNow(
      fake.api,
      "a1",
      await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"),
    );
    assert.deepEqual(
      outcome,
      result === "busy" ? { result: "busy" } : { result: "canceled", reason: result },
      result,
    );
    assert.deepEqual(fake.sent, [], result);
  }
});

test("provider settings are read again after the usage lookup", async () => {
  let armed = false;
  let readable = true;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (armed) readable = false;
        return { auth: "subscription", status: "ready", identity: "account-model" };
      },
      readSettings: async () => (readable ? DEFAULT_PROVIDER_SETTINGS : null),
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  armed = true;
  assert.deepEqual(
    await resumer.resumeNow(api, "a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z")),
    { result: "unavailable" },
  );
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
  const reader: SubscriptionReader = async () =>
    identity ? { auth: "subscription", status: "unknown", identity } : unknownCheck();
  const { api, resumer } = await setup({ a1: { provider: "codex" } }, { readSubscription: reader });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  identity = undefined;
  advance(30 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal(
    (await store.list())[0]?.identity,
    "account-a",
    "an account that cannot be read keeps the bound one",
  );
  identity = "account-b";
  advance(30 * MINUTE);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/account_changed"]);
});

test("a retry still waiting that is planned onto a stated reset starts its retries over", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T04:00:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending",
    enabled: true,
    retries: 3,
  }));
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.deepEqual([job?.resetAt, job?.retries], ["2026-10-06T05:00:00.000Z", 0]);
});

test("a finished turn clears the reservation even when the agent cannot be read, and leaves a continue being sent", async () => {
  const { raw, api, resumer } = await setup({
    a1: { provider: "codex" },
    a2: { provider: "codex" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const ref = raw.agents.ref;
  raw.agents.ref = (id) =>
    Object.assign(ref(id), {
      refresh: async () => {
        throw new Error("daemon busy");
      },
    });
  await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
  raw.agents.ref = ref;
  assert.deepEqual(await recorded(), ["a1 canceled/turn_finished"]);

  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a2", edited({ state: "sending" }));
  await resumer.onTurnEnded(turnEnded("a2", "codex", { kind: "completed" }), api);
  assert.equal(
    (await store.list())[0]?.state,
    "sending",
    "its claim still guards against a second send",
  );
});

test("the same stated reset under another account cancels a pending reservation", async () => {
  let identity = "account-a";
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    {
      readSubscription: async () => ({ auth: "subscription", status: "unknown", identity }),
    },
  );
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
  for (const [meanwhile, kept] of [
    ["moved", false],
    ["replaced", true],
  ] as const) {
    clock = START;
    const { raw, api, resumer } = await setup({ a1: { provider: "codex" } });
    const earlier = (await recorded()).length;
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    const ref = raw.agents.ref;
    raw.agents.ref = (id) => {
      const handle = ref(id);
      const refresh = handle.refresh;
      return Object.assign(handle, {
        refresh: async () => {
          await store.update(
            "a1",
            edited({
              dueAt: "2026-10-06T06:00:00.000Z",
              ...(meanwhile === "replaced" ? { id: "newer" } : {}),
            }),
          );
          return refresh();
        },
      });
    };
    await resumer.onTurnEnded(turnEnded("a1", "codex", { kind: "completed" }), api);
    raw.agents.ref = ref;
    assert.equal((await store.list()).length, kept ? 1 : 0, meanwhile);
    assert.deepEqual(
      (await recorded()).slice(earlier),
      kept ? [] : ["a1 canceled/turn_finished"],
      meanwhile,
    );
    await store.update("a1", () => null);
  }
});

test("a new message still cancels at a limit when the reservation changed while the agent was read", async () => {
  const { raw, api, resumer, agents } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), "For the earlier request.");
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  const ref = raw.agents.ref;
  raw.agents.ref = (id) => {
    const handle = ref(id);
    const refresh = handle.refresh;
    return Object.assign(handle, {
      refresh: async () => {
        await resumer.reschedule(
          "a1",
          await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"),
          "2026-10-06T05:20:00.000Z",
        );
        return refresh();
      },
    });
  };
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  raw.agents.ref = ref;
  const [job] = await store.list();
  assert.deepEqual(
    [job?.baseline, job?.note, job?.userChosenTime],
    ["2026-10-06T03:30:00.000Z", undefined, undefined],
  );
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a new message cancels at a limit even when no new reservation can be planned", async () => {
  let readable = true;
  const { api, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => (readable ? DEFAULT_PROVIDER_SETTINGS : null) },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" });
  readable = false;
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message"]);
});

test("a reservation saved before ids existed gets one that stays until it is stored", async () => {
  const row = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T05:02:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: true,
    retries: 0,
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [row] }));
  const first = (await store.list())[0]!.id;
  assert.equal((await store.list())[0]!.id, first);
  await store.update("a1", edited({ enabled: false }));
  const saved = JSON.parse(await readFile(join(dir, "jobs.json"), "utf8")) as {
    jobs: Array<{ id?: string }>;
  };
  assert.equal(saved.jobs[0]!.id, first);
});

test("a limit after a continue being sent counts it as sent", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a1", edited({ state: "sending" }));
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.deepEqual([job?.state, job?.attempts], ["pending", 1]);
});

test("archiving or an API route leaves a continue being sent with its claim", async () => {
  let route: "subscription" | "api" = "subscription";
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () =>
        route === "api"
          ? { auth: "api", status: "unknown" }
          : { auth: "subscription", status: "ready", identity: "account-model" },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await store.update("a1", edited({ state: "sending" }));
  await resumer.forget("a1");
  assert.equal((await store.list())[0]?.state, "sending", "archived");
  route = "api";
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.state, "sending", "API route");
  assert.deepEqual(await recorded(), []);
});

test("turning a provider off cancels its reservation even if it moved meanwhile", async () => {
  let off = false;
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSettings: async () => ({
        ...DEFAULT_PROVIDER_SETTINGS,
        disabledProviders: off ? ["codex"] : [],
      }),
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  off = true;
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
  await resumer.reschedule(
    "a1",
    await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"),
    "2026-10-06T05:30:00.000Z",
  );
  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  const [row] = await store.list();
  assert.deepEqual([row?.state, row?.userChosenTime], ["sent", undefined]);
});

test("a due reservation waits while a turn the user did not start runs, without reading usage", async () => {
  let reads = 0;
  const { api, sent, resumer, agents } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        reads += 1;
        return { auth: "subscription", status: "ready", identity: "account-model" };
      },
    },
  );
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
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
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
  assert.deepEqual(await recorded(), [
    "a1 canceled/permission",
    "a1 canceled/permission",
    "a1 canceled/agent_busy",
  ]);
});

// Paseo releases an idle runtime after an hour and stores the agent as closed; a send
// reopens its saved session. A daemon shutdown leaves agents closed the same way.
test("a closed agent is continued at its reset", async () => {
  const { api, sent, resumer, agents } = await setup({
    a1: { provider: "codex" },
    m1: { provider: "claude" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  agents.set("a1", { provider: "codex", status: "closed" });
  agents.set("m1", { provider: "claude", status: "closed" });
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["a1", "m1"]);
  assert.deepEqual((await recorded()).sort(), ["a1 continued", "m1 continued"]);
});

// Paseo 0.16 to 0.18 open a closed agent's session to read its timeline. Later versions do so when the agent has no saved
// rows, as after an upgrade from those versions.
async function closedUntilRead(
  during: (opening: number, agents: Map<string, Partial<PaseoAgent>>) => void = () => {},
  usage?: FakeOptions["usage"],
) {
  let openings = 0;
  const world: Awaited<ReturnType<typeof setup>> = await setup(
    { a1: { provider: "codex" } },
    {
      usage,
      duringTimelineRead: async () => {
        if (world.agents.get("a1")?.status !== "closed") return;
        openings += 1;
        await world.resumer.rememberSession({
          agentId: "a1",
          provider: "codex",
          purpose: "interactive",
          env: {},
          reason: "resume",
        });
        world.agents.set("a1", { provider: "codex" });
        during(openings, world.agents);
      },
    },
  );
  await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), world.api);
  world.agents.set("a1", { provider: "codex", status: "closed" });
  clock = new Date("2026-10-06T06:02:00.000Z");
  const press = async () =>
    world.resumer.resumeNow(world.api, "a1", await pinOf(store, "a1", CODEX_DUE));
  return { ...world, press, openings: () => openings };
}

for (const mode of ["auto", "manual"] as const) {
  test(`a closed agent that reading its timeline opens is continued by the same attempt (${mode})`, async () => {
    const { sent, resumer, press, openings } = await closedUntilRead();
    if (mode === "auto") await resumer.tick();
    else assert.deepEqual(await press(), { result: "sent" });
    assert.equal(openings(), 1);
    assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
    assert.deepEqual(await recorded(), [
      mode === "auto" ? "a1 continued" : "a1 continued (manual)",
    ]);
  });
}

test("a closed agent opened by the timeline read is checked again before its continue", async () => {
  const windows = [
    { id: "five_hour", label: "5-hour", usedPct: 0, resetsAt: "2026-10-06T07:30:00.000Z" },
  ];
  const { sent, press } = await closedUntilRead(() => {
    windows[0]!.usedPct = 100;
  }, [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows,
    },
  ]);
  assert.equal((await press()).result, "used_up");
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("an agent whose session keeps being replaced gets no continue and keeps its reservation", async () => {
  const { sent, press, openings } = await closedUntilRead((_opening, agents) => {
    agents.set("a1", { provider: "codex", status: "closed" });
  });
  assert.deepEqual(await press(), { result: "changed" });
  assert.equal(openings(), 2);
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("context-limit and ordinary errors are not scheduled", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" }, m1: { provider: "claude" } });
  await resumer.onTurnEnded(
    turnEnded(
      "a1",
      "codex",
      failed("Codex ran out of room in the model's context window. Start a new thread."),
    ),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", failed("prompt is too long: 212000 tokens > 200000 maximum")),
    api,
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude run failed")), api);
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", { kind: "canceled", reason: "interrupted" }),
    api,
  );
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
    {
      providerId: "claude",
      displayName: `Claude (${SUB_EMAIL})`,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" },
      ],
    },
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL.toUpperCase()})`,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" },
      ],
    },
    {
      providerId: "codex",
      displayName: "Codex (opencode@example.com)",
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T03:40:00.000Z" },
      ],
    },
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:50:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup(
    { m1: { provider: "claude" }, a1: { provider: "codex" } },
    { usage },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude", failed("Claude usage limit reached")), api);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  const jobs = Object.fromEntries((await store.list()).map((job) => [job.agentId, job.resetAt]));
  assert.deepEqual(jobs, { m1: "2026-10-06T04:30:00.000Z", a1: "2026-10-06T04:50:00.000Z" });
});

test("an account that cannot be identified falls back to the 15-minute recheck", async () => {
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup(
    { m1: { provider: "claude" } },
    { usage, claudeConfigDir: join(dir, "signed-out") },
  );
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

  usage.push({
    providerId: "codex",
    displayName: `Codex (${CODEX_EMAIL})`,
    windows: [
      { id: "primary", label: "Session", usedPct: 100, resetsAt: "2026-10-06T05:00:00.000Z" },
    ],
  });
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
  const restarted = createResumer({
    store: createJobStore(join(dir, "jobs.json")),
    now: () => clock,
    readSubscription: first.readSubscription,
  });
  await restarted.recover();
  await restarted.tick();
  assert.deepEqual(first.sent, [], "no API before a hook");

  await restarted.attach(first.api);
  assert.deepEqual(first.sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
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
  assert.deepEqual(
    await recorded(),
    ["a1 continued", "a1 canceled/turn_finished"],
    "the second stop's reservation was still pending",
  );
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
  await store.update("a2", edited({ state: "sent" }));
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
  assert.deepEqual(sent, [{ agentId: "c1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("startup scan keeps the message time an agent was listed with, even if its listing changes later", async () => {
  const seen = "2026-10-06T02:00:00.000Z",
    later = "2026-10-06T02:59:00.000Z";
  let listed: PaseoAgent | undefined;
  const { raw, api, agents, resumer } = await setup(
    {},
    {
      duringAgentRefresh: async () => {
        if (listed) listed.lastUserMessageAt = later;
      },
    },
  );
  agents.set("c1", {
    provider: "codex",
    status: "error",
    lastError: CODEX_LIMIT,
    lastUserMessageAt: seen,
  });
  const list = raw.agents.list;
  Object.assign(raw.agents, {
    list: async (query: Parameters<typeof list>[0]) => {
      const page = await list(query);
      listed = page.entries[0]!.agent;
      return page;
    },
  });
  await resumer.scan(api);
  assert.equal(listed?.lastUserMessageAt, later);
  assert.equal((await store.list())[0]?.baseline, seen);
});

test("startup scan schedules a closed agent whose saved error is a limit notice", async () => {
  // Paseo 0.21 releases the runtime of an agent left in `error` for an hour: the status becomes
  // `closed` and the error stays on the record.
  clock = new Date("2026-10-06T04:10:00.000Z");
  const { sent, resumer, listCalls } = await setup({
    c1: {
      provider: "codex",
      status: "closed",
      lastError: CODEX_LIMIT,
      updatedAt: "2026-10-06T02:30:00.000Z",
    },
  });
  assert.deepEqual(listCalls[0]?.filter?.statuses, ["idle", "error", "closed"]);

  const [job] = await store.list();
  assert.equal(job?.agentId, "c1");
  assert.equal(
    job?.resetAt,
    "2026-10-06T04:30:00.000Z",
    "the reset counts from the stop, not from the scan",
  );
  assert.equal(job?.stoppedAt, "2026-10-06T02:30:00.000Z");

  clock = new Date("2026-10-06T04:32:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "c1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("startup scan leaves closed agents without a saved limit error, and never reads their timelines", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const recent = "2026-10-06T03:05:00.000Z";
  const waiting = {
    id: "k1-waiting",
    agentId: "k1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T09:00:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 1,
    enabled: true,
    retries: 0,
    state: "pending" as const,
  };
  await store.update("k1", () => waiting);
  const { timelineReads } = await setup(
    {
      // A closed agent that ended idle keeps no error. On Paseo 0.18 and earlier, reading its timeline would load the
      // agent again, so the scan must skip it.
      m1: { provider: "claude", status: "closed", updatedAt: recent },
      e1: {
        provider: "codex",
        status: "closed",
        lastError: "Codex turn failed",
        updatedAt: recent,
      },
      a1: {
        provider: "codex",
        status: "closed",
        lastError: CODEX_LIMIT,
        updatedAt: recent,
        archivedAt: recent,
      },
      o1: {
        provider: "codex",
        status: "closed",
        lastError: CODEX_LIMIT,
        updatedAt: "2026-10-05T15:05:00.000Z",
      },
      k1: { provider: "codex", status: "closed", lastError: CODEX_LIMIT, updatedAt: recent },
    },
    { timelines: { m1: claudeNotice(CLAUDE_LIMIT) } },
  );
  assert.deepEqual(
    await store.list(),
    [waiting],
    "only the reservation that already existed remains",
  );
  assert.deepEqual(timelineReads, []);
});

test("startup scan leaves a closed agent whose last prompt is older than the window", async () => {
  // Paseo moves a closed agent's updatedAt when it is marked read, renamed, labelled or
  // restored, and keeps the error, so that time alone does not show the stop is recent.
  clock = new Date("2026-10-06T03:10:00.000Z");
  const { timelineReads } = await setup({
    c1: {
      provider: "codex",
      status: "closed",
      lastError: CODEX_LIMIT,
      lastUserMessageAt: "2026-10-04T02:00:00.000Z",
      updatedAt: "2026-10-06T03:05:00.000Z",
    },
    c2: {
      provider: "codex",
      status: "closed",
      lastError: CODEX_LIMIT,
      lastUserMessageAt: null,
      updatedAt: "2026-10-06T03:05:00.000Z",
    },
  });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(timelineReads, []);
});

test("startup scan plans a stop after a sent continue, counting it, but not over a pending reservation", async () => {
  clock = new Date("2026-10-06T07:10:00.000Z");
  const row = {
    agentId: "c1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T05:02:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 1,
    enabled: true,
    retries: 0,
  };
  await store.update("c1", () => ({ ...row, state: "sent" }));
  const waiting = {
    ...row,
    id: "c2-waiting",
    agentId: "c2",
    dueAt: "2026-10-06T09:00:00.000Z",
    state: "pending" as const,
  };
  await store.update("c2", () => waiting);
  const stopped = {
    provider: "codex",
    status: "error",
    lastError: CODEX_LIMIT,
    updatedAt: "2026-10-06T07:06:29.999Z",
  } as const;
  const { resumer } = await setup({ c1: stopped, c2: stopped, c3: stopped });
  await store.update("c3", () => ({ ...row, agentId: "c3", state: "sending" }));
  await resumer.scanIfAttached();
  const jobs = await store.list();
  const c1 = jobs.find((job) => job.agentId === "c1");
  assert.deepEqual([c1?.state, c1?.attempts], ["pending", 2]);
  assert.deepEqual(
    jobs.find((job) => job.agentId === "c2"),
    waiting,
  );
  assert.equal(
    jobs.find((job) => job.agentId === "c3")?.state,
    "sending",
    "nor over a continue being sent",
  );
});

test("startup scan finds a Claude closing notice and ignores everything else", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const recent = "2026-10-06T03:05:00.000Z";
  await setup(
    {
      m1: { provider: "claude", status: "idle", updatedAt: recent },
      s1: { provider: "claude-sub", status: "error", lastError: CODEX_LIMIT, updatedAt: recent },
      e1: { provider: "codex", status: "error", lastError: "Codex turn failed", updatedAt: recent },
      o1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: "2026-10-05T15:05:00.000Z",
      },
      i1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: "2026-10-05T15:15:00.000Z",
      },
      p1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: recent,
        attentionReason: "permission",
      },
    },
    {
      timelines: { m1: claudeNotice(CLAUDE_LIMIT), s1: claudeNotice(CLAUDE_LIMIT) },
      readSettings: async () => ({
        ...DEFAULT_PROVIDER_SETTINGS,
        disabledProviders: ["claude-sub"],
      }),
    },
  );
  const jobs = await store.list();
  assert.deepEqual(
    jobs.map((job) => job.agentId),
    ["m1", "i1"],
  );
  assert.equal(jobs[0]?.dueAt, "2026-10-06T06:02:00.000Z");
});

test("startup scan reads the timeline of an agent in error only when Paseo kept no error for it", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const recent = "2026-10-06T03:05:00.000Z";
  const { timelineReads } = await setup(
    {
      kept: {
        provider: "claude",
        status: "error",
        lastError: "Claude run failed",
        updatedAt: recent,
      },
      none: { provider: "claude", status: "error", lastError: null as never, updatedAt: recent },
    },
    { timelines: { kept: claudeNotice(CLAUDE_LIMIT), none: claudeNotice(CLAUDE_LIMIT) } },
  );
  assert.deepEqual(
    timelineReads.map((read) => read.agentId),
    ["none"],
  );
  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.resetAt]),
    [["none", "2026-10-06T06:00:00.000Z"]],
  );
});

test("startup scan judges what follows the latest prompt, although its rows name turns it cannot ask for", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const row = (turnId: string, item: AgentTimelineItem) => {
    rowTurns.set(item, turnId);
    return item;
  };
  await setup(
    { m1: { provider: "claude", updatedAt: "2026-10-06T03:05:00.000Z" } },
    {
      timelines: {
        m1: [
          row("old", { type: "error", message: CODEX_LIMIT }),
          row("new", { type: "user_message", text: "Go on" }),
          row("new", { type: "assistant_message", text: CLAUDE_LIMIT }),
        ],
      },
    },
  );
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T06:00:00.000Z");
});

test("startup scan recovers unseen limit stops in background workspaces and sends to the existing agents", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const updatedAt = "2026-10-06T03:05:00.000Z";
  const { sent, resumer } = await setup(
    {
      c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, updatedAt },
      m1: { provider: "claude", status: "idle", updatedAt },
      off: { provider: "claude-sub", status: "error", lastError: CLAUDE_LIMIT, updatedAt },
    },
    {
      backgroundAgents: ["c1", "m1", "off"],
      timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
      readSettings: async () => ({
        ...DEFAULT_PROVIDER_SETTINGS,
        disabledProviders: ["claude-sub"],
      }),
    },
  );
  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["c1", "m1"]);
  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent.map((message) => message.agentId).sort(), ["c1", "m1"]);
  assert.ok(sent.every((message) => message.text === DEFAULT_CONTINUE_PROMPT));
});

test("startup scan does not hide unrelated discovery failures by retrying a narrower list", async () => {
  const { listCalls } = await setup(
    {
      c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT },
    },
    { listError: new Error("Connection lost") },
  );
  assert.equal(listCalls.length, 1);
  assert.deepEqual(await store.list(), []);
});

/**
 * Paseo's client does not export its `DaemonConnectionError` class to plugins, so a caller can recognize that error by
 * its name, but not with `instanceof`.
 */
const daemonClosed = (message: string) =>
  Object.assign(new Error(message), { name: "DaemonConnectionError" });

test("a scan cut off by the daemon closing is information, and the tick after it still runs", async () => {
  const dueJob = {
    version: 1,
    jobs: [
      {
        agentId: "a1",
        provider: "codex",
        resetAt: null,
        dueAt: "2026-10-06T02:30:00.000Z",
        baseline: "2026-10-06T02:00:00.000Z",
        attempts: 0,
        state: "pending",
      },
    ],
  };
  for (const closed of [
    daemonClosed("Transport not connected"),
    new Error("Daemon client closed"),
    new Error("Transport not connected (status: disconnected)"),
  ]) {
    await writeFile(join(dir, "jobs.json"), JSON.stringify(dueJob));
    const errors: unknown[][] = [];
    const lines: string[] = [];
    const originalError = console.error,
      originalLog = console.log;
    console.error = (...line: unknown[]) => {
      errors.push(line);
    };
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let sent: Array<{ agentId: string; text: string }>;
    try {
      ({ sent } = await setup({ a1: { provider: "codex" } }, { listError: closed }));
    } finally {
      console.error = originalError;
      console.log = originalLog;
    }
    assert.deepEqual(errors, [], `${closed.message} is not an error`);
    assert.equal(
      lines.some((line) => line.includes("startup scan stopped")),
      true,
      lines.join("\n"),
    );
    assert.equal(
      lines.some((line) => line.includes("failed")),
      false,
      lines.join("\n"),
    );
    assert.deepEqual(
      sent,
      [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }],
      "the tick still runs",
    );
  }
});

async function capturingConsole<T>(
  body: () => Promise<T>,
): Promise<{ result: T; errors: unknown[][]; lines: string[] }> {
  const errors: unknown[][] = [];
  const lines: string[] = [];
  const originalError = console.error,
    originalLog = console.log;
  console.error = (...line: unknown[]) => {
    errors.push(line);
  };
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    return { result: await body(), errors, lines };
  } finally {
    console.error = originalError;
    console.log = originalLog;
  }
}

test("a workspace read cut off by the daemon closing plans nothing and is not an error", async () => {
  const { errors, lines } = await capturingConsole(() =>
    setup(
      {
        c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT, workspaceId: "wks-bg" },
      },
      { backgroundWorkspaces: ["wks-bg"], workspaceError: daemonClosed("Transport not connected") },
    ),
  );
  assert.deepEqual(errors, [], "a closed connection is not an error");
  assert.deepEqual(await store.list(), [], "no reservation from a workspace that was never read");
  assert.equal(
    lines.some((line) => line.includes("startup scan stopped")),
    true,
    lines.join("\n"),
  );
});

test("a timeline read cut off by the daemon closing is not an error", async () => {
  const { errors, lines } = await capturingConsole(() =>
    setup(
      { m1: { provider: "claude" } },
      {
        timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
        timelineError: new Error("Daemon client closed"),
      },
    ),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(await store.list(), []);
  assert.equal(
    lines.some((line) => line.includes("startup scan stopped")),
    true,
    lines.join("\n"),
  );
});

test("a turn end whose reads are cut off by the daemon closing settles quietly and plans nothing", async () => {
  const options: FakeOptions = {};
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, options);
  options.timelineError = daemonClosed("Transport not connected");
  const { errors } = await capturingConsole(() =>
    resumer.onTurnEnded(
      turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
      api,
    ),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(await store.list(), []);
});

test("a due check cut off by the daemon closing leaves the reservation as it was", async () => {
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          agentId: "a1",
          provider: "codex",
          resetAt: null,
          dueAt: "2026-10-06T02:30:00.000Z",
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
        },
      ],
    }),
  );
  const {
    result: { sent },
    errors,
  } = await capturingConsole(() =>
    setup({ a1: { provider: "codex" } }, { refreshError: daemonClosed("Transport not connected") }),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(sent, []);
  assert.deepEqual(
    (await store.list()).map((job) => `${job.agentId} ${job.state}`),
    ["a1 pending"],
  );
  assert.deepEqual(await recorded(), [], "nothing is recorded for a check that never finished");
});

test("a continue whose send is cut off by the daemon closing keeps its claim for the restart to drop", async () => {
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          agentId: "a1",
          provider: "codex",
          resetAt: null,
          dueAt: "2026-10-06T02:30:00.000Z",
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
        },
      ],
    }),
  );
  const { errors } = await capturingConsole(() =>
    setup({ a1: { provider: "codex" } }, { sendError: new Error("Daemon client closed") }),
  );
  assert.deepEqual(errors, []);
  assert.deepEqual(
    (await store.list()).map((job) => `${job.agentId} ${job.state}`),
    ["a1 sending"],
  );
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

test("any other scan failure is still logged as an error", async () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...line: unknown[]) => {
    errors.push(line);
  };
  try {
    await setup(
      { c1: { provider: "codex", status: "error", lastError: CODEX_LIMIT } },
      { listError: new Error("Connection lost") },
    );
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
  await setup({
    c1: {
      provider: "codex",
      status: "error",
      lastError: CODEX_LIMIT,
      updatedAt: "2026-10-06T03:05:00.000Z",
    },
  });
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
  const { api, resumer } = await setup(
    { bg: { provider: "codex", background: true } },
    { readSettings: async () => on },
  );
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.background, true);
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  const [shown] = await resumer.listScheduled(api);
  assert.equal(shown?.background, true);
});

test("a background workspace counts like a background agent", async () => {
  const settings = { ...DEFAULT_PROVIDER_SETTINGS };
  const off = await setup(
    { w1: { provider: "codex", workspaceId: "wks-bg" } },
    {
      readSettings: async () => settings,
      backgroundWorkspaces: ["wks-bg"],
    },
  );
  await off.resumer.onTurnEnded(turnEnded("w1", "codex", failed(CODEX_LIMIT)), off.api);
  assert.deepEqual(await store.list(), [], "no reservation while the switch is off");

  const on = await setup(
    { w1: { provider: "codex", workspaceId: "wks-bg" } },
    {
      readSettings: async () => ({ ...settings, resumeBackground: true }),
      backgroundWorkspaces: ["wks-bg"],
    },
  );
  await on.resumer.onTurnEnded(turnEnded("w1", "codex", failed(CODEX_LIMIT)), on.api);
  assert.equal((await store.list())[0]?.background, true);
});

test("the startup scan skips background agents while the switch is off and includes them when on", async () => {
  const agents = {
    bg: { provider: "codex", status: "error" as const, lastError: CODEX_LIMIT, background: true },
    n: { provider: "codex", status: "error" as const, lastError: CODEX_LIMIT },
  };
  const off = await setup(agents, { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) });
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["n"],
  );
  assert.deepEqual(off.listCalls[0]?.filter?.includeBackground, true, "discovery stays inclusive");

  for (const job of await store.list()) await store.update(job.agentId, () => null);
  const on = await setup(agents, {
    readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true }),
  });
  assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), ["bg", "n"]);
  assert.deepEqual(on.listCalls[0]?.filter?.includeBackground, true);
});

test("the startup scan reads a workspace only for agents it could schedule", async () => {
  const old = new Date(clock.getTime() - 13 * 3_600_000).toISOString();
  const filtered = await setup(
    {
      old: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: old,
        workspaceId: "wks-1",
      },
      busy: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        activeTurn: { turnId: "t", startedAt: null },
        workspaceId: "wks-1",
      },
      perm: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        attentionReason: "permission",
        workspaceId: "wks-1",
      },
    },
    { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) },
  );
  assert.equal(filtered.workspaceReads(), 0, "filtered agents do not read their workspace");
  assert.deepEqual(await store.list(), []);

  const eligible = await setup(
    {
      ready: { provider: "codex", status: "error", lastError: CODEX_LIMIT, workspaceId: "wks-1" },
    },
    { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) },
  );
  assert.ok(
    eligible.workspaceReads() >= 1,
    "a scanned agent's workspace decides the background gate",
  );
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["ready"],
  );
});

test("turning the background switch off sweeps pending background rows and leaves the rest", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup(
    {
      bg: { provider: "codex", background: true },
      n: { provider: "codex" },
    },
    { readSettings: async () => settings },
  );
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("n", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.background]),
    [
      ["bg", true],
      ["n", undefined],
    ],
  );

  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  await resumer.reconcileProviders();
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["n"],
  );
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("a due row saved without the background flag is canceled when its agent is background", async () => {
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          agentId: "bg",
          provider: "codex",
          resetAt: null,
          dueAt: "2026-10-06T02:30:00.000Z",
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
        },
      ],
    }),
  );
  const { sent } = await setup(
    { bg: { provider: "codex", background: true } },
    { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }) },
  );
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check cancels a background row while its agent is in a turn", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, sent, resumer } = await setup(
    { bg: { provider: "codex", background: true, status: "running" } },
    {
      readSettings: async () => settings,
    },
  );
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.background, true);
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  clock = new Date(job!.dueAt);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check cancels a background row that is turned off instead of skipping it", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup(
    { bg: { provider: "codex", background: true } },
    { readSettings: async () => settings },
  );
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
  const { api, agents, resumer } = await setup(
    { bg: { provider: "codex", background: true } },
    { readSettings: async () => settings },
  );
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  agents.delete("bg");
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  clock = new Date((await store.list())[0]!.dueAt);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off"]);
});

test("the due check reads a row without the background flag from its background workspace before a turn", async () => {
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          agentId: "w1",
          provider: "codex",
          resetAt: null,
          dueAt: "2026-10-06T02:30:00.000Z",
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
        },
      ],
    }),
  );
  const { sent } = await setup(
    { w1: { provider: "codex", status: "running", workspaceId: "wks-bg" } },
    {
      readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }),
      backgroundWorkspaces: ["wks-bg"],
    },
  );
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["w1 canceled/background_off"]);
});

test("Resume now cancels a background row while its agent is in a turn", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, sent, resumer } = await setup(
    { bg: { provider: "codex", background: true, status: "running" } },
    {
      readSettings: async () => settings,
    },
  );
  await resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  assert.deepEqual(await resumer.resumeNow(api, "bg", await pinOf(store, "bg")), {
    result: "canceled",
    reason: "background_off",
  });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["bg canceled/background_off (manual)"]);
});

test("enabling the background switch rescans only once the API is attached", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS };
  const agents = {
    bg: { provider: "codex", status: "error" as const, lastError: CODEX_LIMIT, background: true },
  };
  const { resumer } = await setup(agents, { readSettings: async () => settings });
  assert.deepEqual(await store.list(), [], "the startup scan skipped it while off");

  const detached = createResumer({
    store: createJobStore(join(dir, "detached.json")),
    readSettings: async () => settings,
  });
  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await detached.scanIfAttached();
  const detachedStore = createJobStore(join(dir, "detached.json"));
  assert.deepEqual(await detachedStore.list(), [], "nothing is scanned before the API attaches");

  await resumer.scanIfAttached();
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["bg"],
  );
});

test("a workspace that cannot be read leaves the agent's own flag to decide, logged once", async () => {
  const on = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...line: unknown[]) => {
    errors.push(line);
  };
  let result;
  try {
    result = await setup(
      {
        bg: { provider: "codex", background: true, workspaceId: "wks-1" },
        plain: { provider: "codex", workspaceId: "wks-1" },
        other: { provider: "codex", workspaceId: "wks-1" },
      },
      { readSettings: async () => on, workspaceFailure: true },
    );
    for (const id of ["bg", "plain", "other"]) {
      await result.resumer.onTurnEnded(turnEnded(id, "codex", failed(CODEX_LIMIT)), result.api);
    }
  } finally {
    console.error = original;
  }
  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.background]),
    [
      ["bg", true],
      ["plain", undefined],
      ["other", undefined],
    ],
  );
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(String(errors[0]![0]), /could not read workspace wks-1/);
});

test("a job turned off is skipped at its time and leaves the list", async () => {
  const { api, sent, resumer } = await setup({
    a1: { provider: "codex", title: "Fix login", workspaceId: "background-workspace" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const [shown] = await resumer.listScheduled(api);
  assert.equal(shown?.title, "Fix login");
  assert.equal(
    shown?.workspaceId,
    "background-workspace",
    "composer placement follows the agent's workspace",
  );
  assert.equal(shown?.enabled, true, "scheduled jobs start turned on");

  assert.deepEqual(await resumer.setEnabled("a1", await pinOf(store, "a1", shown!.dueAt), false), {
    changed: true,
  });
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

const OUT_OF_CREDITS =
  "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.";

/** A Codex agent stopped without a known reset time, whose reservation is turned off and skipped when it is due. */
async function skippedStop(duringSkip?: () => void) {
  const prompted = "2026-10-06T02:58:00.000Z";
  const stopped = {
    provider: "codex",
    status: "error" as const,
    lastError: OUT_OF_CREDITS,
    lastUserMessageAt: prompted,
    updatedAt: START.toISOString(),
    workspaceId: "w1",
  };
  let skipping = false;
  const world = await setup(
    { a1: { provider: "codex", lastUserMessageAt: prompted } },
    {
      duringWorkspaceRead: async () => {
        if (skipping) duringSkip?.();
      },
    },
  );
  world.agents.set("a1", stopped);
  await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(OUT_OF_CREDITS)), world.api);
  assert.deepEqual(await world.resumer.setEnabled("a1", await pinOf(store, "a1"), false), {
    changed: true,
  });
  advance(15 * MINUTE);
  skipping = true;
  await world.resumer.tick();
  skipping = false;
  assert.deepEqual(await recorded(), ["a1 skipped"]);
  return { ...world, stopped, ...restarts(world) };
}

function restarts(world: Pick<Awaited<ReturnType<typeof setup>>, "api" | "readSubscription">) {
  const asked: string[] = [];
  const restart = async () => {
    const resumer = createResumer({
      store: createJobStore(join(dir, "jobs.json")),
      history,
      now: () => clock,
      readSubscription: async (request) => {
        asked.push(request.agent.id);
        return world.readSubscription(request);
      },
    });
    await resumer.attach(world.api);
    return resumer;
  };
  return { asked, restart };
}

test("a stop skipped while its reservation was off is not reserved again by a restart or a rescan", async () => {
  const { api, agents, sent, stopped, asked, restart } = await skippedStop();
  advance(20 * MINUTE);
  agents.set("a1", { ...stopped, status: "closed", updatedAt: clock.toISOString() });
  agents.set("missed", { ...stopped, updatedAt: clock.toISOString() });

  await restart();
  const resumer = await restart();
  await resumer.scanIfAttached();
  assert.deepEqual(
    (await resumer.listScheduled(api)).map((job) => job.agentId),
    ["missed"],
    "a stop the plugin never saw is still recovered",
  );
  assert.deepEqual(asked, ["missed"], "no account is read for a stop that is not reserved");

  advance(20 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["missed"],
  );
  assert.deepEqual(await recorded(), ["a1 skipped", "missed continued"]);
});

test("a stop missed after a later prompt is recovered although an earlier one was skipped", async () => {
  const { agents, stopped, restart } = await skippedStop();
  advance(10 * MINUTE);
  const prompted = clock.toISOString();
  advance(MINUTE);
  agents.set("a1", { ...stopped, lastUserMessageAt: prompted, updatedAt: clock.toISOString() });

  await restart();
  const [job] = await store.list();
  assert.deepEqual(
    [job?.agentId, job?.enabled, job?.attempts, job?.retries, job?.baseline],
    ["a1", true, 0, 1, prompted],
  );
});

test("a stop missed after a prompt sent while the reservation was being skipped is recovered", async () => {
  let prompted = "";
  const { agents, stopped, restart } = await skippedStop(() => {
    advance(1000);
    prompted = clock.toISOString();
    advance(1000);
  });
  assert.notEqual(prompted, "");
  advance(MINUTE);
  agents.set("a1", { ...stopped, lastUserMessageAt: prompted, updatedAt: clock.toISOString() });

  await restart();
  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.baseline]),
    [["a1", prompted]],
  );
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
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
  assert.deepEqual(await resumer.listScheduled(api), []);
});

test("toggling a job that ran or changed reports no change", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  assert.deepEqual(
    await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T09:00:00.000Z"), false),
    { changed: false },
    "stale dueAt",
  );
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), false),
    { changed: false },
    "already sent",
  );
  assert.deepEqual(
    await resumer.setEnabled("missing", await pinOf(store, "missing", dueAt), false),
    { changed: false },
  );
});

test("jobs saved before the toggle existed load as turned on", async () => {
  const { writeFile } = await import("node:fs/promises");
  const legacy = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  assert.equal((await store.list())[0]?.enabled, true);
});

const LOCAL_PROVIDERS: ProviderSettings = {
  ...DEFAULT_PROVIDER_SETTINGS,
  disabledProviders: ["claude", "claude-sub"],
};
const CLAUDE_MAIN_OFF: ProviderSettings = {
  ...DEFAULT_PROVIDER_SETTINGS,
  disabledProviders: ["claude-main"],
};

test("with only Claude Main on, only it resumes, using its own account windows", async () => {
  const usage = [
    {
      providerId: "claude",
      displayName: `Claude (${SUB_EMAIL})`,
      windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
    },
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [{ id: "seven_day", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" }],
    },
  ];
  const { api, sent, resumer } = await setup(
    {
      m1: { provider: "claude-main" },
      c1: { provider: "claude" },
      s1: { provider: "claude-sub" },
    },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      usage,
    },
  );
  for (const [id, provider] of [
    ["m1", "claude-main"],
    ["c1", "claude"],
    ["s1", "claude-sub"],
  ]) {
    await resumer.onTurnEnded(turnEnded(id!, provider!, failed("Usage limit reached")), api);
  }
  const [job] = await store.list();
  assert.equal((await store.list()).length, 1);
  assert.equal(job?.agentId, "m1");
  assert.equal(job?.dueAt, "2026-10-09T00:02:00.000Z");
  advance(Date.parse(job!.dueAt) - clock.getTime());
  usage[1]!.windows[0]!.usedPct = 0;
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["m1"],
  );
});

test("startup recovery understands Claude Main's closing notice", async () => {
  await setup(
    { m1: { provider: "claude-main" } },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      timelines: { m1: claudeNotice(CLAUDE_LIMIT) },
    },
  );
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
  assert.deepEqual(await resumer.setEnabled("m2", await pinOf(store, "m2", m2.dueAt), false), {
    changed: true,
  });
  selection = CLAUDE_MAIN_OFF;
  await resumer.reconcileProviders();
  await resumer.reconcileProviders();
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["c1"],
  );
  selection = DEFAULT_PROVIDER_SETTINGS;
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["c1"],
  );
  assert.deepEqual(await recorded(), [
    "m1 canceled/provider_off",
    "m2 canceled/provider_off",
    "c1 continued",
  ]);
});

test("turning a provider back on restores nothing; its next limit stop is scheduled", async () => {
  let selection = CLAUDE_MAIN_OFF;
  const { api, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  selection = DEFAULT_PROVIDER_SETTINGS;
  await resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  assert.equal((await store.list())[0]?.agentId, "m1");
});

test("a reservation whose provider no longer runs a supported CLI is canceled at its time", async () => {
  const { raw, api, sent, resumer } = await setup({ r1: { provider: "codex-reserve" } });
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  const config = raw.config.get;
  raw.config.get = async () => {
    const current = await config();
    return {
      ...current,
      config: {
        ...current.config,
        providers: { ...current.config.providers, "codex-reserve": { extends: "pi" } },
      },
    } as Awaited<ReturnType<typeof config>>;
  };
  advance(24 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["r1 canceled/unsupported_cli"]);
});

test("saving with a provider turned off cancels its reservations", async () => {
  let selection = LOCAL_PROVIDERS;
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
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
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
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
  const { api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" }, c1: { provider: "claude" } },
    { readSettings: async () => selection },
  );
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
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["m1"],
  );
});

test("the provider's switch is checked again if it changes while the due agent is loaded", async () => {
  let selection = LOCAL_PROVIDERS;
  const { raw, api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  const originalRef = raw.agents.ref;
  raw.agents.ref = (id) => {
    const handle = originalRef(id);
    return Object.assign(handle, {
      refresh: async () => {
        selection = CLAUDE_MAIN_OFF;
        return {
          agent: {
            id,
            provider: "claude-main",
            status: "idle",
            lastUserMessageAt: "2026-10-06T02:00:00.000Z",
            pendingPermissions: [],
          },
          project: null,
        };
      },
    });
  };
  advance(3 * 60 * MINUTE + 2 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
});

test("a provider built on Claude inherits its CLI home unless it overrides it", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      claudeAliasEnv: {},
      usage: [
        {
          providerId: "claude",
          displayName: `Claude (${MAIN_EMAIL})`,
          windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
        },
      ],
    },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed("Usage limit reached")), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T04:00:00.000Z");
});

test("a provider's own CLI home takes precedence over the base home", async () => {
  const { api, resumer } = await setup(
    { m1: { provider: "claude-main" } },
    {
      readSettings: async () => LOCAL_PROVIDERS,
      claudeAliasEnv: { CLAUDE_CONFIG_DIR: join(dir, "claude-sub") },
      usage: [
        {
          providerId: "claude",
          displayName: `Claude (${MAIN_EMAIL})`,
          windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:00:00.000Z" }],
        },
        {
          providerId: "claude",
          displayName: `Claude (${SUB_EMAIL})`,
          windows: [{ id: "five_hour", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" }],
        },
      ],
    },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed("Usage limit reached")), api);
  assert.equal((await store.list())[0]?.resetAt, "2026-10-06T04:30:00.000Z");
});

for (const provider of ["antigravity", "better-paseo-antigravity"]) {
  test(`${provider} 5h limit: schedules reset + 2 minutes and continues the same agent`, async () => {
    const { api, sent, resumer } = await setup({ g1: { provider } });
    await resumer.onTurnEnded(turnEnded("g1", provider, failed(ANTIGRAVITY_LIMIT)), api);
    const [job] = await store.list();
    assert.equal(job?.provider, provider);
    assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
    assert.equal(job?.resetAt, "2026-10-06T05:00:00.000Z");

    advance(2 * 60 * MINUTE);
    await resumer.tick();
    assert.deepEqual(sent, []);

    advance(2 * MINUTE);
    await resumer.tick();
    assert.deepEqual(sent, [{ agentId: "g1", text: DEFAULT_CONTINUE_PROMPT }]);
  });
}

for (const key of ["GEMINI_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GEMINI_BASE_URL"]) {
  test(`better-paseo-antigravity excludes the ${key} API route`, async () => {
    const provider = "better-paseo-antigravity";
    const { api, resumer } = await setup(
      { g1: { provider } },
      { readSubscription: createSubscriptionReader() },
    );
    const env = { GEMINI_API_KEY: "", AGY_ADC_AUTH: "", GOOGLE_GEMINI_BASE_URL: "" };
    const session = { agentId: "g1", provider, purpose: "interactive" as const };
    resumer.rememberSession({ ...session, env });
    await resumer.onTurnEnded(turnEnded("g1", provider, failed(ANTIGRAVITY_LIMIT)), api);
    assert.equal((await store.list())[0]?.state, "pending");

    resumer.rememberSession({ ...session, env: { ...env, [key]: "fixture" } });
    await resumer.onTurnEnded(turnEnded("g1", provider, failed(ANTIGRAVITY_LIMIT)), api);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await recorded(), ["g1 canceled/api_route"]);
  });
}

test("Antigravity limit without a reset in the notice retries the continue in 15 minutes", async () => {
  const usage = [
    {
      providerId: "antigravity",
      displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
      windows: [
        { id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T04:30:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup({ g1: { provider: "antigravity" } }, { usage });
  await resumer.onTurnEnded(
    turnEnded("g1", "antigravity", failed("RESOURCE_EXHAUSTED: Quota exceeded")),
    api,
  );
  const [job] = await store.list();
  assert.equal(job?.resetAt, null);
  assert.equal(job?.dueAt, "2026-10-06T03:15:00.000Z");
  assert.equal(job?.retries, 1);
});

test("Antigravity continues at the notice's reset without spawning agy", async () => {
  let spawns = 0;
  const readSubscription = createSubscriptionReader({
    run: async () => {
      spawns++;
      throw new Error("must not spawn agy");
    },
  });
  const { api, sent, resumer } = await setup(
    { g1: { provider: "antigravity" } },
    { readSubscription },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T05:02:00.000Z");
  assert.equal(job?.waiting, undefined);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "g1", text: DEFAULT_CONTINUE_PROMPT }]);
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
const ACP_LIMIT =
  "\n\u26a0 agent executor error: generating and executing: Error 429, Message: Individual quota reached. Resets in 2h., Status: RESOURCE_EXHAUSTED, Details: []\n";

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
      g3: {
        provider: "antigravity",
        status: "error",
        lastError: ANTIGRAVITY_LIMIT,
        updatedAt: recent,
      },
      c1: { provider: "codex", status: "idle", updatedAt: recent },
    },
    {
      timelines: {
        g1: [
          { type: "user_message", text: "Work on the task." },
          { type: "assistant_message", text: ACP_LIMIT },
        ],
        g2: answered,
      },
    },
  );
  const jobs = await store.list();
  assert.deepEqual(jobs.map((job) => job.agentId).sort(), ["g1", "g3"]);
  assert.equal(jobs.find((job) => job.agentId === "g1")?.dueAt, "2026-10-06T05:07:00.000Z");
  assert.deepEqual(
    [...new Set(timelineReads.map((read) => read.agentId))].sort(),
    ["g1", "g2"],
    "Codex idle timelines are not read",
  );
});

test("startup scan reads an idle agent's closing message only where a limited turn ends as completed", async () => {
  clock = new Date("2026-10-06T03:10:00.000Z");
  const providers = [
    "claude",
    "claude-sub",
    "codex",
    "codex-reserve",
    "antigravity",
    "antigravity-fast",
    "opencode",
  ];
  const { timelineReads } = await setup(
    Object.fromEntries(
      providers.map((provider) => [
        provider,
        { provider, status: "idle" as const, updatedAt: "2026-10-06T03:05:00.000Z" },
      ]),
    ),
  );
  assert.deepEqual([...new Set(timelineReads.map((read) => read.agentId))].sort(), [
    "antigravity",
    "antigravity-fast",
    "claude",
    "claude-sub",
  ]);
});

// COMPAT(antigravityModelSuffix): added in v0.17.0, remove once floor >= v0.17.0 and no reservation saved on 0.16 remains.
test("an Antigravity reservation made before Paseo 0.17 split its model still continues, unless the model changed", async () => {
  const split = {
    model: "gemini-4-carbon-high",
    runtimeInfo: {
      provider: "antigravity",
      sessionId: "s1",
      model: "gemini-4-carbon",
      thinkingOptionId: "high",
    },
  } as Partial<PaseoAgent>;
  for (const [name, latest, expected] of [
    ["same model", split, { result: "sent" }],
    [
      "changed between the checks",
      { ...split, runtimeInfo: { ...split.runtimeInfo!, thinkingOptionId: "low" } },
      { result: "canceled", reason: "model_changed" },
    ],
  ] as const) {
    clock = START;
    await store.update("g1", () => null);
    let agents: Map<string, Partial<PaseoAgent>> | undefined;
    const readSubscription: SubscriptionReader = async () => {
      agents!.set("g1", { provider: "antigravity-fast", ...latest });
      return { auth: "subscription", status: "ready" };
    };
    const fake = await setup(
      { g1: { provider: "antigravity-fast", ...split } },
      { readSubscription },
    );
    agents = fake.agents;
    await store.update("g1", () => ({
      agentId: "g1",
      provider: "antigravity-fast",
      resetAt: null,
      dueAt: "2026-10-06T05:02:00.000Z",
      model: "gemini-4-carbon-high",
      baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0,
      state: "pending",
      enabled: true,
      retries: 0,
    }));
    const outcome = await fake.resumer.resumeNow(
      fake.api,
      "g1",
      await pinOf(store, "g1", "2026-10-06T05:02:00.000Z"),
    );
    assert.deepEqual(outcome, expected, name);
    assert.equal(fake.sent.length, expected.result === "sent" ? 1 : 0, name);
  }
});

test("an Antigravity provider can be turned off while another built on it resumes", async () => {
  const customSettings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    disabledProviders: ["antigravity"],
  };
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
  const usage: FakeOptions["usage"] = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "five_hour", label: "Session", usedPct: 10, resetsAt: "2026-10-06T08:00:00.000Z" },
        { id: "seven_day", label: "Weekly", usedPct: 90, resetsAt: "2026-10-09T00:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  assert.equal(
    (await store.list())[0]?.dueAt,
    "2026-10-06T06:02:00.000Z",
    "the notice decides the first time",
  );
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
  assert.deepEqual(sent, [{ agentId: "m1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a Codex 5-hour window still used up at send time postpones the continue to its reset", async () => {
  const usage: FakeOptions["usage"] = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T07:30:00.000Z" },
      ],
    },
  ];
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
  const usage = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 99, resetsAt: "2026-10-06T09:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("missing, unavailable and other-account usage hold the continue", async () => {
  const exhausted = [
    { id: "five_hour", label: "5-hour", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" },
  ];
  for (const [name, usage] of [
    ["no entries", []],
    [
      "unavailable",
      [
        {
          providerId: "codex",
          displayName: `Codex (${CODEX_EMAIL})`,
          status: "unavailable",
          windows: exhausted,
        },
      ],
    ],
    [
      "another account",
      [{ providerId: "codex", displayName: "Codex (opencode@example.com)", windows: exhausted }],
    ],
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
  const usage = [
    {
      providerId: "antigravity",
      displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
      windows: [
        { id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer, usageReads } = await setup(
    { g1: { provider: "antigravity" } },
    { usage },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.equal(usageReads(), 0);
});

test("a job turned off or replaced while usage is read is neither postponed nor sent", async () => {
  const usage = [
    {
      providerId: "codex",
      displayName: `Codex (${CODEX_EMAIL})`,
      windows: [
        { id: "five_hour", label: "5-hour", usedPct: 10, resetsAt: "2026-10-06T07:30:00.000Z" },
      ],
    },
  ];
  const replacement = {
    agentId: "a1",
    provider: "codex",
    resetAt: "2026-10-06T08:00:00.000Z",
    dueAt: "2026-10-06T08:02:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
    enabled: true,
    retries: 0,
  };
  for (const [name, change] of [
    [
      "turned off",
      async (resumer: ReturnType<typeof createResumer>) => {
        await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), false);
      },
    ],
    [
      "replaced",
      async () => {
        await store.update("a1", () => replacement);
      },
    ],
  ] as Array<[string, (resumer: ReturnType<typeof createResumer>) => Promise<void>]>) {
    clock = START;
    let concurrent: (() => Promise<void>) | undefined;
    const { api, sent, resumer } = await setup(
      { a1: { provider: "codex" } },
      {
        usage,
        duringListUsage: async () => {
          const run = concurrent;
          concurrent = undefined;
          await run?.();
        },
      },
    );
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

  const result = await resumer.reschedule(
    "a1",
    await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"),
    "2026-10-06T07:00:00.000Z",
  );

  assert.deepEqual(result, { changed: true, dueAt: "2026-10-06T07:00:00.000Z" });
  assert.deepEqual((await store.list())[0], {
    ...before,
    dueAt: "2026-10-06T07:00:00.000Z",
    enabled: true,
    userChosenTime: true,
  });
  assert.deepEqual(await recorded(), [], "a time change is not a result");
});

test("a rescheduled job continues once, at its new time", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule(
    "a1",
    await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"),
    "2026-10-06T05:30:00.000Z",
  );

  clock = new Date("2026-10-06T05:29:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, [], "not at the old time");

  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("rescheduling before the reset or more than a week out is refused with the reason", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = "2026-10-06T05:02:00.000Z";

  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-06T05:01:00.000Z"),
    {
      changed: false,
      reason: "too-early",
      earliest: "2026-10-06T05:02:00.000Z",
    },
  );
  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-13T04:01:00.000Z"),
    { changed: false, reason: "too-late" },
  );
  assert.equal((await store.list())[0]?.dueAt, dueAt, "a refused time leaves the job alone");

  assert.equal(
    (await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-13T04:00:00.000Z"))
      .changed,
    true,
    "7 days + 1 hour is allowed",
  );
});

test("without a known reset, the earliest new time is a minute from now", async () => {
  const { resumer } = await setup({});
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: true,
    retries: 0,
  }));

  assert.deepEqual(
    await resumer.reschedule(
      "a1",
      await pinOf(store, "a1", "2026-10-06T03:15:00.000Z"),
      "2026-10-06T03:00:30.000Z",
    ),
    {
      changed: false,
      reason: "too-early",
      earliest: "2026-10-06T03:01:00.000Z",
    },
  );
  assert.equal(
    (
      await resumer.reschedule(
        "a1",
        await pinOf(store, "a1", "2026-10-06T03:15:00.000Z"),
        "2026-10-06T03:01:00.000Z",
      )
    ).changed,
    true,
  );
});

test("a reset with seconds is refused before its first whole minute and accepted at it", async () => {
  const { resumer } = await setup({});
  const dueAt = "2026-10-06T03:07:27.000Z";
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: "2026-10-06T03:05:27.000Z",
    dueAt,
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: true,
    retries: 0,
  }));

  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-06T03:07:00.000Z"),
    {
      changed: false,
      reason: "too-early",
      earliest: "2026-10-06T03:08:00.000Z",
    },
  );
  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", dueAt), "2026-10-06T03:08:00.000Z"),
    {
      changed: true,
      dueAt: "2026-10-06T03:08:00.000Z",
    },
  );
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T03:08:00.000Z");
});

test("rescheduling a job that moved, ran, or is being sent reports why nothing changed", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const shown = "2026-10-06T05:02:00.000Z";
  const plusTen = "2026-10-06T05:12:00.000Z";

  assert.equal(
    (await resumer.reschedule("a1", await pinOf(store, "a1", shown), plusTen)).changed,
    true,
  );
  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", shown), plusTen),
    { changed: false, reason: "changed" },
    "a second +10m from the same screen",
  );
  assert.deepEqual(
    await resumer.reschedule("missing", await pinOf(store, "missing", shown), plusTen),
    { changed: false, reason: "changed" },
  );

  await store.update("a1", edited({ state: "sending" }));
  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", plusTen), "2026-10-06T05:22:00.000Z"),
    { changed: false, reason: "sending" },
  );

  await store.update("a1", edited({ state: "sent" }));
  assert.deepEqual(
    await resumer.reschedule("a1", await pinOf(store, "a1", plusTen), "2026-10-06T05:22:00.000Z"),
    { changed: false, reason: "changed" },
  );
});

test("after rescheduling, the toggle follows the new time", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.reschedule(
    "a1",
    await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"),
    "2026-10-06T05:30:00.000Z",
  );

  assert.deepEqual(
    await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:02:00.000Z"), false),
    { changed: false },
    "old time",
  );
  assert.deepEqual(
    await resumer.setEnabled("a1", await pinOf(store, "a1", "2026-10-06T05:30:00.000Z"), false),
    { changed: true },
  );

  clock = new Date("2026-10-06T05:30:00.000Z");
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("turning all off or on changes only the pending jobs the screen showed", async () => {
  const { api, resumer } = await setup({
    a1: { provider: "codex" },
    a2: { provider: "codex" },
    a3: { provider: "codex" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  const shown = (await resumer.listScheduled(api)).map(({ agentId, id, dueAt }) => ({
    agentId,
    id,
    dueAt,
  }));
  await store.update("a2", edited({ state: "sending" }));
  await resumer.onTurnEnded(turnEnded("a3", "codex", failed(CODEX_LIMIT)), api);

  assert.equal(await resumer.setAllEnabled(false, shown), 1);
  const enabled = async () =>
    Object.fromEntries((await store.list()).map((job) => [job.agentId, job.enabled]));
  assert.deepEqual(
    await enabled(),
    { a1: false, a2: true, a3: true },
    "a sending job and one scheduled after the screen loaded stay on",
  );

  assert.equal(await resumer.setAllEnabled(true, shown), 1);
  assert.deepEqual(await enabled(), { a1: true, a2: true, a3: true });
});

test("a usage lookup failure never authorizes an automatic continue", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      duringListUsage: async () => {
        throw new Error("usage service offline");
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("API auth never schedules even an explicit provider limit code", async () => {
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({ auth: "api", status: "unknown" }),
    },
  );
  await resumer.onTurnEnded(
    turnEnded("a1", "codex", {
      kind: "failed",
      error: { code: "usage_limit_reached", message: CODEX_LIMIT },
    }),
    api,
  );
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), [], "nothing was reserved");
});

test("a reservation whose agent moves to API billing is recorded once, at a stop or at its time", async () => {
  let auth: SubscriptionCheck["auth"] = "subscription";
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex", title: "Fix login" }, a2: { provider: "codex" } },
    {
      readSubscription: async () =>
        auth === "api"
          ? { auth, status: "unknown" }
          : { auth, status: "ready", identity: "account-model" },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  auth = "api";
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/api_route", "a2 canceled/api_route"]);
  assert.equal(
    (await history.list())[1]?.title,
    "Fix login",
    "a stop that loaded the agent keeps its title",
  );
});

test("a due-time attempt that finds API billing leaves a reservation moved meanwhile for its new time", async () => {
  let auth: SubscriptionCheck["auth"] = "subscription";
  let move = false;
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (move) {
          move = false;
          await resumer.reschedule("a1", await pinOf(store, "a1"), "2026-10-06T07:00:00.000Z");
        }
        return auth === "api"
          ? { auth, status: "unknown" }
          : { auth, status: "ready", identity: "account-model" };
      },
    },
  );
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
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account-model",
      }),
    },
  );
  const stop = () =>
    resumer.onTurnEnded(
      turnEnded(
        "a1",
        "codex",
        failed(
          "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
        ),
      ),
      api,
    );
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
  assert.deepEqual(await recorded(), [
    "a1 continued",
    "a1 continued",
    "a1 continued",
    "a1 gave_up/retries",
  ]);
});

test("the 24th automatic continue that hits a limit again gives up and is recorded", async () => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T02:50:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 23,
    state: "sent",
    enabled: true,
    retries: 0,
  }));
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 gave_up/attempts"]);
});

for (const [bound, counts] of [
  ["retries", { attempts: 3, retries: 3 }],
  ["attempts", { attempts: 23, retries: 0 }],
] as const) {
  for (const foundBy of ["turn", "scan"] as const) {
    test(`a stop given up at the ${bound} bound by a ${foundBy} is not reserved again until a later prompt`, async () => {
      const ready: SubscriptionCheck = {
        auth: "subscription",
        status: "ready",
        identity: "account-model",
      };
      const world = await setup(
        { a1: { provider: "codex" } },
        { readSubscription: async () => ready },
      );
      const continued = "2026-10-06T02:58:00.000Z";
      const stopped = {
        provider: "codex",
        status: "error" as const,
        lastError: OUT_OF_CREDITS,
        lastUserMessageAt: continued,
        updatedAt: START.toISOString(),
        workspaceId: "w1",
      };
      await store.update("a1", () => ({
        agentId: "a1",
        provider: "codex",
        resetAt: null,
        dueAt: "2026-10-06T02:50:00.000Z",
        baseline: "2026-10-06T02:00:00.000Z",
        ...counts,
        state: "sent",
        enabled: true,
      }));
      world.agents.set("a1", stopped);
      const { asked, restart } = restarts(world);
      if (foundBy === "turn")
        await world.resumer.onTurnEnded(
          turnEnded("a1", "codex", failed(OUT_OF_CREDITS)),
          world.api,
        );
      else await restart();
      assert.deepEqual(await recorded(), [`a1 gave_up/${bound}`]);

      asked.length = 0;
      advance(MINUTE);
      world.agents.set("a1", { ...stopped, updatedAt: clock.toISOString() });
      world.agents.set("missed", { ...stopped, updatedAt: clock.toISOString() });
      await restart();
      const resumer = await restart();
      await resumer.scanIfAttached();
      assert.deepEqual(
        (await resumer.listScheduled(world.api)).map((job) => job.agentId),
        ["missed"],
      );
      assert.deepEqual(asked, ["missed"], "no account is read for a stop that is not reserved");
      advance(60 * MINUTE);
      await resumer.tick();
      assert.deepEqual(
        world.sent.map((message) => message.agentId),
        ["missed"],
      );

      const prompted = clock.toISOString();
      advance(MINUTE);
      world.agents.set("a1", {
        ...stopped,
        lastUserMessageAt: prompted,
        updatedAt: clock.toISOString(),
      });
      await restart();
      const job = (await store.list()).find((row) => row.agentId === "a1");
      assert.deepEqual(
        [job?.enabled, job?.attempts, job?.retries, job?.baseline],
        [true, 0, 1, prompted],
      );
    });
  }
}

test("a stop missed after a prompt sent while the plugin was giving up is recovered", async () => {
  let prompted = "";
  const world = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (!prompted) {
          advance(1000);
          prompted = clock.toISOString();
          advance(1000);
        }
        return { auth: "subscription", status: "ready", identity: "account-model" };
      },
    },
  );
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T02:50:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 3,
    retries: 3,
    state: "sent",
    enabled: true,
  }));
  await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(OUT_OF_CREDITS)), world.api);
  assert.deepEqual(await recorded(), ["a1 gave_up/retries"]);
  assert.notEqual(prompted, "");
  advance(MINUTE);
  world.agents.set("a1", {
    provider: "codex",
    status: "error",
    lastError: OUT_OF_CREDITS,
    lastUserMessageAt: prompted,
    updatedAt: clock.toISOString(),
    workspaceId: "w1",
  });
  await restarts(world).restart();
  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.baseline]),
    [["a1", prompted]],
  );
});

test("a used-up window after a retry waits for its reset and starts the retries over", async () => {
  let check: SubscriptionCheck = {
    auth: "subscription",
    status: "ready",
    identity: "account-model",
  };
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  advance(15 * MINUTE);
  await resumer.tick();
  check = {
    ...check,
    status: "limited",
    windows: [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-06T06:00:00.000Z" }],
  };
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T06:02:00.000Z");
  assert.equal(job?.retries, 0);
  assert.equal(sent.length, 1);
});

test("a notice schedules its reset despite unknown auth, but cannot authorize delivery", async () => {
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => unknownCheck() },
  );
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
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  advance(3 * 60 * MINUTE);
  check = { auth: "subscription", status: "ready", identity: "account-model" };
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a reservation saved by v1.2.0 continues after upgrading once its account is verified ready", async () => {
  const legacy = {
    agentId: "a1",
    provider: "codex",
    resetAt: "2026-10-06T02:50:00.000Z",
    dueAt: "2026-10-06T02:52:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending",
    enabled: true,
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  const { resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account-model",
      }),
    },
  );
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a credits notice waits for the used-up window to reset, not for credits", async () => {
  let check: SubscriptionCheck = {
    auth: "subscription",
    status: "limited",
    identity: "workspace-model",
    windows: [{ id: "primary_window", usedPct: 100, resetAt: "2026-10-06T04:00:00Z" }],
  };
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(
    turnEnded(
      "a1",
      "codex",
      failed(
        "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
      ),
    ),
    api,
  );
  const [job] = await store.list();
  assert.equal(job?.dueAt, "2026-10-06T04:02:00.000Z");
  assert.equal(job?.waiting, undefined);
  clock = new Date("2026-10-06T04:02:00Z");
  check = {
    ...check,
    status: "ready",
    windows: [{ id: "primary_window", usedPct: 0, resetAt: "2026-10-06T09:00:00Z" }],
  };
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
});

test("a job saved while waiting for credits loads as waiting for usage", async () => {
  const saved = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: true,
    reason: "credits",
    waiting: "credits",
    renewable: false,
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [saved] }));
  const [job] = await store.list();
  assert.equal(job?.waiting, "usage");
  assert.equal(job?.retries, 0);
});

test("changing workspace or model identity cancels a pending reservation", async () => {
  let identity = "original-workspace-model";
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ({ auth: "subscription", status: "ready", identity }),
    },
  );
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
    const { api, resumer, sent, agents } = await setup({
      a1: { provider: "codex", model: "gpt-a" },
    });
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
  const { raw, api, resumer } = await setup({
    a1: { provider: "codex" },
    a2: { provider: "codex" },
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);
  overrideSend(raw, async () => {
    throw new Error("socket closed");
  });

  assert.deepEqual(
    await resumer.resumeNow(api, "a2", await pinOf(store, "a2", "2026-10-06T05:02:00.000Z")),
    { result: "send_failed" },
  );
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a2 send_failed (manual)", "a1 send_failed"]);
});

test("a restart drops a continue left mid-send and records it once", async () => {
  await store.update("a1", () => ({
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T02:50:00.000Z",
    baseline: null,
    attempts: 0,
    state: "sending",
    enabled: true,
    retries: 0,
  }));
  const resumer = createResumer({ store, history, now: () => clock });
  await resumer.recover();
  await resumer.recover();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 interrupted"]);
});

const cutOff = (agentId: string, claimId = `${agentId}-claim`) => ({
  id: `${agentId}-cut`,
  claimId,
  agentId,
  provider: "codex",
  resetAt: null,
  dueAt: "2026-10-06T02:50:00.000Z",
  baseline: "2026-10-06T02:00:00.000Z",
  attempts: 0,
  state: "sending" as const,
  enabled: true,
  retries: 0,
});
const stoppedAgain = {
  provider: "codex",
  status: "error" as const,
  lastError: CODEX_LIMIT,
  updatedAt: "2026-10-06T03:00:00.000Z",
};

test("the first connection and a rescan look for missed stops only after the sends a crash cut off are dropped", async () => {
  await store.update("a1", () => cutOff("a1"));
  await store.update("a2", () => cutOff("a2"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let lists = 0;
  const slow: JobStore = {
    list: () => {
      lists += 1;
      return store.list();
    },
    row: store.row,
    update: async (...change) => {
      await gate;
      return store.update(...change);
    },
  };
  const { api, sent, listCalls, readSubscription } = fakePaseo(
    new Map([
      ["a1", stoppedAgain],
      ["a2", stoppedAgain],
    ]),
  );
  const resumer = createResumer({ store: slow, history, now: () => clock, readSubscription });
  void resumer.recover();
  const connected = resumer.attach(api),
    rescanned = resumer.scanIfAttached();
  await resumer.attach(api);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(listCalls.length, 0);
  assert.equal(lists, 1, "the cut-off sends are looked for once");
  release();
  await Promise.all([connected, rescanned]);
  assert.equal(listCalls.length, 2);
  assert.deepEqual(await recorded(), ["a1 interrupted", "a2 interrupted"]);
  assert.deepEqual(
    (await store.list()).map((job) => `${job.agentId} ${job.state} ${job.dueAt}`).sort(),
    [`a1 pending ${CODEX_DUE}`, `a2 pending ${CODEX_DUE}`],
  );
  assert.deepEqual(sent, []);
});

test("a connection drops the sends a crash cut off even when nothing did before it", async () => {
  await store.update("a1", () => cutOff("a1"));
  await setup({ a1: stoppedAgain });
  assert.deepEqual(await recorded(), ["a1 interrupted"]);
  assert.deepEqual(
    (await store.list()).map((job) => job.state),
    ["pending"],
  );
});

test("a cut-off send that cannot be dropped is reported once, never sent, and holds up no other agent", async () => {
  await store.update("a1", () => cutOff("a1"));
  const stuck: JobStore = {
    list: store.list,
    row: store.row,
    update: (agentId, change) =>
      agentId === "a1"
        ? Promise.reject(new Error("EACCES: jobs.json"))
        : store.update(agentId, change),
  };
  const { api, sent, readSubscription } = fakePaseo(
    new Map([
      ["a1", stoppedAgain],
      ["a2", stoppedAgain],
    ]),
  );
  const resumer = createResumer({ store: stuck, history, now: () => clock, readSubscription });
  const { errors } = await capturingConsole(async () => {
    await resumer.recover();
    await resumer.attach(api);
    await resumer.recover();
    await resumer.tick();
  });
  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0]!.join(" "), /could not drop interrupted continues.*EACCES/);
  assert.deepEqual(
    (await store.list()).map((job) => `${job.agentId} ${job.state}`),
    ["a1 sending", "a2 pending"],
  );
  assert.deepEqual(sent, []);
});

test("a restart leaves a send that replaced the one it found", async () => {
  await store.update("a1", () => cutOff("a1"));
  const raced: JobStore = {
    ...store,
    list: async () => {
      const found = await store.list();
      await store.update("a1", () => ({ ...cutOff("a1"), id: "a1-next", claimId: "live" }));
      return found;
    },
  };
  await createResumer({ store: raced, history, now: () => clock }).recover();
  assert.deepEqual(
    (await store.list()).map((job) => `${job.id} ${job.state}`),
    ["a1-next sending"],
  );
  assert.deepEqual(await recorded(), []);
});

test("a stop seen while each read of the job file is refused once gets its one reservation and costs no other", async (t) => {
  const { api, resumer } = await setup({ a1: { provider: "codex" } });
  await store.update("other", () => ({ ...cutOff("other"), state: "pending" as const }));
  const read = disk.readFile;
  let refused = 0,
    refuse = true;
  const reads = t.mock.method(disk, "readFile", (...args: Parameters<typeof read>) => {
    if (args[0] !== join(dir, "jobs.json")) return read(...args);
    refuse = !refuse;
    if (refuse) return read(...args);
    refused += 1;
    return Promise.reject(Object.assign(new Error("EBUSY: jobs.json"), { code: "EBUSY" }));
  });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  reads.mock.restore();
  assert.ok(refused >= 2, "the look at the reservation and the change were both refused");
  assert.deepEqual(
    (await store.list()).map((job) => `${job.agentId} ${job.state}`),
    ["other pending", "a1 pending"],
  );
});

test("a continue that cannot be claimed is not sent", async () => {
  await store.update("a1", () => ({
    ...cutOff("a1"),
    state: "pending" as const,
    dueAt: clock.toISOString(),
  }));
  const { api, sent, readSubscription } = fakePaseo(new Map([["a1", { provider: "codex" }]]));
  const resumer = createResumer({
    store: { ...store, update: () => Promise.reject(new Error("EBUSY: jobs.json")) },
    history,
    now: () => clock,
    readSubscription,
  });
  const { errors } = await capturingConsole(() => resumer.attach(api));
  assert.match(errors.at(-1)!.join(" "), /resume check failed for a1.*EBUSY/);
  assert.deepEqual(sent, []);
  assert.deepEqual(
    (await store.list()).map((job) => job.state),
    ["pending"],
  );
});

test("a first connection that cannot read the reservations is logged, and a later check sends what is due", async () => {
  await store.update("a1", () => ({
    ...cutOff("a1"),
    state: "pending" as const,
    dueAt: clock.toISOString(),
  }));
  let broken = true;
  const flaky: JobStore = {
    ...store,
    list: () => (broken ? Promise.reject(new Error("EACCES: jobs.json")) : store.list()),
  };
  const { api, sent, readSubscription } = fakePaseo(new Map([["a1", { provider: "codex" }]]));
  const resumer = createResumer({ store: flaky, history, now: () => clock, readSubscription });
  const { errors } = await capturingConsole(() => resumer.attach(api));
  assert.match(errors.at(-1)!.join(" "), /due checks failed.*EACCES/);
  assert.deepEqual(sent, []);
  broken = false;
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("a continue whose result cannot be stored is not sent again", async () => {
  await store.update("a1", () => ({
    ...cutOff("a1"),
    state: "pending" as const,
    dueAt: clock.toISOString(),
  }));
  const fake = fakePaseo(new Map([["a1", { provider: "codex" }]]));
  const afterSend: JobStore = {
    ...store,
    update: (...change) =>
      fake.sent.length ? Promise.reject(new Error("EACCES: jobs.json")) : store.update(...change),
  };
  const resumer = createResumer({
    store: afterSend,
    history,
    now: () => clock,
    readSubscription: fake.readSubscription,
  });
  const { errors } = await capturingConsole(async () => {
    await resumer.attach(fake.api);
    await resumer.tick();
  });
  assert.equal(fake.sent.length, 1);
  assert.match(
    errors.map((line) => line.join(" ")).join("\n"),
    /resume check failed for a1.*EACCES/,
  );
  assert.deepEqual(
    (await store.list()).map((job) => job.state),
    ["sending"],
  );
  assert.deepEqual(await recorded(), []);
});

test("a switch clean-up that fails at the first connection stops neither the other one nor the scan", async () => {
  const pending = {
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
    enabled: true,
    retries: 0,
  };
  for (const [broken, left, reported] of [
    ["off", ["a1", "off"], /provider clean-up failed.*EACCES/],
    ["overload", ["a1", "overload"], /overload clean-up failed.*EACCES/],
  ] as const) {
    await store.update("off", () => ({ ...pending, agentId: "off", provider: "claude" }));
    await store.update("overload", () => ({
      ...pending,
      agentId: "overload",
      provider: "codex",
      kind: "overload",
      overloadStep: 1,
    }));
    await store.update("a1", () => null);
    const failing: JobStore = {
      list: store.list,
      row: store.row,
      update: (agentId, change) =>
        agentId === broken
          ? Promise.reject(new Error("EACCES: jobs.json"))
          : store.update(agentId, change),
    };
    const { api, readSubscription } = fakePaseo(new Map([["a1", stoppedAgain]]));
    const resumer = createResumer({
      store: failing,
      history,
      now: () => clock,
      readSubscription,
      readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude"] }),
      readResumeSettings: async () => DEFAULT_RESUME_SETTINGS,
    });
    const { errors } = await capturingConsole(() => resumer.attach(api));
    assert.equal(errors.length, 1, JSON.stringify(errors));
    assert.match(errors[0]!.join(" "), reported);
    assert.deepEqual((await store.list()).map((job) => job.agentId).sort(), left, broken);
  }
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
  assert.deepEqual(
    rows.map(({ agentId, title, workspaceId }) => ({ agentId, title, workspaceId })),
    [
      { agentId: "a2", title: "New name", workspaceId: "w2" },
      { agentId: "a1", title: "Fix login", workspaceId: null },
    ],
  );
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

  agents.set("a1", {
    provider: "codex-reserve",
    title: "Fix login",
    workspaceId: "w1",
    lastUserMessageAt: "2026-10-06T03:30:00.000Z",
  });
  await resumer.onTurnStarted({ id: "a1", provider: "codex-reserve" }, api);
  const [row] = await resumer.listHistory(api);
  assert.equal(row?.provider, "codex-reserve");
  assert.equal(row?.providerLabel, "Codex Reserve");
  assert.equal("providerLabel" in (await history.list())[0]!, false, "the label is not stored");
});

test("a history that cannot be written never stops a continue", async () => {
  const map = new Map(Object.entries({ a1: { provider: "codex" } as Partial<PaseoAgent> }));
  const fake = fakePaseo(map);
  const resumer = createResumer({
    store,
    now: () => clock,
    readSubscription: fake.readSubscription,
    history: {
      list: async () => [],
      append: async () => {
        throw new Error("disk full");
      },
    },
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
  await signIn(home, "auth.json", {
    auth_mode: "chatgpt",
    tokens: { access_token: "private-access-token", account_id: "business-workspace" },
  });
  let available = false;
  const readSubscription = createSubscriptionReader({
    codex: async () => ({
      account: { account: { type: "chatgpt" } },
      config: { config: { model_provider: "openai" } },
      authStatus: { authMethod: "chatgpt" },
    }),
    fetch: async () =>
      new Response(
        JSON.stringify({
          account_id: "business-workspace",
          rate_limit_reached_type: { type: "workspace_member_credits_depleted" },
          spend_control: { reached: false },
          credits: { has_credits: false },
          rate_limit: { primary_window: { used_percent: 100, reset_at: 1792160062 } },
          model_usage: {
            "gpt-6-astra": {
              available,
              available_at: "2026-10-06T04:00:22Z",
              credits_would_enable: true,
            },
          },
        }),
      ),
  });
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex", model: "gpt-6-astra" } },
    { readSubscription },
  );
  resumer.rememberSession({
    agentId: "a1",
    provider: "codex",
    purpose: "interactive",
    env: { CODEX_HOME: home },
  });
  await resumer.onTurnEnded(
    turnEnded(
      "a1",
      "codex",
      failed(
        "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
      ),
    ),
    api,
  );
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
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () =>
        auth === "api"
          ? { auth, status: "unknown" }
          : { auth, status: "ready", identity: "account-model" },
    },
  );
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
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSettings: async () => {
        const run = duringSettings;
        duringSettings = undefined;
        await run?.();
        return DEFAULT_PROVIDER_SETTINGS;
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const dueAt = (await store.list())[0]!.dueAt;
  await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), false);
  advance(3 * 60 * MINUTE);
  duringSettings = async () => {
    await resumer.setEnabled("a1", await pinOf(store, "a1", dueAt), true);
  };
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
  const saved = JSON.parse(await readFile(join(dir, "history.json"), "utf8")) as {
    entries: Array<Record<string, unknown>>;
  };
  assert.deepEqual(Object.keys(saved.entries[0]!).sort(), [
    "agentId",
    "at",
    "id",
    "outcome",
    "provider",
    "reason",
    "title",
  ]);
  assert.equal(saved.entries[0]!.reason, "agent_busy");
});

const CODEX_DUE = "2026-10-06T05:02:00.000Z";
const ready: SubscriptionCheck = {
  auth: "subscription",
  status: "ready",
  identity: "account-model",
};

test("Resume now sends before the notice's reset once the account's usage is ready", async () => {
  for (const [provider, stop, timeline, dueAt] of [
    ["codex", failed(CODEX_LIMIT), undefined, CODEX_DUE],
    ["claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT), "2026-10-06T06:02:00.000Z"],
  ] as Array<[string, PluginTurnOutcome, AgentTimelineItem[] | undefined, string]>) {
    clock = START;
    const { api, sent, resumer } = await setup(
      { a1: { provider, title: "Fix login" } },
      { readSubscription: async () => ready },
    );
    await resumer.onTurnEnded(turnEnded("a1", provider, stop, timeline), api);
    assert.equal((await store.list())[0]?.dueAt, dueAt, provider);

    assert.deepEqual(
      await resumer.resumeNow(api, "a1", await pinOf(store, "a1", dueAt)),
      { result: "sent" },
      provider,
    );
    assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }], provider);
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
    const usage: FakeOptions["usage"] = [
      {
        providerId: "codex",
        displayName: `Codex (${CODEX_EMAIL})`,
        windows: [{ id: "five_hour", label: "5-hour", usedPct: 100, resetsAt }],
      },
    ];
    const { api, sent, resumer } = await setup({ a1: { provider: "codex" } }, { usage });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    await resumer.setEnabled("a1", await pinOf(store, "a1", CODEX_DUE), false);
    const before = (await store.list())[0];

    assert.deepEqual(
      await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)),
      { result: "used_up", until },
      name,
    );
    assert.deepEqual(sent, [], name);
    assert.deepEqual((await store.list())[0], before, `${name}: time, switch and reset unchanged`);
    assert.deepEqual(await recorded(), [], `${name}: a hold is not a result`);
    await store.update("a1", () => null);
  }
});

test("Resume now is held without changes when the account or its usage cannot be verified", async () => {
  let check: SubscriptionCheck = ready;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = (await store.list())[0];

  check = unknownCheck();
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "unverified",
    waiting: "auth",
  });
  check = { auth: "subscription", status: "unknown", identity: "account-model" };
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "unverified",
    waiting: "usage",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual((await store.list())[0], before);
  assert.deepEqual(await recorded(), []);
});

test("Resume now sends a reservation that is turned off or waiting for verification", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" }, a2: { provider: "codex" } },
    { readSubscription: async () => ready },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setEnabled("a1", await pinOf(store, "a1", CODEX_DUE), false);
  await store.update("a2", () => ({
    agentId: "a2",
    provider: "codex",
    resetAt: null,
    dueAt: "2026-10-06T03:15:00.000Z",
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending",
    enabled: true,
    retries: 0,
    waiting: "usage",
  }));

  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "sent",
  });
  assert.deepEqual(
    await resumer.resumeNow(api, "a2", await pinOf(store, "a2", "2026-10-06T03:15:00.000Z")),
    { result: "sent" },
  );
  assert.deepEqual(
    sent.map((message) => message.agentId),
    ["a1", "a2"],
  );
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
    const { api, sent, resumer, agents } = await setup({
      a1: { provider: "codex", model: "gpt-a" },
    });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    agents.set("a1", { provider: "codex", model: "gpt-a", ...change } as Partial<PaseoAgent>);

    assert.deepEqual(
      await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)),
      { result: "canceled", reason },
      reason,
    );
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
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "busy",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
});

test("Resume now cancels on API billing or a changed account", async () => {
  let check: SubscriptionCheck = ready;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" }, a2: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);

  check = { auth: "api", status: "unknown" };
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "canceled",
    reason: "api_route",
  });
  check = { ...ready, identity: "another-account-model" };
  assert.deepEqual(await resumer.resumeNow(api, "a2", await pinOf(store, "a2", CODEX_DUE)), {
    result: "canceled",
    reason: "account_changed",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), [
    "a1 canceled/api_route (manual)",
    "a2 canceled/account_changed (manual)",
  ]);
});

test("Resume now cancels a reservation whose provider is off or no longer runs a supported CLI", async () => {
  let selection = DEFAULT_PROVIDER_SETTINGS;
  const { raw, api, sent, resumer } = await setup(
    { m1: { provider: "claude-main" }, r1: { provider: "codex-reserve" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("m1", "claude-main", failed(CLAUDE_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("r1", "codex-reserve", failed(CODEX_LIMIT)), api);
  const m1 = (await store.list()).find((job) => job.agentId === "m1")!;
  selection = CLAUDE_MAIN_OFF;
  const config = raw.config.get;
  raw.config.get = async () => {
    const current = await config();
    return {
      ...current,
      config: {
        ...current.config,
        providers: { ...current.config.providers, "codex-reserve": { extends: "pi" } },
      },
    } as Awaited<ReturnType<typeof config>>;
  };

  assert.deepEqual(await resumer.resumeNow(api, "m1", await pinOf(store, "m1", m1.dueAt)), {
    result: "canceled",
    reason: "provider_off",
  });
  assert.deepEqual(await resumer.resumeNow(api, "r1", await pinOf(store, "r1", CODEX_DUE)), {
    result: "canceled",
    reason: "unsupported_cli",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), [
    "m1 canceled/provider_off (manual)",
    "r1 canceled/unsupported_cli (manual)",
  ]);
});

test("Resume now reports a reservation that moved, is gone, or is being sent", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  assert.deepEqual(
    await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)),
    { result: "changed" },
    "nothing reserved",
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(
    await resumer.resumeNow(api, "a1", await pinOf(store, "a1", "2026-10-06T05:12:00.000Z")),
    { result: "changed" },
    "another time",
  );
  await store.update("a1", edited({ state: "sending" }));
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "sending",
  });
  await store.update("a1", edited({ state: "sent" }));
  assert.deepEqual(
    await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)),
    { result: "changed" },
    "already sent",
  );
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), []);
});

test("Resume now does nothing while settings cannot be read", async () => {
  let selection: ProviderSettings | null = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  selection = null;
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "unavailable",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
});

test("a tick and Resume now on the same reservation send one continue", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  let bothReading!: () => void;
  const reading = new Promise<void>((resolve) => {
    bothReading = resolve;
  });
  let holdReads = false;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (holdReads && ++reads === 2) bothReading();
        if (holdReads) await gate;
        return ready;
      },
    },
  );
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

test(
  "Resume now that loses to a tick reports the continue as sending, or changed once it was sent",
  { timeout: 10_000 },
  async () => {
    for (const [name, expected] of [
      ["mid-send", "sending"],
      ["already sent", "changed"],
    ] as const) {
      clock = START;
      let releaseManual!: () => void;
      const manualRead = new Promise<void>((resolve) => {
        releaseManual = resolve;
      });
      let manualApi: Paseo | null = null;
      const { raw, api, sent, resumer } = await setup(
        { a1: { provider: "codex" } },
        {
          readSubscription: async ({ paseo }) => {
            if (paseo === manualApi) await manualRead;
            return ready;
          },
        },
      );
      await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
      let releaseSend!: () => void;
      const sendGate = new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
      overrideSend(raw, async (text, original) => {
        if (name === "mid-send") await sendGate;
        return original(text);
      });
      clock = new Date(CODEX_DUE);

      const before = (await recorded()).length;
      manualApi = createPaseoBinder()(raw);
      const manual = resumer.resumeNow(manualApi, "a1", await pinOf(store, "a1", CODEX_DUE));
      const tick = resumer.tick();
      if (name === "already sent") await tick;
      else
        while ((await store.list())[0]?.state !== "sending")
          await new Promise((resolve) => setImmediate(resolve));
      releaseManual();
      assert.deepEqual(await manual, { result: expected }, name);
      releaseSend();
      await tick;

      assert.equal(sent.length, 1, name);
      assert.deepEqual(
        (await recorded()).slice(before),
        ["a1 continued"],
        `${name}: the tick's send, recorded once`,
      );
      await store.update("a1", () => null);
    }
  },
);

test("Resume now sends an Antigravity continue before the notice's reset", async () => {
  const usage = [
    {
      providerId: "antigravity",
      displayName: `Antigravity (${ANTIGRAVITY_EMAIL})`,
      windows: [
        { id: "gemini-5h", label: "Session", usedPct: 100, resetsAt: "2026-10-06T09:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer, usageReads } = await setup(
    { g1: { provider: "antigravity" } },
    { usage },
  );
  await resumer.onTurnEnded(turnEnded("g1", "antigravity", failed(ANTIGRAVITY_LIMIT)), api);
  const [job] = await store.list();
  assert.ok(Date.parse(job!.resetAt!) > clock.getTime());

  assert.deepEqual(await resumer.resumeNow(api, "g1", await pinOf(store, "g1", job!.dueAt)), {
    result: "sent",
  });
  assert.equal(sent.length, 1);
  assert.equal(usageReads(), 0);
});

test("a limit hit again after Resume now is reserved like one after an automatic continue", async () => {
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => ready },
  );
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
    const { api, sent, resumer } = await setup(
      { a1: { provider: "codex" } },
      {
        readSubscription: async () => ready,
        readResumeSettings: async () => ({ ...DEFAULT_RESUME_SETTINGS, continuePrompt: custom }),
      },
    );
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    if (manual) {
      assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
        result: "sent",
      });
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
    async () => null,
    async (): Promise<ResumeSettings> => {
      throw new Error("EACCES");
    },
  ];
  for (const readResumeSettings of unreadable) {
    clock = START;
    const { api, sent, resumer } = await setup(
      { a1: { provider: "codex" } },
      { readSubscription: async () => ready, readResumeSettings },
    );
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    clock = new Date(CODEX_DUE);
    await resumer.tick();
    assert.deepEqual(sent, [{ agentId: "a1", text: DEFAULT_CONTINUE_PROMPT }]);
    assert.equal((await store.list())[0]?.state, "sent", "no claim is left behind");
    await store.update("a1", () => null);
  }
});

test("unreadable provider switches still hold resumes while the prompt settings read fine", async () => {
  let providers: ProviderSettings | null = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ready,
      readSettings: async () => providers,
      readResumeSettings: async () => ({
        ...DEFAULT_RESUME_SETTINGS,
        continuePrompt: "Keep going.",
      }),
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  providers = null;
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "unavailable",
  });
  assert.equal((await store.list())[0]?.state, "pending");
});

const NOTE = "Run the migration tests before anything else.";
const withNote = (note: string) => continuePrompt({ custom: null, note });

test("a note follows the continue prompt once, and the sent row drops it", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => ready },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), `  ${NOTE}\n`), {
    changed: true,
  });
  assert.equal((await resumer.listScheduled(api))[0]?.note, NOTE);

  clock = new Date(CODEX_DUE);
  await resumer.tick();
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: withNote(NOTE) }]);
  const [row] = await store.list();
  assert.equal(row?.state, "sent");
  assert.equal(row?.note, undefined);
  assert.equal(
    (await readFile(join(dir, "jobs.json"), "utf8")).includes(NOTE),
    false,
    "the text is not kept once sent",
  );
});

test("Resume now sends the note and the custom prompt together", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ready,
      readResumeSettings: async () => ({
        ...DEFAULT_RESUME_SETTINGS,
        continuePrompt: "Keep going.",
      }),
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
    result: "sent",
  });
  assert.deepEqual(sent, [
    { agentId: "a1", text: continuePrompt({ custom: "Keep going.", note: NOTE }) },
  ]);
});

test("a postponed or re-planned reservation keeps its note", async () => {
  const usage: FakeOptions["usage"] = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "seven_day", label: "Weekly", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" },
      ],
    },
  ];
  const { api, sent, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.setNote("m1", await pinOf(store, "m1"), NOTE);

  clock = new Date("2026-10-06T06:02:00.000Z");
  await resumer.tick();
  const [postponed] = await store.list();
  assert.equal(postponed?.dueAt, "2026-10-09T00:02:00.000Z");
  assert.equal(postponed?.note, NOTE, "postponed");

  await resumer.onTurnEnded(
    turnEnded(
      "m1",
      "claude",
      { kind: "completed" },
      claudeNotice("You've hit your limit · resets 9pm (Asia/Seoul)"),
    ),
    api,
  );
  const [replanned] = await store.list();
  assert.notEqual(replanned?.dueAt, postponed?.dueAt);
  assert.equal(replanned?.note, NOTE, "re-planned");

  usage[0]!.windows[0]!.usedPct = 0;
  clock = new Date(replanned!.dueAt);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "m1", text: withNote(NOTE) }]);
});

test("a time the usage check postponed is the plan's, so a new stop replaces it", async () => {
  const usage: FakeOptions["usage"] = [
    {
      providerId: "claude",
      displayName: `Claude (${MAIN_EMAIL})`,
      windows: [
        { id: "seven_day", label: "Weekly", usedPct: 100, resetsAt: "2026-10-09T00:00:00.000Z" },
      ],
    },
  ];
  const { api, resumer } = await setup({ m1: { provider: "claude" } }, { usage });
  await resumer.onTurnEnded(
    turnEnded("m1", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  await resumer.reschedule(
    "m1",
    await pinOf(store, "m1", "2026-10-06T06:02:00.000Z"),
    "2026-10-06T06:30:00.000Z",
  );
  clock = new Date("2026-10-06T06:30:00.000Z");
  await resumer.tick();
  assert.equal((await store.list())[0]?.dueAt, "2026-10-09T00:02:00.000Z");
  await resumer.onTurnEnded(
    turnEnded(
      "m1",
      "claude",
      { kind: "completed" },
      claudeNotice("You've hit your limit · resets 9pm (Asia/Seoul)"),
    ),
    api,
  );
  assert.notEqual((await store.list())[0]?.dueAt, "2026-10-09T00:02:00.000Z");
});

test("a limit hit again after the note was sent makes a reservation without it", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => ready },
  );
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
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        const run = during;
        during = undefined;
        await run?.();
        return ready;
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.setNote("a1", await pinOf(store, "a1"), "An older note.");
  for (const [mode, note] of [
    ["tick", NOTE],
    ["Resume now", ""],
  ] as const) {
    clock = new Date(CODEX_DUE);
    during = async () => resumer.setNote("a1", await pinOf(store, "a1"), note);
    if (mode === "tick") await resumer.tick();
    else
      assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE)), {
        result: "sent",
      });
    assert.deepEqual(
      sent.at(-1),
      { agentId: "a1", text: note ? withNote(note) : DEFAULT_CONTINUE_PROMPT },
      mode,
    );
    await store.update("a1", edited({ state: "pending", note: "An older note." }));
  }
  assert.equal(sent.length, 2);
});

test("a note changes only the waiting reservation the screen showed, wherever it moved, and never its time or switch", async () => {
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => ready },
  );
  assert.deepEqual(
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE),
    { changed: false, reason: "changed" },
    "no reservation",
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const shown = await pinOf(store, "a1");
  await resumer.reschedule("a1", shown, "2026-10-06T05:30:00.000Z");
  assert.deepEqual(
    await resumer.setNote("a1", { id: shown.id }, "x"),
    { changed: true },
    "moved: the same reservation",
  );
  assert.deepEqual(
    await resumer.setNote("a1", { id: "another" }, NOTE),
    { changed: false, reason: "changed" },
    "replaced",
  );
  await store.update("a1", edited({ dueAt: CODEX_DUE }));

  await resumer.setEnabled("a1", await pinOf(store, "a1", CODEX_DUE), false);
  const before = (await store.list())[0]!;
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), NOTE), { changed: true });
  const after = (await store.list())[0]!;
  assert.deepEqual(
    after,
    { ...before, note: NOTE },
    "only the note changed; an off reservation stays off",
  );

  for (const blank of ["", "  \n "]) {
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
    assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), blank), {
      changed: true,
    });
    assert.equal("note" in (await store.list())[0]!, false, JSON.stringify(blank));
  }

  await store.update("a1", edited({ state: "sending" }));
  assert.deepEqual(await resumer.setNote("a1", await pinOf(store, "a1"), NOTE), {
    changed: false,
    reason: "sending",
  });
  await store.update("a1", edited({ state: "sent" }));
  assert.deepEqual(
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE),
    { changed: false, reason: "changed" },
    "sent",
  );
});

test("the log says a note changed, never what it says", async () => {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    const { api, resumer } = await setup(
      { a1: { provider: "codex" } },
      { readSubscription: async () => ready },
    );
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
  assert.equal(
    lines.some((line) => line.includes("migration")),
    false,
    lines.join("\n"),
  );
});

test("a job file without notes still loads, and a saved note survives a restart", async () => {
  const legacy = {
    agentId: "a1",
    provider: "codex",
    resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending",
  };
  await writeFile(join(dir, "jobs.json"), JSON.stringify({ version: 1, jobs: [legacy] }));
  assert.equal((await store.list())[0]?.note, undefined);

  const first = await setup({ a1: { provider: "codex" } }, { readSubscription: async () => ready });
  assert.deepEqual(await first.resumer.setNote("a1", await pinOf(store, "a1"), NOTE), {
    changed: true,
  });

  store = createJobStore(join(dir, "jobs.json"));
  const { sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => ready },
  );
  await resumer.recover();
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, [{ agentId: "a1", text: withNote(NOTE) }]);
});

test("a damaged note is dropped alone and the reservation is kept", async () => {
  const job = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: null,
    attempts: 0,
    state: "pending",
    note: "x".repeat(5000),
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({ version: 1, jobs: [job, { ...job, agentId: "a2", note: 7 }] }),
  );
  const rows = await store.list();
  assert.deepEqual(
    rows.map((row) => [row.agentId, row.note]),
    [
      ["a1", undefined],
      ["a2", undefined],
    ],
  );
});

test("a damaged waiting mark is dropped alone and the reservation stays off", async () => {
  const job = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: null,
    attempts: 0,
    state: "pending",
    enabled: false,
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({ version: 1, jobs: [{ ...job, waitingForYou: "yes", underManual: 7 }] }),
  );
  assert.deepEqual(
    (await store.list()).map((row) => [row.enabled, row.waitingForYou, row.underManual]),
    [[false, undefined, undefined]],
  );
});

test("an overload field this version cannot read degrades alone, and a damaged row costs only itself", async () => {
  const job = {
    agentId: "a1",
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: null,
    attempts: 0,
    state: "pending",
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        { ...job, kind: "outage", overloadStep: 4 },
        { ...job, agentId: "a2", kind: "overload", overloadStep: 2 },
        { ...job, agentId: "a3", attempts: "many" },
      ],
    }),
  );
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...line: unknown[]) => {
    errors.push(line);
  };
  try {
    const rows = await store.list();
    await store.list();
    assert.deepEqual(
      rows.map((row) => [row.agentId, row.kind, row.overloadStep]),
      [
        ["a1", undefined, undefined],
        ["a2", "overload", 2],
      ],
    );
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1, "a skipped row is reported once, not on every read");
});

const CAPACITY = "Selected model is at capacity. Please try a different model.";
const labs = { ...DEFAULT_RESUME_SETTINGS, overloadRetry: true };

test("Labs is off by default, on read failure, and at startup; API billing and provider off never schedule", async () => {
  for (const readResumeSettings of [
    undefined,
    async () => {
      throw Error("unreadable");
    },
  ]) {
    const { resumer, api } = await setup({ a: { provider: "codex" } }, { readResumeSettings });
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
    assert.deepEqual(await store.list(), []);
  }
  const enabled = await setup(
    { a: { provider: "codex", status: "error", lastError: CAPACITY } },
    { readResumeSettings: async () => labs },
  );
  assert.deepEqual(await store.list(), [], "startup never detects overload");
  await enabled.resumer.scan(enabled.api);
  assert.deepEqual(await store.list(), []);
  for (const options of [
    { readSubscription: async () => ({ auth: "api", status: "unknown" }) as const },
    { readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] }) },
  ]) {
    const { resumer, api } = await setup(
      { a: { provider: "codex" } },
      { ...options, readResumeSettings: async () => labs },
    );
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
    assert.deepEqual(await store.list(), []);
  }
});

test("overload reserves three stages, verifies before each send, and records one terminal give-up", async () => {
  const modes: unknown[] = [];
  const { resumer, api, sent } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => ({ ...labs, continuePrompt: "CUSTOM" }),
      readSubscription: async ({ mode }) => {
        modes.push(mode);
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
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
    assert.equal(
      sent[index]!.text,
      continuePrompt({
        kind: "overload",
        custom: "CUSTOM",
        note: index ? undefined : "Remember the edited file.",
      }),
    );
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  }
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(modes, [
    "identity",
    undefined,
    "identity",
    undefined,
    "identity",
    undefined,
    "identity",
  ]);
  const entries = await history.list();
  assert.equal(entries.filter((e) => e.outcome === "continued").length, 3);
  assert.equal(entries.filter((e) => e.reason === "overload_retries").length, 1);
  assert.ok(entries.every((e) => e.kind === "overload"));
});

test("Resume now consumes an overload stage and completion clears it; sent notes are not carried forward", async () => {
  const { resumer, api, sent } = await setup(
    { a: { provider: "codex" } },
    { readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const job = (await store.list())[0]!;
  await resumer.setNote("a", { id: job.id }, "one-time note");
  assert.deepEqual(await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt }), {
    result: "sent",
  });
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
  const { resumer, api, sent } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => labs,
      readSubscription: async () => check,
    },
  );
  for (const resetAt of [null, new Date(START.getTime() + 3600000).toISOString()]) {
    await store.update("a", () => null);
    check = { auth: "subscription", status: "ready", identity: "account" };
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
    const job = (await store.list())[0]!;
    check = {
      auth: "subscription",
      status: "limited",
      identity: "account",
      windows: [{ id: "five_hour", usedPct: 100, resetAt }],
    };
    assert.equal(
      (await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt })).result,
      "used_up",
    );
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
  const { resumer, api, sent } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => settings,
      readSubscription: async () => check,
    },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const job = (await store.list())[0]!;
  check = unknownCheck();
  assert.equal(
    (await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt })).result,
    "unverified",
  );
  assert.deepEqual((await store.list())[0], job);
  clock = new Date(job.dueAt);
  await resumer.tick();
  assert.deepEqual(
    [(await store.list())[0]!.kind, (await store.list())[0]!.overloadStep],
    ["overload", 1],
  );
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
  const { resumer, raw, api, sent } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => settings,
      readSubscription: async ({ mode }) => {
        if (mode !== "identity") await duringUsage();
        return { auth: "subscription", status: "ready" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  duringUsage = async () => {
    settings = { ...labs, overloadRetry: false };
  };
  assert.deepEqual(await resumer.resumeNow(api, "a", await pinOf(store, "a")), {
    result: "canceled",
    reason: "overload_off",
  });
  assert.equal(sent.length, 0);
  settings = labs;
  duringUsage = async () => {};
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  overrideSend(raw, async (text, original) => {
    settings = { ...labs, overloadRetry: false };
    await resumer.reconcileOverload();
    assert.equal((await store.list())[0]!.state, "sending");
    await original(text);
  });
  await resumer.resumeNow(api, "a", await pinOf(store, "a"));
  assert.equal(sent.length, 1);
});

test("a fast overload failure while send is resolving keeps its next reservation", async () => {
  const { resumer, raw, api } = await setup(
    { a: { provider: "codex" } },
    { readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const first = (await store.list())[0]!;
  overrideSend(raw, async (text, original) => {
    await original(text);
    await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  });
  await resumer.resumeNow(api, "a", { id: first.id, dueAt: first.dueAt });
  const next = (await store.list())[0]!;
  assert.deepEqual([next.state, next.overloadStep, next.attempts], ["pending", 2, 1]);
  assert.notEqual(next.id, first.id);
});

test("limit detection wins and pending limit reservations ignore overloads", async () => {
  const { resumer, api } = await setup(
    { a: { provider: "codex" } },
    { readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(
    turnEnded("a", "codex", failed(CAPACITY), [{ type: "error", message: CODEX_LIMIT }]),
    api,
  );
  const job = (await store.list())[0]!;
  assert.equal(job.kind, undefined);
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  assert.deepEqual((await store.list())[0], job);
});

test("capacity detection uses the configured CLI, including Claude completed notices and Antigravity partial output", async () => {
  const rows = [
    {
      provider: "claude-sub",
      outcome: { kind: "completed" } as const,
      timeline: claudeNotice("API Error: 529 Overloaded."),
    },
    {
      provider: "antigravity-fast",
      outcome: failed(
        "agent executor error: generating and executing: Error 503, Message: unavailable, Status: UNAVAILABLE, Details: [map[reason:MODEL_CAPACITY_EXHAUSTED]]",
      ),
      timeline: claudeNotice("Partial work done."),
    },
  ];
  for (const row of rows) {
    await store.update("a", () => null);
    const { resumer, api } = await setup(
      { a: { provider: row.provider } },
      { readResumeSettings: async () => labs },
    );
    await resumer.onTurnEnded(turnEnded("a", row.provider, row.outcome, row.timeline), api);
    assert.equal((await store.list())[0]!.kind, "overload");
  }
});

test("a saved overload keeps its stage and due time across restart and competes for one claim", async () => {
  const { resumer, api, readSubscription, sent } = await setup(
    { a: { provider: "codex" } },
    { readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const pending = (await store.list())[0]!;
  const restarted = createResumer({
    store,
    history,
    now: () => clock,
    readSubscription,
    readResumeSettings: async () => labs,
  });
  await restarted.recover();
  await restarted.attach(api);
  assert.deepEqual((await store.list())[0], pending);
  clock = new Date(pending.dueAt);
  await Promise.all([
    restarted.tick(),
    restarted.resumeNow(api, "a", { id: pending.id, dueAt: pending.dueAt }),
  ]);
  assert.equal(sent.length, 1);
});

test("a limit conversion during verification prevents the stale overload claim", async () => {
  let replace = false;
  const { resumer, api, sent } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => labs,
      readSubscription: async ({ mode }) => {
        if (replace && mode !== "identity")
          await store.update("a", edited({ kind: undefined, overloadStep: undefined }));
        return { auth: "subscription", status: "ready" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  replace = true;
  assert.equal((await resumer.resumeNow(api, "a", await pinOf(store, "a"))).result, "changed");
  assert.equal(sent.length, 0);
  assert.equal((await store.list())[0]!.kind, undefined);
});

test("unreadable resume settings neither make nor cancel overload retries; they wait until Labs reads again", async () => {
  let settings: ResumeSettings | null = labs;
  let throws = false;
  const { resumer, api, sent } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => {
        if (throws) throw Error("EACCES");
        return settings;
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  const job = (await store.list())[0]!;
  for (const unreadable of [
    () => {
      settings = null;
    },
    () => {
      settings = labs;
      throws = true;
    },
  ]) {
    unreadable();
    await resumer.reconcileOverload();
    clock = new Date(job.dueAt);
    await resumer.tick();
    assert.deepEqual(await resumer.resumeNow(api, "a", { id: job.id, dueAt: job.dueAt }), {
      result: "unavailable",
    });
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
  const { resumer, raw, api } = await setup(
    { a: { provider: "claude-sub" } },
    { readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(
    turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  assert.equal((await store.list()).length, 1);
  raw.config.get = async () => {
    throw Error("daemon config unavailable");
  };
  await resumer.onTurnEnded(
    turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice("API Error: 529 Overloaded.")),
    api,
  );
  assert.deepEqual(await store.list(), []);
  assert.equal((await history.list())[0]!.reason, "turn_finished");
});

test("history names the kind of the reservation a plan ended", async () => {
  let identity = "first";
  const { resumer, api } = await setup(
    { a: { provider: "codex" } },
    {
      readResumeSettings: async () => labs,
      readSubscription: async () => ({ auth: "subscription", status: "ready", identity }),
    },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  identity = "second";
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CODEX_LIMIT)), api);
  const [entry] = await history.list();
  assert.deepEqual(
    [entry!.outcome, entry!.reason, entry!.kind],
    ["canceled", "account_changed", "overload"],
  );
});

test("a restart with Labs off retires persisted overload retries and keeps limit reservations", async () => {
  const { resumer, api, readSubscription } = await setup(
    { a: { provider: "codex" }, b: { provider: "codex" } },
    { readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(turnEnded("a", "codex", failed(CAPACITY)), api);
  await resumer.onTurnEnded(turnEnded("b", "codex", failed(CODEX_LIMIT)), api);
  const restarted = createResumer({
    store,
    history,
    now: () => clock,
    readSubscription,
    readResumeSettings: async () => DEFAULT_RESUME_SETTINGS,
  });
  await restarted.attach(api);
  assert.deepEqual(
    (await store.list()).map((job) => [job.agentId, job.kind]),
    [["b", undefined]],
  );
  assert.deepEqual(
    (await history.list()).map((e) => [e.agentId, e.reason, e.kind]),
    [["a", "overload_off", "overload"]],
  );
});

test("with Labs off a Claude overload notice is a finished turn, as before Labs existed", async () => {
  const { resumer, api } = await setup({ a: { provider: "claude-sub" } });
  await resumer.onTurnEnded(
    turnEnded("a", "claude-sub", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT)),
    api,
  );
  assert.equal((await store.list()).length, 1);
  await resumer.onTurnEnded(
    turnEnded(
      "a",
      "claude-sub",
      { kind: "completed" },
      claudeNotice(
        "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary.",
      ),
    ),
    api,
  );
  assert.deepEqual(await store.list(), []);
  assert.equal((await history.list())[0]!.reason, "turn_finished");
});

test("a switch turned off after planning read it retires the overload retry just written, judged by the row stored then", async () => {
  const run = async (
    agentId: string,
    labsAfter: (() => Promise<boolean | null>) | null,
    providerOff = false,
    outcome = failed(CAPACITY),
  ) => {
    let labsReads = 0,
      providerReads = 0;
    const { resumer, api } = await setup(
      { [agentId]: { provider: "codex" } },
      {
        readResumeSettings: async () => {
          if (++labsReads < 4 || !labsAfter) return labs;
          const on = await labsAfter();
          return on === null ? null : { ...labs, overloadRetry: on };
        },
        readSettings: async () =>
          ++providerReads < 3 || !providerOff
            ? DEFAULT_PROVIDER_SETTINGS
            : { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] },
      },
    );
    labsReads = 0;
    providerReads = 0;
    await resumer.onTurnEnded(turnEnded(agentId, "codex", outcome), api);
    const row = (await store.list()).find((job) => job.agentId === agentId);
    const ended = (await history.list())
      .filter((e) => e.agentId === agentId)
      .map((e) => [e.reason, e.kind ?? null]);
    return { row, ended };
  };
  assert.deepEqual((await run("off", async () => false)).ended, [["overload_off", "overload"]]);
  const provider = await run("provider", null, true);
  assert.deepEqual([provider.row, provider.ended], [undefined, [["provider_off", "overload"]]]);
  const converted = await run("converted", async () => {
    await store.update("converted", edited({ kind: undefined, overloadStep: undefined }));
    return false;
  });
  assert.deepEqual([converted.row?.kind, converted.ended], [undefined, []]);
  const unreadable = await run("unreadable", async () => null);
  assert.deepEqual([unreadable.row?.kind, unreadable.ended], ["overload", []]);
  const limit = await run("limit", null, true, failed(CODEX_LIMIT));
  assert.deepEqual([limit.row, limit.ended], [undefined, [["provider_off", null]]]);
});

test("a background switch turned off while a reservation is being planned cancels the stored row", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let hold = false;
  let reached!: () => void;
  const reading = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { api, resumer } = await setup(
    { bg: { provider: "codex", workspaceId: "wks-bg" } },
    {
      readSettings: async () => settings,
      backgroundWorkspaces: ["wks-bg"],
      duringWorkspaceRead: async () => {
        if (!hold) return;
        hold = false;
        reached();
        await gate;
      },
    },
  );
  hold = true;
  const scheduling = resumer.onTurnEnded(turnEnded("bg", "codex", failed(CODEX_LIMIT)), api);
  await reading;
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
  const reading = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { api, resumer } = await setup(
    { c1: { provider: "codex", workspaceId: "wks-1" } },
    {
      readSettings: async () => settings,
      duringWorkspaceRead: async () => {
        if (!hold) return;
        hold = false;
        reached();
        await gate;
      },
    },
  );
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
  const { api, resumer, timelineReads, workspaceReads } = await setup(
    {
      sub: { provider: "codex", background: false, workspaceId: "wks-1", labels: SUBAGENT_LABEL },
      csub: { provider: "claude", background: false, workspaceId: "wks-1", labels: SUBAGENT_LABEL },
    },
    {
      readResumeSettings: async () => labs,
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  timelineReads.length = 0;
  await resumer.onTurnEnded(
    turnEnded("sub", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("sub", "codex", failed(CAPACITY), undefined, "parent-1"),
    api,
  );
  await resumer.onTurnEnded(
    turnEnded("csub", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT), "parent-1"),
    api,
  );

  assert.deepEqual(await store.list(), []);
  assert.deepEqual(timelineReads, []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
});

test("defense-in-depth skips a subagent from its snapshot label even when turn_ended omits parentAgentId", async () => {
  let inspections = 0;
  const { api, resumer, workspaceReads } = await setup(
    {
      sub: { provider: "codex", background: false, workspaceId: "wks-1", labels: SUBAGENT_LABEL },
    },
    {
      readResumeSettings: async () => labs,
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CAPACITY)), api);

  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
});

test("background subagents get no reservation even with Resume background agents turned on", async () => {
  const on = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const { api, resumer } = await setup(
    {
      bgSub: { provider: "codex", background: true, labels: SUBAGENT_LABEL },
      wksSub: { provider: "codex", workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
    },
    {
      readSettings: async () => on,
      backgroundWorkspaces: ["wks-bg"],
    },
  );
  await resumer.onTurnEnded(
    turnEnded("bgSub", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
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

  assert.deepEqual((await store.list()).map((job) => [job.agentId, job.dueAt]).sort(), [
    ["a1", CODEX_DUE],
    ["a2", CODEX_DUE],
  ]);
});

test("a subagent that received a direct user message stays excluded", async () => {
  const { api, resumer } = await setup({
    sub: {
      provider: "codex",
      labels: SUBAGENT_LABEL,
      lastUserMessageAt: "2026-10-06T02:55:00.000Z",
    },
  });
  await resumer.onTurnEnded(
    turnEnded("sub", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
  await resumer.onTurnEnded(turnEnded("sub", "codex", failed(CODEX_LIMIT)), api);

  assert.deepEqual(await store.list(), []);
});

test("startup and rescan recovery skip subagents without reading workspaces or timelines, even with background agents on", async () => {
  let settings = { ...DEFAULT_PROVIDER_SETTINGS };
  const { agents, resumer, timelineReads, workspaceReads } = await setup(
    {
      subErr: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        workspaceId: "wks-sub",
        labels: SUBAGENT_LABEL,
      },
      subIdle: {
        provider: "claude",
        status: "idle",
        workspaceId: "wks-sub",
        labels: SUBAGENT_LABEL,
      },
      subBg: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        background: true,
        labels: SUBAGENT_LABEL,
      },
    },
    {
      readSettings: async () => settings,
      timelines: { subIdle: claudeNotice(CLAUDE_LIMIT) },
    },
  );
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
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["top"],
  );
});

test("due-time tick cancels pre-existing subagent reservations with reason subagent before background, state, or usage checks", async () => {
  let inspections = 0;
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  const base = {
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        { ...base, agentId: "fg", enabled: true },
        { ...base, agentId: "off", enabled: false },
        { ...base, agentId: "busy", enabled: true },
        { ...base, agentId: "bg", enabled: true, background: true },
        { ...base, agentId: "goneBg", enabled: true, background: true },
        { ...base, agentId: "gonePlain", enabled: true },
      ],
    }),
  );
  const { resumer, sent, workspaceReads } = await setup(
    {
      fg: {
        provider: "codex",
        title: "Foreground sub",
        workspaceId: "wks-1",
        labels: SUBAGENT_LABEL,
      },
      off: { provider: "codex", workspaceId: "wks-1", labels: SUBAGENT_LABEL },
      busy: { provider: "codex", status: "running", workspaceId: "wks-1", labels: SUBAGENT_LABEL },
      bg: { provider: "codex", background: true, workspaceId: "wks-bg", labels: SUBAGENT_LABEL },
    },
    {
      readSettings: async () => settings,
      backgroundWorkspaces: ["wks-bg"],
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );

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
  assert.equal(
    (await history.list()).find((entry) => entry.agentId === "fg")?.title,
    "Foreground sub",
  );
});

test("Resume now cancels a pre-existing subagent reservation immediately with manual trigger and no usage check", async () => {
  let inspections = 0;
  let settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          agentId: "sub",
          provider: "codex",
          resetAt: null,
          dueAt: CODEX_DUE,
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
          enabled: false,
          background: true,
        },
      ],
    }),
  );
  const { api, resumer, sent, workspaceReads } = await setup(
    {
      sub: {
        provider: "codex",
        title: "Delegated worker",
        status: "running",
        background: true,
        workspaceId: "wks-bg",
        labels: SUBAGENT_LABEL,
      },
    },
    {
      readSettings: async () => settings,
      backgroundWorkspaces: ["wks-bg"],
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );

  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  assert.deepEqual(await resumer.resumeNow(api, "sub", await pinOf(store, "sub")), {
    result: "canceled",
    reason: "subagent",
  });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.deepEqual(await recorded(), ["sub canceled/subagent (manual)"]);
  assert.equal((await history.list())[0]?.title, "Delegated worker");
});

test("pre-existing pending, sent, and sending subagent rows still clean up accurately on turn_ended", async () => {
  let inspections = 0;
  const { api, agents, resumer, timelineReads } = await setup(
    {
      s1: { provider: "codex", labels: SUBAGENT_LABEL },
      s2: { provider: "codex", labels: SUBAGENT_LABEL },
      s3: { provider: "codex", labels: SUBAGENT_LABEL },
      s4: { provider: "claude", labels: SUBAGENT_LABEL },
      s5: { provider: "codex", labels: SUBAGENT_LABEL },
    },
    {
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  const seed = (agentId: string, provider: string, state: "pending" | "sent" | "sending") =>
    store.update(agentId, () => ({
      id: `job-${agentId}`,
      agentId,
      provider,
      resetAt: "2026-10-06T05:00:00.000Z",
      dueAt: CODEX_DUE,
      baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0,
      retries: 0,
      state,
      enabled: true,
    }));

  await seed("s1", "codex", "pending");
  await resumer.onTurnEnded(
    turnEnded("s1", "codex", { kind: "completed" }, undefined, "parent-1"),
    api,
  );
  assert.equal(
    (await store.list()).find((j) => j.agentId === "s1"),
    undefined,
  );
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished"]);

  await seed("s2", "codex", "sent");
  await resumer.onTurnEnded(
    turnEnded("s2", "codex", { kind: "completed" }, undefined, "parent-1"),
    api,
  );
  assert.equal(
    (await store.list()).find((j) => j.agentId === "s2"),
    undefined,
  );
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished"]);

  await seed("s3", "codex", "pending");
  agents.set("s3", {
    provider: "codex",
    labels: SUBAGENT_LABEL,
    lastUserMessageAt: "2026-10-06T03:30:00.000Z",
  });
  await resumer.onTurnEnded(
    turnEnded("s3", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
  assert.equal(
    (await store.list()).find((j) => j.agentId === "s3"),
    undefined,
  );
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished", "s3 canceled/new_message"]);

  await seed("s4", "claude", "pending");
  const beforeS4 = (await store.list()).find((j) => j.agentId === "s4");
  await resumer.onTurnEnded(
    turnEnded("s4", "claude", { kind: "completed" }, claudeNotice(CLAUDE_LIMIT), "parent-1"),
    api,
  );
  assert.deepEqual(
    (await store.list()).find((j) => j.agentId === "s4"),
    beforeS4,
  );
  assert.deepEqual(await recorded(), ["s1 canceled/turn_finished", "s3 canceled/new_message"]);

  await seed("s5", "codex", "sending");
  timelineReads.length = 0;
  await resumer.onTurnEnded(
    turnEnded("s5", "codex", { kind: "completed" }, undefined, "parent-1"),
    api,
  );
  assert.deepEqual(timelineReads, []);
  assert.equal((await store.list()).find((j) => j.agentId === "s5")?.state, "sending");

  assert.equal(inspections, 0);
});

test("rememberSession skips caching launch context and automation tokens for subagents", async () => {
  const seen = new Map<string, { launch: unknown; tokens: unknown }>();
  const { api, resumer } = await setup(
    {
      "sub-id": { provider: "codex" },
      "top-id": { provider: "codex" },
    },
    {
      readSubscription: async ({ agent, session }) => {
        seen.set(agent.id, { launch: session?.launch, tokens: session?.tokens });
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );

  resumer.rememberSession({
    agentId: "sub-id",
    provider: "codex",
    purpose: "interactive",
    env: { CODEX_HOME: join(dir, "sub-home"), CODEX_ACCESS_TOKEN: "tok-sub" },
    labels: SUBAGENT_LABEL,
  });
  resumer.rememberSession({
    agentId: "top-id",
    provider: "codex",
    purpose: "interactive",
    env: { CODEX_HOME: join(dir, "top-home"), CODEX_ACCESS_TOKEN: "tok-top" },
    labels: {},
  });

  await resumer.onTurnEnded(turnEnded("sub-id", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("top-id", "codex", failed(CODEX_LIMIT)), api);

  assert.deepEqual(seen.get("sub-id"), { launch: undefined, tokens: undefined });
  const top = seen.get("top-id") as {
    launch?: { env: Record<string, string> };
    tokens?: Record<string, string>;
  };
  assert.equal(top.launch?.env.CODEX_HOME, join(dir, "top-home"));
  assert.equal(top.tokens?.CODEX_ACCESS_TOKEN, "tok-top");
});

test("startup attach and background-off reconciliation leave live background subagents for due-time or Resume now delivery", async () => {
  let inspections = 0;
  let settings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["claude"] };
  const base = {
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
    enabled: true,
    background: true,
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        { ...base, agentId: "bgSubFuture", provider: "codex" },
        { ...base, agentId: "bgSubDue", provider: "codex", dueAt: "2026-10-06T02:30:00.000Z" },
        { ...base, agentId: "offProviderSub", provider: "claude" },
        { ...base, agentId: "goneBg", provider: "codex" },
        { ...base, agentId: "topBg", provider: "codex" },
      ],
    }),
  );
  const { api, resumer, workspaceReads } = await setup(
    {
      bgSubFuture: {
        provider: "codex",
        title: "Future background worker",
        background: true,
        workspaceId: "wks-bg",
        labels: SUBAGENT_LABEL,
      },
      bgSubDue: {
        provider: "codex",
        title: "Due background worker",
        background: true,
        workspaceId: "wks-bg",
        labels: SUBAGENT_LABEL,
      },
      offProviderSub: {
        provider: "claude",
        title: "Off-provider sub",
        background: true,
        workspaceId: "wks-bg",
        labels: SUBAGENT_LABEL,
      },
      topBg: {
        provider: "codex",
        title: "Top background agent",
        background: true,
        workspaceId: "wks-bg",
      },
      toggleSub: {
        provider: "codex",
        title: "Toggled worker",
        background: true,
        workspaceId: "wks-bg",
        labels: SUBAGENT_LABEL,
      },
    },
    {
      readSettings: async () => settings,
      backgroundWorkspaces: ["wks-bg"],
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );

  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["bgSubFuture"],
  );
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.deepEqual(await recorded(), [
    "offProviderSub canceled/provider_off",
    "goneBg canceled/background_off",
    "topBg canceled/background_off",
    "bgSubDue canceled/subagent",
  ]);
  assert.equal(
    (await history.list()).find((entry) => entry.agentId === "bgSubDue")?.title,
    "Due background worker",
  );

  assert.deepEqual(await resumer.resumeNow(api, "bgSubFuture", await pinOf(store, "bgSubFuture")), {
    result: "canceled",
    reason: "subagent",
  });
  assert.deepEqual(await store.list(), []);
  assert.equal(workspaceReads(), 0);
  assert.equal(inspections, 0);
  assert.equal(
    (await history.list()).find((entry) => entry.agentId === "bgSubFuture")?.title,
    "Future background worker",
  );

  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await store.update("toggleSub", () => ({
    id: "job-toggleSub",
    agentId: "toggleSub",
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    retries: 0,
    state: "pending",
    enabled: true,
    background: true,
  }));
  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  await resumer.reconcileProviders();
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["toggleSub"],
  );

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
  assert.equal(
    (await history.list()).find((entry) => entry.agentId === "toggleSub")?.title,
    "Toggled worker",
  );
});

test("reconcileProviders never falls back to background_off when API is unattached or agent refresh fails", async () => {
  const settings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    disabledProviders: ["claude"],
  };
  const base = {
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
    enabled: true,
    background: true,
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        { ...base, agentId: "bgSub", provider: "codex" },
        { ...base, agentId: "offSub", provider: "claude" },
      ],
    }),
  );
  const agents = new Map<string, Partial<PaseoAgent>>([
    ["bgSub", { provider: "codex", title: "Subagent", background: true, labels: SUBAGENT_LABEL }],
    ["offSub", { provider: "claude", background: true, labels: SUBAGENT_LABEL }],
  ]);
  const fakeOptions: FakeOptions = {};
  const { api } = fakePaseo(agents, fakeOptions);
  const resumer = createResumer({
    store,
    history,
    now: () => clock,
    readSettings: async () => settings,
  });

  await resumer.reconcileProviders();
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["bgSub"],
  );
  assert.deepEqual(await recorded(), ["offSub canceled/provider_off"]);

  fakeOptions.refreshError = new Error("transient refresh error");
  await resumer.attach(api);
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["bgSub"],
  );
  assert.deepEqual(await recorded(), ["offSub canceled/provider_off"]);

  fakeOptions.refreshError = undefined;
  assert.deepEqual(await resumer.resumeNow(api, "bgSub", await pinOf(store, "bgSub")), {
    result: "canceled",
    reason: "subagent",
  });
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), [
    "offSub canceled/provider_off",
    "bgSub canceled/subagent (manual)",
  ]);
});

test("a connection-closed agent refresh during reconcileProviders does not block later provider-off cancellations", async () => {
  const settings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    disabledProviders: ["claude"],
  };
  const base = {
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    state: "pending" as const,
    enabled: true,
  };
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        { ...base, agentId: "bgFirst", provider: "codex", background: true },
        { ...base, agentId: "offLater", provider: "claude" },
      ],
    }),
  );
  const closed = new Error("Daemon client closed");
  await setup(
    {
      bgFirst: { provider: "codex", background: true, labels: SUBAGENT_LABEL },
      offLater: { provider: "claude" },
    },
    {
      readSettings: async () => settings,
      refreshError: closed,
    },
  );

  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["bgFirst"],
  );
  assert.deepEqual(await recorded(), ["offLater canceled/provider_off"]);
});

test("reconcileProviders does not cancel a new background reservation created after background resumption is re-enabled mid-refresh", async () => {
  let settings: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let hold = false;
  let reached!: () => void;
  const refreshing = new Promise<void>((resolve) => {
    reached = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { resumer } = await setup(
    {
      bg: { provider: "codex", background: true },
    },
    {
      readSettings: async () => settings,
      duringAgentRefresh: async (agentId) => {
        if (agentId !== "bg" || !hold) return;
        hold = false;
        reached();
        await gate;
      },
    },
  );
  await store.update("bg", () => ({
    id: "old-bg",
    agentId: "bg",
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    retries: 0,
    state: "pending",
    enabled: true,
    background: true,
  }));

  settings = { ...DEFAULT_PROVIDER_SETTINGS };
  hold = true;
  const reconciling = resumer.reconcileProviders();
  await refreshing;

  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  await store.update("bg", () => ({
    id: "new-bg",
    agentId: "bg",
    provider: "codex",
    resetAt: null,
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    retries: 0,
    state: "pending",
    enabled: true,
    background: true,
  }));
  release();
  await reconciling;

  assert.equal((await store.list()).find((job) => job.agentId === "bg")?.id, "new-bg");
  assert.deepEqual(await recorded(), []);
});

test("hook parentAgentId prevents replanning a legacy subagent row even when the refreshed snapshot omits labels", async () => {
  let inspections = 0;
  const { api, resumer } = await setup(
    {
      p1: { provider: "codex" },
      s1: { provider: "codex" },
      p2: { provider: "codex", lastUserMessageAt: "2026-10-06T03:30:00.000Z" },
    },
    {
      readSubscription: async () => {
        inspections += 1;
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );
  const seed = (agentId: string, state: "pending" | "sent") =>
    store.update(agentId, () => ({
      id: `job-${agentId}`,
      agentId,
      provider: "codex",
      resetAt: "2026-10-06T04:00:00.000Z",
      dueAt: "2026-10-06T04:02:00.000Z",
      baseline: "2026-10-06T02:00:00.000Z",
      attempts: 0,
      retries: 0,
      state,
      enabled: true,
    }));

  await seed("p1", "pending");
  const beforeP1 = (await store.list()).find((job) => job.agentId === "p1");
  await resumer.onTurnEnded(
    turnEnded("p1", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
  assert.deepEqual(
    (await store.list()).find((job) => job.agentId === "p1"),
    beforeP1,
  );

  await seed("s1", "sent");
  const beforeS1 = (await store.list()).find((job) => job.agentId === "s1");
  await resumer.onTurnEnded(
    turnEnded("s1", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
  assert.deepEqual(
    (await store.list()).find((job) => job.agentId === "s1"),
    beforeS1,
  );

  await seed("p2", "pending");
  await resumer.onTurnEnded(
    turnEnded("p2", "codex", failed(CODEX_LIMIT), undefined, "parent-1"),
    api,
  );
  assert.equal(
    (await store.list()).find((job) => job.agentId === "p2"),
    undefined,
  );
  assert.deepEqual(await recorded(), ["p2 canceled/new_message"]);
  assert.equal(inspections, 0);
});

test("legacy subagent turn-end cleanup acts only on the reservation seen before reading the timeline", async () => {
  let replaced = false;
  const { api, resumer } = await setup(
    {
      sub: { provider: "codex", labels: SUBAGENT_LABEL },
    },
    {
      duringTimelineRead: async (agentId) => {
        if (agentId !== "sub" || replaced) return;
        replaced = true;
        await store.update("sub", () => ({
          id: "replacement-2",
          agentId: "sub",
          provider: "codex",
          resetAt: "2026-10-06T05:00:00.000Z",
          dueAt: CODEX_DUE,
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          retries: 0,
          state: "pending",
          enabled: true,
        }));
      },
    },
  );
  await store.update("sub", () => ({
    id: "legacy-1",
    agentId: "sub",
    provider: "codex",
    resetAt: "2026-10-06T05:00:00.000Z",
    dueAt: CODEX_DUE,
    baseline: "2026-10-06T02:00:00.000Z",
    attempts: 0,
    retries: 0,
    state: "pending",
    enabled: true,
  }));

  await resumer.onTurnEnded(
    turnEnded("sub", "codex", { kind: "completed" }, undefined, "parent-1"),
    api,
  );
  assert.equal((await store.list()).find((job) => job.agentId === "sub")?.id, "replacement-2");
  assert.deepEqual(await recorded(), []);
});

test("delivery cancels with subagent when a parent link is added during the usage check", async () => {
  let duringUsage: (agentId: string) => void = () => {};
  const { api, agents, resumer, sent } = await setup(
    {
      a1: { provider: "codex", title: "Adopted auto" },
      a2: { provider: "codex", title: "Adopted manual" },
    },
    {
      readSubscription: async ({ agent, mode }) => {
        if (mode !== "identity") duringUsage(agent.id);
        return { auth: "subscription", status: "ready", identity: "account" };
      },
    },
  );

  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  await resumer.onTurnEnded(turnEnded("a2", "codex", failed(CODEX_LIMIT)), api);

  duringUsage = (agentId) => {
    const existing = agents.get(agentId);
    if (existing) agents.set(agentId, { ...existing, labels: SUBAGENT_LABEL });
  };

  assert.deepEqual(await resumer.resumeNow(api, "a2", await pinOf(store, "a2")), {
    result: "canceled",
    reason: "subagent",
  });
  assert.deepEqual(sent, []);
  assert.equal(
    (await history.list()).find((entry) => entry.agentId === "a2")?.title,
    "Adopted manual",
  );

  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a2 canceled/subagent (manual)", "a1 canceled/subagent"]);
  assert.equal(
    (await history.list()).find((entry) => entry.agentId === "a1")?.title,
    "Adopted auto",
  );
});

test("delivery re-reads provider, background and Labs settings after the final agent refresh before claiming", async () => {
  let settings: ProviderSettings | null = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  let resumeSettings: ResumeSettings | null = labs;
  let onFinalRefresh: (() => void) | undefined;
  let refreshCount = 0;
  const { api, resumer, sent } = await setup(
    {
      p1: { provider: "codex", title: "Provider off" },
      b1: { provider: "codex", title: "Background off", background: true },
      l1: { provider: "codex", title: "Labs off" },
      u1: { provider: "codex", title: "Unreadable settings" },
    },
    {
      readSettings: async () => settings,
      readResumeSettings: async () => resumeSettings,
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account",
      }),
      duringAgentRefresh: async () => {
        refreshCount += 1;
        if (refreshCount === 2) onFinalRefresh?.();
      },
    },
  );

  await resumer.onTurnEnded(turnEnded("p1", "codex", failed(CODEX_LIMIT)), api);
  refreshCount = 0;
  onFinalRefresh = () => {
    settings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] };
  };
  assert.deepEqual(await resumer.resumeNow(api, "p1", await pinOf(store, "p1")), {
    result: "canceled",
    reason: "provider_off",
  });
  assert.deepEqual(sent, []);

  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  onFinalRefresh = undefined;
  await resumer.onTurnEnded(turnEnded("b1", "codex", failed(CODEX_LIMIT)), api);
  refreshCount = 0;
  onFinalRefresh = () => {
    settings = { ...DEFAULT_PROVIDER_SETTINGS };
  };
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.equal(
    (await store.list()).find((job) => job.agentId === "b1"),
    undefined,
  );

  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  resumeSettings = labs;
  onFinalRefresh = undefined;
  clock = START;
  await resumer.onTurnEnded(turnEnded("l1", "codex", failed(CAPACITY)), api);
  refreshCount = 0;
  onFinalRefresh = () => {
    resumeSettings = { ...labs, overloadRetry: false };
  };
  assert.deepEqual(await resumer.resumeNow(api, "l1", await pinOf(store, "l1")), {
    result: "canceled",
    reason: "overload_off",
  });
  assert.deepEqual(sent, []);

  settings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };
  resumeSettings = labs;
  onFinalRefresh = undefined;
  await resumer.onTurnEnded(turnEnded("u1", "codex", failed(CODEX_LIMIT)), api);
  refreshCount = 0;
  onFinalRefresh = () => {
    settings = null;
  };
  assert.deepEqual(await resumer.resumeNow(api, "u1", await pinOf(store, "u1")), {
    result: "unavailable",
  });
  assert.deepEqual(sent, []);
  assert.equal((await store.list()).find((job) => job.agentId === "u1")?.state, "pending");

  assert.deepEqual(await recorded(), [
    "p1 canceled/provider_off (manual)",
    "b1 canceled/background_off",
    "l1 canceled/overload_off (manual)",
  ]);
});

test("delivery retries a failed workspace background check in Step 11 for pre-upgrade rows", async () => {
  await writeFile(
    join(dir, "jobs.json"),
    JSON.stringify({
      version: 1,
      jobs: [
        {
          agentId: "w1",
          provider: "codex",
          resetAt: null,
          dueAt: CODEX_DUE,
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
          enabled: true,
        },
        {
          agentId: "w2",
          provider: "codex",
          resetAt: null,
          dueAt: CODEX_DUE,
          baseline: "2026-10-06T02:00:00.000Z",
          attempts: 0,
          state: "pending",
          enabled: true,
        },
      ],
    }),
  );
  const workspaceFailOnce = new Set(["w1", "w2"]);
  let currentWorkspaceError: Error | undefined;
  let activeAgent: string | null = null;
  const { api, resumer, sent } = await setup(
    {
      w1: { provider: "codex", workspaceId: "wks-bg" },
      w2: { provider: "codex", workspaceId: "wks-bg" },
    },
    {
      backgroundWorkspaces: ["wks-bg"],
      readSettings: async () => ({ ...DEFAULT_PROVIDER_SETTINGS }),
      duringAgentRefresh: async (agentId) => {
        activeAgent = agentId;
      },
      duringWorkspaceRead: async () => {
        if (activeAgent && workspaceFailOnce.delete(activeAgent))
          throw new Error("transient workspace failure");
        if (currentWorkspaceError) throw currentWorkspaceError;
      },
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account",
      }),
    },
  );

  assert.deepEqual(await resumer.resumeNow(api, "w1", await pinOf(store, "w1")), {
    result: "canceled",
    reason: "background_off",
  });
  assert.deepEqual(sent, []);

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
  const { api, resumer, sent } = await setup(
    {
      o1: { provider: "codex", title: "Overload job" },
    },
    {
      readSettings: async () => {
        readSettingsCalls += 1;
        if (flipOnFinalSettingsRead && readSettingsCalls === 2) {
          resumeSettings = { ...labs, overloadRetry: false };
        }
        return DEFAULT_PROVIDER_SETTINGS;
      },
      readResumeSettings: async () => resumeSettings,
      readSubscription: async () => ({
        auth: "subscription",
        status: "ready",
        identity: "account",
      }),
    },
  );

  await resumer.onTurnEnded(turnEnded("o1", "codex", failed(CAPACITY)), api);
  readSettingsCalls = 0;
  flipOnFinalSettingsRead = true;
  assert.deepEqual(await resumer.resumeNow(api, "o1", await pinOf(store, "o1")), {
    result: "canceled",
    reason: "overload_off",
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["o1 canceled/overload_off (manual)"]);
});

for (const phase of ["usage", "prompt"] as const) {
  test(`a same-provider session replacement during ${phase} lookup invalidates delivery`, async () => {
    let replace: (() => void) | undefined;
    const { api, sent, resumer } = await setup(
      { a1: { provider: "codex" } },
      {
        readSubscription: async ({ session }) => {
          if (phase === "usage") replace?.();
          return session?.launch?.authEnv.OPENAI_API_KEY
            ? { auth: "api", status: "unknown" }
            : ready;
        },
        readResumeSettings: async () => {
          if (phase === "prompt") replace?.();
          return DEFAULT_RESUME_SETTINGS;
        },
      },
    );
    const open = { agentId: "a1", provider: "codex", purpose: "interactive" } as const;
    if (phase === "prompt") resumer.rememberSession({ ...open, env: {} });
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    await resumer.setNote("a1", await pinOf(store, "a1"), NOTE);
    const before = await store.list();
    replace = () => {
      replace = undefined;
      resumer.rememberSession({ ...open, env: { OPENAI_API_KEY: "fixture" } });
    };
    if (phase === "usage") {
      clock = new Date(CODEX_DUE);
      await resumer.tick();
    } else {
      await resumer.resumeNow(api, "a1", await pinOf(store, "a1", CODEX_DUE));
    }
    assert.equal(replace, undefined);
    assert.deepEqual(sent, []);
    const reopened = { launch: { env: {}, authEnv: {}, selection: "unclassified-opening" } };
    assert.deepEqual(
      await store.list(),
      phase === "usage" ? before.map((row) => ({ ...row, ...reopened })) : before,
    );
    assert.deepEqual(await recorded(), []);
  });
}

const codexOpen = { agentId: "a1", provider: "codex", purpose: "interactive", env: {} } as const;

test("a stale API result cannot remove a reservation, even when a session reopens with identical settings", async () => {
  let reopen: (() => void) | undefined;
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        if (!reopen) return ready;
        reopen();
        return { auth: "api", status: "unknown" };
      },
    },
  );
  resumer.rememberSession(codexOpen);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  reopen = () => resumer.rememberSession(codexOpen);
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1")), {
    result: "changed",
  });
  assert.deepEqual(await store.list(), before);
  assert.deepEqual(await recorded(), []);
  assert.deepEqual(sent, []);
});

for (const result of ["ready", "api", "limited", "manual hold"] as const) {
  test(`a different runtime session ID invalidates the ${result} result`, async () => {
    const snapshot = (sessionId: string) =>
      ({
        provider: "codex",
        runtimeInfo: { provider: "codex", sessionId, model: "gpt-a" },
      }) as Partial<PaseoAgent>;
    let switchRuntime: (() => void) | undefined;
    const { resumer, agents, api, sent } = await setup(
      { a1: snapshot("first") },
      {
        readSubscription: async () => {
          if (!switchRuntime) return ready;
          switchRuntime();
          if (result === "api") return { auth: "api", status: "unknown" };
          if (result === "limited" || result === "manual hold")
            return { ...ready, status: "limited" };
          return ready;
        },
      },
    );
    await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
    switchRuntime = () => agents.set("a1", snapshot("second"));
    clock = new Date(CODEX_DUE);
    const before = await store.list();
    if (result === "manual hold") {
      assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1")), {
        result: "changed",
      });
    } else {
      await resumer.tick();
    }
    assert.deepEqual(sent, []);
    assert.deepEqual(await store.list(), before);
  });
}

test("a session change invalidates a stop plan and a due usage hold only for that agent", async () => {
  let reopen: (() => void) | undefined;
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => {
        reopen?.();
        return reopen ? { ...ready, status: "limited" } : ready;
      },
    },
  );
  reopen = () => resumer.rememberSession(codexOpen);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), []);
  reopen = undefined;
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  assert.equal(before.length, 1);
  clock = new Date(CODEX_DUE);
  reopen = () => resumer.rememberSession(codexOpen);
  await resumer.tick();
  assert.deepEqual(await store.list(), before);
  reopen = () => {
    resumer.rememberSession({ ...codexOpen, agentId: "other" });
    reopen = undefined;
  };
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("a ready result without the pinned account cannot authorize delivery", async () => {
  let check = ready;
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  check = { auth: "subscription", status: "ready" };
  const result = await resumer.resumeNow(api, "a1", await pinOf(store, "a1"));
  assert.equal(result.result, "unverified");
  assert.deepEqual(sent, []);
  assert.equal((await store.list())[0]?.identity, ready.identity);
});

test("an observed close invalidates the current check without losing the previous launch", async () => {
  let close: (() => void) | undefined;
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async ({ session }) => {
        assert.equal(session?.launch?.env.CODEX_HOME, dir);
        close?.();
        return ready;
      },
    },
  );
  resumer.rememberSession({ ...codexOpen, env: { CODEX_HOME: dir } });
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  close = () => resumer.sessionClosed("a1");
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  close = undefined;
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("a session opening after an API cancellation commits cannot erase its history", async () => {
  let afterWrite: (() => void) | undefined;
  store = createJobStore(join(dir, "jobs.json"), () => afterWrite?.());
  let check = ready;
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSubscription: async () => check },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  check = { auth: "api", status: "unknown" };
  afterWrite = () => resumer.rememberSession(codexOpen);
  const outcome = await resumer.resumeNow(api, "a1", await pinOf(store, "a1"));
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(outcome, { result: "canceled", reason: "api_route" });
  assert.equal((await history.list())[0]?.reason, "api_route");
});

test("a stale attempt cannot restore its pending row over another claim of the same reservation", async () => {
  let replace: (() => Promise<void>) | undefined;
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSubscription: async () => ready,
      readResumeSettings: async () => {
        await replace?.();
        return DEFAULT_RESUME_SETTINGS;
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  replace = async () => {
    await store.update("a1", (row) =>
      row?.state === "sending" ? edited({ claimId: "another" })(row) : undefined,
    );
    resumer.rememberSession(codexOpen);
  };
  const outcome = await resumer.resumeNow(api, "a1", await pinOf(store, "a1"));
  assert.deepEqual(outcome, { result: "changed" });
  assert.equal((await store.list())[0]?.claimId, "another");
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), []);
});

test("an archived snapshot invalidates an API result before the archive hook arrives", async () => {
  const agent = {
    provider: "codex",
    runtimeInfo: { provider: "codex", sessionId: "same", model: "gpt-a" },
  } as Partial<PaseoAgent>;
  let archive: (() => void) | undefined;
  const { api, resumer, agents } = await setup(
    { a1: agent },
    {
      readSubscription: async () => {
        if (!archive) return ready;
        archive();
        return { auth: "api", status: "unknown" };
      },
    },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  archive = () => agents.set("a1", { ...agent, archivedAt: clock.toISOString() });
  const before = await store.list();
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1")), {
    result: "changed",
  });
  assert.deepEqual(await store.list(), before);
  await resumer.forget("a1");
  assert.deepEqual(await recorded(), ["a1 canceled/archived"]);
});

const onGateway = (route: string, proven = true): SubscriptionCheck =>
  proven
    ? { auth: "subscription", status: "ready", identity: route, gateway: route }
    : { auth: "unknown", status: "unknown", gateway: route };
const gatewaySettings: ProviderSettings = {
  ...DEFAULT_PROVIDER_SETTINGS,
  trustedGateways: { codex: { cli: "codex", urls: ["https://gateway.example"] } },
};

test("a live stop in a session seen on a trusted gateway binds its route and continues on it", async () => {
  const seen: Array<{ mode: string | undefined; trusted: unknown }> = [];
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSettings: async () => gatewaySettings,
      readSubscription: async ({ mode, trustedGateways: trusted }) => {
        seen.push({ mode, trusted });
        return onGateway("route-a");
      },
    },
  );
  void resumer.rememberSession(codexOpen);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.identity, "route-a");
  assert.deepEqual(seen, [{ mode: "identity", trusted: gatewaySettings.trustedGateways }]);
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("a stop whose route could not be read is never sent through a gateway seen later, however it is checked", async () => {
  let check: SubscriptionCheck = unknownCheck();
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => gatewaySettings, readSubscription: async () => check },
  );
  void resumer.rememberSession(codexOpen);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  check = onGateway("route-b");
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.equal((await store.list())[0]?.identity, undefined, "planned again");
  assert.deepEqual(await resumer.resumeNow(api, "a1", await pinOf(store, "a1")), {
    result: "unverified",
    waiting: "auth",
  });
  clock = new Date(CODEX_DUE);
  for (let i = 0; i < 3; i++) {
    await resumer.tick();
    advance(20 * MINUTE);
  }
  assert.deepEqual(
    [sent.length, (await store.list())[0]?.identity, (await store.list())[0]?.waiting],
    [0, undefined, "auth"],
  );
  check = ready;
  await resumer.tick();
  assert.equal(sent.length, 1, "a normal login recovers it as before");
});

test("a session whose configuration cannot be read still opens, and leaves its gateway unproven", async () => {
  const { resumer } = await setup({ a1: { provider: "claude" } });
  const open = { ...codexOpen, provider: "claude", cwd: dir };
  for (const get of [
    () => {
      throw new Error("no config");
    },
    async () => {
      throw new Error("no config");
    },
  ]) {
    await resumer.rememberSession(
      open,
      createPaseoBinder()({ config: { get } } as unknown as RawPaseo),
    );
  }
});

test("a stop found after a restart has no session to prove its gateway, so it is listed but not sent", async () => {
  clock = START;
  const { resumer, sent } = await setup(
    {
      a1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: "2026-10-06T02:30:00.000Z",
      },
    },
    {
      readSettings: async () => gatewaySettings,
      readSubscription: async () => onGateway("route-a"),
    },
  );
  const [job] = await store.list();
  assert.ok(job);
  assert.equal(job.identity, undefined);
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual(sent, []);
});

test("a bound gateway reservation continues after a restart, and trust removed meanwhile cancels it", async () => {
  for (const [check, results] of [
    [onGateway("route-a"), ["a1 continued"]],
    [{ auth: "api", status: "unknown" }, ["a1 canceled/api_route"]],
  ] as Array<[SubscriptionCheck, string[]]>) {
    clock = START;
    history = createHistoryStore({
      path: join(dir, `history-${results.length}-${check.auth}.json`),
      now: () => clock,
    });
    const first = await setup(
      { a1: { provider: "codex" } },
      {
        readSettings: async () => gatewaySettings,
        readSubscription: async () => onGateway("route-a"),
      },
    );
    void first.resumer.rememberSession(codexOpen);
    await first.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), first.api);
    clock = new Date(CODEX_DUE);
    const second = await setup(
      { a1: { provider: "codex", status: "closed" } },
      { readSettings: async () => gatewaySettings, readSubscription: async () => check },
    );
    await second.resumer.tick();
    assert.deepEqual(await recorded(), results);
    await store.update("a1", () => null);
  }
});

test("settings that cannot be read while a stop is planned leave its reservation alone", async () => {
  let reads = 0,
    unreadable = false;
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    {
      readSettings: async () => (unreadable && ++reads > 1 ? null : gatewaySettings),
      readSubscription: async ({ trustedGateways }) =>
        trustedGateways ? onGateway("route-a") : { auth: "api", status: "unknown" },
    },
  );
  void resumer.rememberSession(codexOpen);
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  const before = await store.list();
  assert.equal(before.length, 1);
  unreadable = true;
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), api);
  assert.deepEqual(await store.list(), before);
});

test("a Claude stop on a provider's gateway is bound by the session that opened on it, through a provider change", async () => {
  const A = "https://a.example",
    B = "https://b.example";
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    ANTHROPIC_BASE_URL: A,
  };
  const settings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    trustedGateways: { claude: { cli: "claude", urls: [A, B] } },
  };
  const agents = { a1: { provider: "claude", cwd: dir, model: "claude-opus-4-6" } };
  const readSubscription = createSubscriptionReader({
    run: async () => {
      throw new Error("not probed");
    },
  });
  const config = { get: async () => ({ config: { providers: { claude: { env } } } }) } as never;
  const { raw, api, resumer, sent } = await setup(agents, {
    readSettings: async () => settings,
    readSubscription,
  });
  Object.assign(raw, { config });
  const open = () =>
    resumer.rememberSession({ ...codexOpen, provider: "claude", cwd: dir, env: {} }, api);
  const stop = () => resumer.onTurnEnded(turnEnded("a1", "claude", failed(CODEX_LIMIT)), api);
  await open();
  await stop();
  const bound = (await store.list())[0];
  assert.ok(bound?.identity);
  assert.doesNotMatch(JSON.stringify(bound), /example/, "the URL is not saved");

  const saved = await store.list();
  const restarted = await setup(agents, { readSettings: async () => settings, readSubscription });
  Object.assign(restarted.raw, { config });
  clock = new Date(CODEX_DUE);
  await restarted.resumer.tick();
  assert.equal(restarted.sent.length, 1);
  await store.update("a1", () => saved[0]!);

  env.ANTHROPIC_BASE_URL = B;
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.deepEqual([sent.length, (await recorded()).at(-1)], [0, "a1 canceled/account_changed"]);
  await stop();
  assert.equal(
    (await store.list())[0]?.identity,
    undefined,
    "the stop was on the first gateway, not the one configured now",
  );
});

const GATEWAY_A = "https://a.example",
  GATEWAY_B = "https://b.example";
type CodexConfigured = { provider: string; url: string } | "native" | "unreadable";
const onA: CodexConfigured = { provider: "custom", url: GATEWAY_A },
  onB: CodexConfigured = { provider: "custom", url: GATEWAY_B };

const trustingBoth: ProviderSettings = {
  ...DEFAULT_PROVIDER_SETTINGS,
  trustedGateways: { codex: { cli: "codex", urls: [GATEWAY_A, GATEWAY_B] } },
};

async function codexRoutes(
  current: () => CodexConfigured,
  options: {
    provider?: string;
    duringAgentRefresh?: FakeOptions["duringAgentRefresh"];
    duringRead?: () => Promise<void>;
    settings?: () => ProviderSettings | null;
    readResumeSettings?: FakeOptions["readResumeSettings"];
  } = {},
) {
  const provider = options.provider ?? "codex";
  await signIn(join(dir, "codex"), "auth.json", {
    auth_mode: "chatgpt",
    tokens: { access_token: "opaque", account_id: "account" },
  });
  const config = () => {
    const now = current();
    if (now === "unreadable") throw new Error("no configuration");
    return now === "native"
      ? { model_provider: "openai" }
      : {
          model_provider: now.provider,
          model_providers: { [now.provider]: { base_url: now.url } },
        };
  };
  const readSubscription = createSubscriptionReader({
    codex: async () => {
      const snapshot = config();
      await options.duringRead?.();
      return {
        account: { account: { type: "chatgpt" } },
        config: { config: snapshot },
        authStatus: { authMethod: "chatgpt" },
      };
    },
    fetch: async () =>
      new Response(
        JSON.stringify({
          account_id: "account",
          rate_limit: { primary_window: { used_percent: 1 } },
        }),
      ),
  });
  const world = await setup(
    { a1: { provider, cwd: dir, model: "gpt-5" } },
    {
      duringAgentRefresh: options.duringAgentRefresh,
      readSettings: async () => (options.settings ? options.settings() : trustingBoth),
      readSubscription,
      readCodexConfig: async () => ({ config: config() }),
      readResumeSettings: options.readResumeSettings,
    },
  );
  const open = (reason: "resume" | "refresh" = "resume") =>
    world.resumer.rememberSession(
      { ...codexOpen, provider, reason, env: { OPENAI_BASE_URL: "" }, cwd: dir },
      world.api,
    );
  const stop = () =>
    world.resumer.onTurnEnded(turnEnded("a1", provider, failed(CODEX_LIMIT)), world.api);
  return { ...world, open, stop };
}

async function deliver(
  { api, resumer }: Pick<Awaited<ReturnType<typeof setup>>, "api" | "resumer">,
  mode: "auto" | "manual",
) {
  clock = new Date(CODEX_DUE);
  if (mode === "auto") await resumer.tick();
  else await resumer.resumeNow(api, "a1", await pinOf(store, "a1"));
}

test("a Codex continue goes only while the route is the same at the stop and the send", async () => {
  const renamed: CodexConfigured = { provider: "other", url: GATEWAY_A };
  const cases: Array<[label: string, stop: CodexConfigured, send: CodexConfigured, sent: number]> =
    [
      ["the same gateway", onA, onA, 1],
      ["another gateway", onA, onB, 0],
      ["the same URL under another provider name", onA, renamed, 0],
      ["a gateway replaced by a login", onA, "native", 0],
      ["a login replaced by a gateway", "native", onA, 0],
      ["a gateway unreadable at the stop", "unreadable", onA, 0],
      ["a gateway unreadable at the send", onA, "unreadable", 0],
      ["an ordinary login", "native", "native", 1],
      ["an ordinary login not read at the stop", "unreadable", "native", 1],
    ];
  for (const [label, atStop, atSend, expected] of cases) {
    clock = START;
    await store.update("a1", () => null);
    let now = atStop;
    const world = await codexRoutes(() => now);
    await world.open();
    await world.stop();
    assert.equal((await store.list()).length, 1, `${label}: the stop is reserved`);
    now = atSend;
    await deliver(world, "auto");
    assert.equal(world.sent.length, expected, `${label}`);
  }
});

test("a Codex gateway stop keeps its route over a restart, where only the same configuration continues it", async () => {
  for (const [after, sent, results] of [
    [onA, 1, "a1 continued"],
    [onB, 0, "a1 canceled/account_changed"],
  ] as const) {
    clock = START;
    await store.update("a1", () => null);
    const first = await codexRoutes(() => onA);
    await first.open();
    await first.stop();
    assert.doesNotMatch(JSON.stringify(await store.list()), /example/, "the URL is not saved");
    const second = await codexRoutes(() => after);
    await deliver(second, "auto");
    assert.equal(second.sent.length, sent);
    assert.equal((await recorded()).at(-1), results);
  }
});

test("a settings file that masked a Claude session's own base URL stops proving its route once removed, over a restart too", async () => {
  const project = join(dir, ".claude", "settings.json");
  await mkdir(join(dir, ".claude"), { recursive: true });
  const config = {
    get: async () => ({
      config: { providers: { claude: { env: { CLAUDE_CONFIG_DIR: join(dir, "claude") } } } },
    }),
  } as never;
  const agents = { a1: { provider: "claude", cwd: dir, model: "claude-opus-4-6" } };
  const readSubscription = createSubscriptionReader({
    run: async () => {
      throw new Error("not probed");
    },
  });
  for (const [urls, result] of [
    [[GATEWAY_B], "a1 canceled/api_route"],
    [[GATEWAY_A, GATEWAY_B], "a1 canceled/account_changed"],
  ] as const)
    for (const restart of [true, false]) {
      clock = START;
      const settings: ProviderSettings = {
        ...DEFAULT_PROVIDER_SETTINGS,
        trustedGateways: { claude: { cli: "claude", urls: [...urls] } },
      };
      await writeFile(project, JSON.stringify({ env: { ANTHROPIC_BASE_URL: GATEWAY_B } }));
      let world = await setup(agents, { readSettings: async () => settings, readSubscription });
      Object.assign(world.raw, { config });
      await world.resumer.rememberSession(
        { ...codexOpen, provider: "claude", cwd: dir, env: { ANTHROPIC_BASE_URL: GATEWAY_A } },
        world.api,
      );
      await world.resumer.onTurnEnded(turnEnded("a1", "claude", failed(CODEX_LIMIT)), world.api);
      assert.ok((await store.list())[0]?.identity, "the stop was made on the project's gateway");
      await writeFile(project, "{}");
      if (restart) {
        world = await setup(agents, { readSettings: async () => settings, readSubscription });
        Object.assign(world.raw, { config });
      }
      await deliver(world, "auto");
      assert.deepEqual(
        [world.sent.length, (await recorded()).at(-1)],
        [0, result],
        `restart: ${restart}`,
      );
    }
});

test("trust removed while the last route check runs stops the continue, even when it is given again", async () => {
  for (const again of [false, true]) {
    clock = START;
    await store.update("a1", () => null);
    let trusted = true,
      checks = 0;
    const world: Awaited<ReturnType<typeof codexRoutes>> = await codexRoutes(() => onA, {
      settings: () => (trusted ? trustingBoth : DEFAULT_PROVIDER_SETTINGS),
      duringRead: async () => {
        if (++checks !== 3) return;
        for (const next of again ? [false, true] : [false]) {
          trusted = next;
          await world.resumer.reconcileProviders();
        }
      },
    });
    await world.open();
    await world.stop();
    await deliver(world, "auto");
    assert.deepEqual(
      [checks, world.sent.length, (await store.list())[0]?.state],
      [3, 0, again ? "pending" : undefined],
      `given again: ${again}`,
    );
    await world.resumer.tick();
    assert.equal(
      world.sent.length,
      again ? 1 : 0,
      "the next check decides with the trust there is now",
    );
    assert.equal((await recorded()).at(-1), again ? "a1 continued" : "a1 canceled/api_route");
  }
});

for (const mode of ["auto", "manual"] as const) {
  test(`a restored gateway reservation checks the provider CLI again before sending (${mode})`, async () => {
    const provider = "team";
    const settings: ProviderSettings = {
      ...DEFAULT_PROVIDER_SETTINGS,
      trustedGateways: { team: { cli: "claude", urls: [GATEWAY_A] } },
    };
    const agents = { a1: { provider, cwd: dir, model: "claude-opus-4-6" } };
    const read = createSubscriptionReader({
      run: async () => {
        throw new Error("unexpected CLI probe");
      },
    });
    for (const change of ["never", "before usage", "after usage"]) {
      clock = START;
      await store.update("a1", () => null);
      let source = "claude";
      const config = {
        get: async () => ({
          config: {
            providers: { team: { extends: source, env: { ANTHROPIC_BASE_URL: GATEWAY_A } } },
          },
        }),
      };
      const first = await setup(agents, {
        readSettings: async () => settings,
        readSubscription: read,
      });
      Object.assign(first.raw, { config });
      await first.resumer.rememberSession({ ...codexOpen, provider, cwd: dir }, first.api);
      await first.resumer.onTurnEnded(turnEnded("a1", provider, failed(CODEX_LIMIT)), first.api);
      assert.ok((await store.list())[0]?.identity);
      if (change === "before usage") source = "codex";
      const world = await setup(agents, {
        readSettings: async () => settings,
        readSubscription: async (request) => {
          const result = await read(request);
          if (change === "after usage") source = "codex";
          return result;
        },
      });
      Object.assign(world.raw, { config });
      await deliver(world, mode);
      assert.equal(world.sent.length, change === "never" ? 1 : 0, change);
      if (change !== "never")
        assert.equal(
          (await recorded()).at(-1),
          mode === "auto"
            ? "a1 canceled/provider_changed"
            : "a1 canceled/provider_changed (manual)",
        );
    }
  });
}

test("a gateway only Claude's settings file names resumes while it is trusted and unchanged", async () => {
  const claude = join(dir, "claude"),
    trusted = [GATEWAY_A, GATEWAY_B];
  const name = (url?: string) =>
    writeFile(
      join(claude, "settings.json"),
      JSON.stringify(url ? { env: { ANTHROPIC_BASE_URL: url } } : {}),
    );
  const env = {
    CLAUDE_CONFIG_DIR: claude,
    ANTHROPIC_BASE_URL: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "setup-token",
  };
  const readSubscription = createSubscriptionReader({
    run: async () => JSON.stringify({ apiProvider: "firstParty", authMethod: "oauth_token" }),
    fetch: async () =>
      new Response(
        JSON.stringify({ error: { details: { error_code: "oauth_scope_insufficient" } } }),
        { status: 403 },
      ),
  });
  for (const [urls, later, sent] of [
    [trusted, GATEWAY_A, 1],
    [trusted, GATEWAY_B, 0],
    [trusted, undefined, 0],
    [[], GATEWAY_A, 0],
  ] as const) {
    clock = START;
    await store.update("a1", () => null);
    await name(GATEWAY_A);
    const settings: ProviderSettings = {
      ...DEFAULT_PROVIDER_SETTINGS,
      trustedGateways: urls.length ? { claude: { cli: "claude", urls: [...urls] } } : {},
    };
    const world = await setup(
      { a1: { provider: "claude", cwd: dir, model: "claude-opus-4-6" } },
      { readSubscription, readSettings: async () => settings },
    );
    Object.assign(world.raw, {
      config: { get: async () => ({ config: { providers: { claude: { env } } } }) },
    });
    await world.resumer.rememberSession({ ...codexOpen, provider: "claude", cwd: dir }, world.api);
    await world.resumer.onTurnEnded(turnEnded("a1", "claude", failed(CODEX_LIMIT)), world.api);
    assert.equal(
      !!(await store.list())[0],
      urls.length > 0,
      "only a trusted gateway gets a reservation",
    );
    await name(later);
    if (urls.length) await deliver(world, "auto");
    assert.equal(world.sent.length, sent, JSON.stringify([urls, later]));
  }
});

async function claudeRoutes() {
  const provider = "claude";
  const env = {
    ANTHROPIC_BASE_URL: GATEWAY_A,
    CLAUDE_CONFIG_DIR: join(dir, "claude"),
    CLAUDE_CODE_OAUTH_TOKEN: "setup-token",
  };
  const settings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    trustedGateways: { claude: { cli: "claude", urls: [GATEWAY_A, GATEWAY_B] } },
  };
  const readSubscription = createSubscriptionReader({
    run: async () => JSON.stringify({ apiProvider: "firstParty", authMethod: "oauth_token" }),
    fetch: async () =>
      new Response(
        JSON.stringify({ error: { details: { error_code: "oauth_scope_insufficient" } } }),
        { status: 403 },
      ),
  });
  const world = await setup(
    { a1: { provider, cwd: dir, model: "claude-opus-4-6" } },
    { readSubscription, readSettings: async () => settings },
  );
  const config = { get: async () => ({ config: { providers: { claude: { env: { ...env } } } } }) };
  Object.assign(world.raw, { config });
  const open = (reason: "create" | "refresh" | "resume") => {
    const request = { ...codexOpen, provider, reason, cwd: dir };
    return world.resumer.rememberSession(request, world.api);
  };
  const stop = () =>
    world.resumer.onTurnEnded(turnEnded("a1", provider, failed(CODEX_LIMIT)), world.api);
  return { ...world, config, env, open, stop };
}

test("repeated Claude refresh cannot replace the opening gateway with a login", async () => {
  const world = await claudeRoutes();
  await world.open("create");
  world.env.ANTHROPIC_BASE_URL = "";
  await world.open("refresh");
  await world.open("refresh");
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  await world.open("create");
  await world.stop();
  clock = new Date((await store.list())[0]!.dueAt);
  await world.resumer.tick();
  assert.equal(world.sent.length, 1, "a genuine new session can use the login");
});

test("failed Claude refresh cannot become a login after restart", async () => {
  const world = await claudeRoutes();
  await world.open("create");
  const get = world.config.get;
  world.config.get = async () => {
    throw new Error("unreadable settings");
  };
  await world.open("refresh");
  world.config.get = get;
  world.env.ANTHROPIC_BASE_URL = "";
  await world.open("refresh");
  await world.stop();
  const restarted = await claudeRoutes();
  restarted.env.ANTHROPIC_BASE_URL = "";
  await deliver(restarted, "auto");
  assert.equal(restarted.sent.length, 0);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("an agent reloaded after a failed switch to another provider still continues on its own login", async () => {
  const world = await codexRoutes(() => "native");
  await world.open();
  await world.resumer.rememberSession(
    { ...codexOpen, provider: "claude", reason: "create", cwd: dir },
    world.api,
  );
  await world.open("refresh");
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 1);
});

test("a gateway read only at the reload after a failed provider switch keeps a later login from continuing the agent", async () => {
  let current: CodexConfigured = onA;
  const trusted = { cli: "codex" as const, urls: [GATEWAY_A] };
  const world = await codexRoutes(() => current, {
    settings: () => ({
      ...DEFAULT_PROVIDER_SETTINGS,
      trustedGateways: { codex: trusted, team: trusted },
    }),
  });
  Object.assign(world.raw, {
    config: { get: async () => ({ config: { providers: { team: { extends: "codex" } } } }) },
  });
  await world.open();
  await world.resumer.rememberSession(
    { ...codexOpen, provider: "team", reason: "create", env: { OPENAI_BASE_URL: "" }, cwd: dir },
    world.api,
  );
  await world.open("refresh");
  current = "native";
  await world.stop();
  await deliver(world, "auto");
  assert.deepEqual(world.sent, []);
  assert.equal((await store.list())[0]?.state, "pending");
});

test("a live Claude stop waits for the opening route still being read", async () => {
  const world = await claudeRoutes();
  const get = world.config.get;
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  world.config.get = async () => {
    started();
    await hold;
    return get();
  };
  const opening = world.open("create");
  await reading;
  world.config.get = async () => {
    release();
    return get();
  };
  await Promise.all([world.stop(), opening]);
  await deliver(world, "auto");
  assert.equal(world.sent.length, 1);
});

test("a late Claude opening lookup cannot replace a newer session's gateway", async () => {
  const world = await claudeRoutes();
  const get = world.config.get;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  world.config.get = async () => {
    const first = await get();
    started();
    await hold;
    return first;
  };
  const old = world.open("create");
  await reading;
  world.config.get = get;
  world.env.ANTHROPIC_BASE_URL = GATEWAY_B;
  await world.open("create");
  release();
  await old;
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 1);
});

test("a Claude refresh conflict survives a plugin restart before the first stop", async () => {
  const first = await claudeRoutes();
  await first.open("create");
  first.env.ANTHROPIC_BASE_URL = "";
  await first.open("refresh");
  assert.deepEqual(await store.list(), []);
  const second = await claudeRoutes();
  second.env.ANTHROPIC_BASE_URL = "";
  await second.stop();
  await deliver(second, "auto");
  assert.equal(second.sent.length, 0);
  const third = await claudeRoutes();
  third.env.ANTHROPIC_BASE_URL = "";
  await third.open("resume");
  await third.stop();
  clock = new Date((await store.list())[0]!.dueAt);
  await third.resumer.tick();
  assert.equal(third.sent.length, 1);
});

test("Codex checks the opening model provider and URL before binding a stop", async () => {
  const cases: Array<[CodexConfigured, CodexConfigured, number]> = [
    [onA, onB, 0],
    [onA, { ...onA, provider: "renamed" }, 0],
    [onA, "native", 0],
    ["native", onA, 0],
    ["unreadable", onA, 0],
    [{ ...onA, url: "https://A.example/" }, onA, 1],
  ];
  for (const [initial, stopped, expected] of cases) {
    clock = START;
    await store.update("a1", () => null);
    let current = initial;
    const world = await codexRoutes(() => current);
    await world.open();
    current = stopped;
    await world.stop();
    assert.equal((await store.list()).length, 1);
    await deliver(world, "auto");
    assert.equal(world.sent.length, expected, JSON.stringify({ initial, stopped }));
    assert.doesNotMatch(JSON.stringify(await store.list()), /example/);
  }
});

test("a Codex refresh cannot erase an earlier route conflict", async () => {
  let current = onA;
  const world = await codexRoutes(() => current);
  await world.open();
  current = onB;
  await world.open("refresh");
  await world.open("refresh");
  await world.stop();
  const restarted = await codexRoutes(() => current);
  await deliver(restarted, "auto");
  assert.equal(restarted.sent.length, 0);
});

test("only an interactive parent with its own trusted Codex gateway probes configuration at open", async () => {
  const calls: string[] = [];
  let settings = trustingBoth;
  const { raw, api, resumer } = await setup(
    {},
    {
      readSettings: async () => settings,
      readCodexConfig: async (command) => {
        calls.push(command);
        return { config: { model_provider: "openai" } };
      },
    },
  );
  Object.assign(raw, {
    config: {
      get: async () => ({
        config: {
          providers: {
            codex: { command: ["custom-codex"] },
            other: { extends: "codex" },
          },
        },
      }),
    },
  });
  const request = { ...codexOpen, cwd: dir, env: { OPENAI_BASE_URL: "" } };
  await resumer.rememberSession({ ...request, provider: "other" }, api);
  await resumer.rememberSession({ ...request, purpose: "history" }, api);
  await resumer.rememberSession({ ...request, labels: { "paseo.parent-agent-id": "parent" } }, api);
  settings = DEFAULT_PROVIDER_SETTINGS;
  await resumer.rememberSession(request, api);
  assert.deepEqual(calls, []);
  settings = trustingBoth;
  await resumer.rememberSession(request, api);
  assert.deepEqual(calls, ["custom-codex"]);
});

test("a Codex session opens with a config-only request and no provider credentials", async () => {
  const log = join(dir, "requests.jsonl");
  const script = join(dir, "gateway.cjs");
  await writeFile(
    script,
    `
    const record = (value) => require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + "\\n");
    record([process.cwd(), process.env.CODEX_HOME, !!process.env.CODEX_ACCESS_TOKEN, !!process.env.PRIVATE_GATEWAY_KEY]);
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const { method, id } = JSON.parse(line);
      record(method);
      if (id != null) console.log(JSON.stringify({ id, result: { config: { model_provider: "openai" } } }));
    });
  `,
  );
  const windows = process.platform === "win32";
  const command = join(dir, windows ? "codex-probe.cmd" : "codex-probe");
  await writeFile(
    command,
    windows
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  const { raw, api, resumer } = await setup({}, { readSettings: async () => trustingBoth });
  const codex = { command: [command], env: { PRIVATE_GATEWAY_KEY: "fixture" } };
  Object.assign(raw, { config: { get: async () => ({ config: { providers: { codex } } }) } });
  await resumer.rememberSession(
    {
      ...codexOpen,
      cwd: dir,
      env: { OPENAI_BASE_URL: "", CODEX_HOME: dir, CODEX_ACCESS_TOKEN: "fixture" },
    },
    api,
  );
  const [[cwd, ...environment], ...methods] = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(realpathSync.native(cwd), realpathSync.native(dir));
  assert.deepEqual(environment, [dir, false, false]);
  assert.deepEqual(methods, ["initialize", "initialized", "config/read"]);
});

test("a gateway reporting available pool capacity cannot retry a limited conversation forever", async () => {
  const { api, resumer, sent } = await setup(
    { a1: { provider: "codex" } },
    {
      readSettings: async () => gatewaySettings,
      readSubscription: async () => ({
        ...onGateway("gateway"),
        windows: [{ id: "codex_lb:pool", usedPct: 20, resetAt: null }],
      }),
    },
  );
  await resumer.rememberSession(codexOpen);
  const stop = () =>
    resumer.onTurnEnded(turnEnded("a1", "codex", failed("Rate limit exceeded")), api);
  await stop();
  for (const delay of [15, 30, 60]) {
    advance(delay * MINUTE);
    await resumer.tick();
    await stop();
  }
  assert.equal(sent.length, 3);
  assert.deepEqual(await store.list(), []);
  assert.equal((await recorded()).at(-1), "a1 gave_up/retries");
});

for (const mode of ["auto", "manual"] as const) {
  test(`revoking the reserved gateway while the route changes cancels the reservation (${mode})`, async () => {
    let current = onA;
    let settings = trustingBoth;
    const world = await codexRoutes(() => current, { settings: () => settings });
    await world.open();
    await world.stop();
    current = onB;
    settings = { ...trustingBoth, trustedGateways: { codex: { cli: "codex", urls: [GATEWAY_B] } } };
    await deliver(world, mode);
    assert.equal(world.sent.length, 0);
    assert.deepEqual(await store.list(), []);
    assert.equal(
      (await recorded()).at(-1),
      mode === "auto" ? "a1 canceled/api_route" : "a1 canceled/api_route (manual)",
    );
  });
}

test("revoking a gateway while reading the continue prompt cancels only that claim", async () => {
  let settings = trustingBoth;
  let claimed = false;
  const world = await codexRoutes(() => onA, {
    settings: () => settings,
    readResumeSettings: async () => {
      if ((await store.list())[0]?.state === "sending") {
        claimed = true;
        settings = DEFAULT_PROVIDER_SETTINGS;
      }
      return DEFAULT_RESUME_SETTINGS;
    },
  });
  await world.open();
  await world.stop();
  await deliver(world, "auto");
  assert.equal(claimed, true);
  assert.equal(world.sent.length, 0);
  assert.deepEqual(await store.list(), []);
});

test("a simultaneous route change and revocation at the final check cancels as revoked", async () => {
  let current = onA;
  let settings = trustingBoth;
  let phase: "stop" | "usage" | "final" = "stop";
  const world = await codexRoutes(() => current, {
    settings: () => settings,
    duringRead: async () => {
      if (phase === "usage") {
        current = onB;
        phase = "final";
      } else if (phase === "final") {
        settings = DEFAULT_PROVIDER_SETTINGS;
      }
    },
  });
  await world.open();
  await world.stop();
  phase = "usage";
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  assert.deepEqual(await store.list(), []);
  assert.equal((await recorded()).at(-1), "a1 canceled/api_route");
});

test("a brief settings outage during claim preserves the reservation and its original time", async () => {
  let settings: ProviderSettings | null = trustingBoth;
  const world = await codexRoutes(() => onA, {
    settings: () => settings,
    readResumeSettings: async () => {
      if ((await store.list())[0]?.state === "sending") settings = null;
      return DEFAULT_RESUME_SETTINGS;
    },
  });
  await world.open();
  await world.stop();
  const before = await store.list();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  assert.deepEqual(await store.list(), before);
  const restarted = await codexRoutes(() => onA, {
    settings: () => ({
      ...trustingBoth,
      trustedGateways: { codex: { cli: "codex", urls: [GATEWAY_A] } },
    }),
  });
  await deliver(restarted, "auto");
  assert.equal(
    restarted.sent.length,
    1,
    "removing an unrelated URL leaves this reservation usable",
  );
});

test("adding Codex trust after open cannot prove the session started on that gateway", async () => {
  let settings = DEFAULT_PROVIDER_SETTINGS;
  const world = await codexRoutes(() => onA, { settings: () => settings });
  await world.open();
  settings = trustingBoth;
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  assert.equal((await store.list())[0]?.identity, undefined);
});

test(
  "a stalled Claude opening cannot delay the stop indefinitely or authorize a late gateway",
  { timeout: 10_000 },
  async () => {
    const world = await claudeRoutes();
    const get = world.config.get;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    world.config.get = async () => {
      await hold;
      return get();
    };
    const opening = world.open("create");
    world.config.get = get;
    await world.stop();
    release();
    await opening;
    assert.equal((await store.list())[0]?.identity, undefined);
    await deliver(world, "auto");
    assert.equal(world.sent.length, 0);
  },
);

test("invalid saved refresh evidence cannot authorize an unobserved login", async () => {
  const path = join(dir, "route-conflicts.json");
  const first = await claudeRoutes();
  await first.open("create");
  first.env.ANTHROPIC_BASE_URL = "";
  await first.open("refresh");
  const saved = await readFile(path, "utf8");
  await writeFile(path, saved.slice(0, -2));
  const restarted = await claudeRoutes();
  restarted.env.ANTHROPIC_BASE_URL = "";
  const checkDue = async () => {
    clock = new Date((await store.list())[0]!.dueAt);
    await restarted.resumer.tick();
  };
  await restarted.stop();
  await checkDue();
  assert.equal(restarted.sent.length, 0);
  assert.equal((await store.list())[0]?.state, "pending");
  await writeFile(path, saved);
  await checkDue();
  assert.equal(restarted.sent.length, 0, "the recovered record still has a conflict");
  await restarted.open("resume");
  await checkDue();
  assert.equal(restarted.sent.length, 1, "a new session establishes the login");
});

test("a transient conflict file read error holds a missed login only until evidence is readable", async () => {
  const path = join(dir, "route-conflicts.json");
  await mkdir(path);
  const world = await claudeRoutes();
  world.env.ANTHROPIC_BASE_URL = "";
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  assert.equal((await store.list())[0]?.state, "pending");
  await disk.rmdir(path);
  clock = new Date((await store.list())[0]!.dueAt);
  await world.resumer.tick();
  assert.equal(world.sent.length, 1);
});

test("an overlapping refresh cannot defer saving an already observed conflict", async () => {
  const world = await claudeRoutes();
  await world.open("create");
  world.env.ANTHROPIC_BASE_URL = GATEWAY_B;
  const get = world.config.get;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  world.config.get = async () => {
    if (first) first = false;
    else await hold;
    return get();
  };
  const changed = world.open("refresh");
  const slow = world.open("refresh");
  try {
    await changed;
    const restarted = await claudeRoutes();
    restarted.env.ANTHROPIC_BASE_URL = "";
    await restarted.stop();
    await deliver(restarted, "auto");
    assert.equal(restarted.sent.length, 0);
  } finally {
    release();
    await slow;
  }
});

test("a refresh cannot forget the session URL masked by a Claude settings file", async () => {
  const world = await claudeRoutes();
  const project = join(dir, ".claude", "settings.json");
  await mkdir(join(dir, ".claude"), { recursive: true });
  await writeFile(project, JSON.stringify({ env: { ANTHROPIC_BASE_URL: GATEWAY_A } }));
  await world.resumer.rememberSession(
    {
      ...codexOpen,
      provider: "claude",
      cwd: dir,
      env: { ANTHROPIC_BASE_URL: GATEWAY_B },
      reason: "create",
    },
    world.api,
  );
  await world.stop();
  assert.ok((await store.list())[0]?.identity);
  await world.open("refresh");
  await writeFile(project, "{}");
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
});

test("unreadable trust at a Codex refresh is distinct from opting out", async () => {
  for (const unavailable of [false, true]) {
    clock = START;
    await store.update("a1", () => null);
    let settings: ProviderSettings | null = DEFAULT_PROVIDER_SETTINGS;
    const world = await codexRoutes(() => "native", { settings: () => settings });
    await world.open();
    if (unavailable) settings = null;
    await world.open("refresh");
    settings = DEFAULT_PROVIDER_SETTINGS;
    await world.open("refresh");
    await world.stop();
    await deliver(world, "auto");
    assert.equal(world.sent.length, unavailable ? 0 : 1);
  }
});

test("opening Claude cannot prove a Codex gateway on the same provider ID", async () => {
  const world = await codexRoutes(() => onA, {
    provider: "team",
    settings: () => ({
      ...trustingBoth,
      trustedGateways: { team: { cli: "codex", urls: [GATEWAY_A] } },
    }),
  });
  let source = "claude";
  const config = { get: async () => ({ config: { providers: { team: { extends: source } } } }) };
  Object.assign(world.raw, { config });
  await world.open();
  source = "codex";
  await world.stop();
  assert.equal((await store.list())[0]?.identity, undefined);
  if ((await store.list()).length) await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  await store.update("a1", () => null);
  clock = START;
  await world.open();
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 1);
});

test("a real reopen clears the conflict even if a restart precedes the next reservation update", async () => {
  const first = await claudeRoutes();
  await first.open("create");
  first.env.ANTHROPIC_BASE_URL = "";
  await first.open("refresh");
  await first.stop();
  await first.open("resume");
  const restarted = await claudeRoutes();
  restarted.env.ANTHROPIC_BASE_URL = "";
  await deliver(restarted, "auto");
  assert.equal(restarted.sent.length, 1);
});

test(
  "a delayed opening login does not become a permanent conflict after restart",
  { timeout: 10000 },
  async () => {
    const first = await claudeRoutes();
    first.env.ANTHROPIC_BASE_URL = "";
    const get = first.config.get;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.config.get = async () => {
      await hold;
      return get();
    };
    const opening = first.open("create");
    first.config.get = get;
    await first.stop();
    release();
    await opening;
    const restarted = await claudeRoutes();
    restarted.env.ANTHROPIC_BASE_URL = "";
    await deliver(restarted, "auto");
    assert.equal(restarted.sent.length, 1);
  },
);

test("a trust outage during the last session check prevents a stale cancellation", async () => {
  let current = onA;
  let settings: ProviderSettings | null = trustingBoth;
  let delivering = false,
    finalRead = false,
    changed = false;
  const world = await codexRoutes(() => current, {
    settings: () => settings,
    duringRead: async () => {
      if (!delivering) return;
      if (current === onB) finalRead = true;
      current = onB;
    },
    duringAgentRefresh: async () => {
      if (!finalRead || changed) return;
      changed = true;
      settings = null;
      await world.resumer.reconcileProviders();
    },
  });
  Object.assign(world.agents.get("a1")!, {
    runtimeInfo: { provider: "codex", sessionId: "same", model: "gpt-5" },
  });
  await world.open();
  await world.stop();
  const before = await store.list();
  delivering = true;
  await deliver(world, "auto");
  assert.equal(changed, true);
  assert.equal(world.sent.length, 0);
  assert.deepEqual(await store.list(), before);
});

test("a late mismatched refresh cannot mark the next real session after a restart", async () => {
  const world = await claudeRoutes();
  await world.open("create");
  const get = world.config.get;
  let release!: () => void, started!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  world.env.ANTHROPIC_BASE_URL = GATEWAY_B;
  world.config.get = async () => {
    const old = await get();
    started();
    await hold;
    return old;
  };
  const stale = world.open("refresh");
  await reading;
  world.config.get = get;
  world.env.ANTHROPIC_BASE_URL = "";
  await world.open("resume");
  release();
  await stale;
  const restarted = await claudeRoutes();
  restarted.env.ANTHROPIC_BASE_URL = "";
  await restarted.stop();
  await deliver(restarted, "auto");
  assert.equal(restarted.sent.length, 1);
});

test("a malformed conflict row keeps the file intact across an unrelated opening", async () => {
  const path = join(dir, "route-conflicts.json");
  const damaged = JSON.stringify({
    version: 1,
    conflicts: [{ agentId: "a1" }, { agentId: "a2", provider: "claude" }],
  });
  await writeFile(path, damaged);
  const world = await claudeRoutes();
  await world.resumer.rememberSession(
    { ...codexOpen, agentId: "a2", provider: "claude", cwd: dir, reason: "create" },
    world.api,
  );
  assert.equal(await readFile(path, "utf8"), damaged);
  world.env.ANTHROPIC_BASE_URL = "";
  await world.stop();
  await deliver(world, "manual");
  assert.equal(world.sent.length, 0);
});

for (const failSave of [false, true]) {
  test(`restoring a claim keeps the route of a session reopened while reading the prompt (save fails: ${failSave})`, async () => {
    let failedSave = false;
    let current = onA;
    const world: Awaited<ReturnType<typeof codexRoutes>> = await codexRoutes(() => current, {
      readResumeSettings: async () => {
        if ((await store.list())[0]?.state === "sending") {
          current = onB;
          const update = store.update;
          store.update = async (...args) => {
            if (!failSave || failedSave) return update(...args);
            failedSave = true;
            throw new Error("EBUSY: jobs.json");
          };
          try {
            await world.open();
          } finally {
            store.update = update;
          }
        }
        return DEFAULT_RESUME_SETTINGS;
      },
    });
    await world.open();
    await world.stop();
    await deliver(world, "auto");
    assert.equal(failedSave, failSave);
    assert.equal(world.sent.length, 0);
    assert.equal((await store.list())[0]?.state, "pending");
    const restarted = await codexRoutes(() => onA);
    await deliver(restarted, "manual");
    assert.equal(
      restarted.sent.length,
      0,
      "the reopened session was on B even though settings now show A",
    );
  });
}

test("a provider unresolved at opening cannot supply a Codex gateway binding at the first stop", async () => {
  const world = await codexRoutes(() => onA, {
    provider: "team",
    settings: () => ({
      ...trustingBoth,
      trustedGateways: { team: { cli: "codex", urls: [GATEWAY_A] } },
    }),
  });
  let providers = {};
  Object.assign(world.raw, { config: { get: async () => ({ config: { providers } }) } });
  await world.open();
  providers = { team: { extends: "codex" } };
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  assert.equal((await store.list())[0]?.identity, undefined);
});

for (const change of ["a Codex session URL", "a provider round trip"] as const) {
  test(`refresh cannot erase route evidence after ${change}`, async () => {
    const world = await codexRoutes(() => "native", { settings: () => DEFAULT_PROVIDER_SETTINGS });
    await world.open();
    const refresh = { ...codexOpen, reason: "refresh", cwd: dir } as const;
    if (change === "a Codex session URL") {
      await world.resumer.rememberSession(
        { ...refresh, env: { OPENAI_BASE_URL: GATEWAY_B } },
        world.api,
      );
    } else {
      const get = world.raw.config.get;
      world.raw.config.get = async () => {
        throw new Error("refresh failed");
      };
      try {
        await world.open("refresh");
      } finally {
        world.raw.config.get = get;
      }
      await world.resumer.rememberSession({ ...refresh, provider: "claude" }, world.api);
    }
    await world.open("refresh");
    await world.stop();
    await deliver(world, "auto");
    assert.equal(world.sent.length, 0);
    assert.equal((await store.list())[0]?.state, "pending");
  });
}

for (const newer of [false, true]) {
  test(`a tick retries only the current session's failed route save (newer opening: ${newer})`, async () => {
    let current = onA;
    const world = await codexRoutes(() => current);
    await world.open();
    await world.stop();
    current = onB;
    const update = store.update;
    store.update = async () => {
      throw new Error("EBUSY: jobs.json");
    };
    try {
      await world.open();
    } finally {
      store.update = update;
    }
    current = onA;
    if (newer) await world.open();
    await world.resumer.tick();
    assert.equal(world.sent.length, 0, "not due yet");
    const restarted = await codexRoutes(() => onA);
    await deliver(restarted, "manual");
    assert.equal(restarted.sent.length, newer ? 1 : 0);
  });
}

test("a missed opening does not hide a later CLI change after restart", async () => {
  let source = "codex";
  const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "", ANTHROPIC_BASE_URL: "" };
  const config = {
    get: async () => ({ config: { providers: { team: { extends: source, env } } } }),
  };
  const options = { provider: "team", settings: () => DEFAULT_PROVIDER_SETTINGS };
  const first = await codexRoutes(() => "native", options);
  Object.assign(first.raw, { config });
  await first.stop();
  assert.ok((await store.list())[0]?.identity);
  source = "claude";
  await first.open();
  source = "codex";
  const restarted = await codexRoutes(() => "native", options);
  Object.assign(restarted.raw, { config });
  await deliver(restarted, "auto");
  assert.equal(restarted.sent.length, 0);
  assert.equal((await store.list())[0]?.state, "pending");
});

for (const scenario of [
  "same CLI",
  "round trip",
  "restart between",
  "restart after",
  "restart before",
  "reopen",
  "before stop",
] as const) {
  test(`refresh CLI evidence after a missed open: ${scenario}`, async () => {
    let source = "codex";
    const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "", ANTHROPIC_BASE_URL: "" };
    const config = {
      get: async () => ({ config: { providers: { team: { extends: source, env } } } }),
    };
    const start = async () => {
      const world = await codexRoutes(() => "native", {
        provider: "team",
        settings: () => DEFAULT_PROVIDER_SETTINGS,
      });
      Object.assign(world.raw, { config });
      return world;
    };
    let world = await start();
    if (scenario !== "before stop") {
      await world.stop();
      assert.ok((await store.list())[0]?.identity);
    }
    if (scenario === "restart before") world = await start();
    if (scenario !== "same CLI") source = "claude";
    await world.open("refresh");
    if (scenario === "restart between") world = await start();
    source = "codex";
    await world.open("refresh");
    if (scenario === "before stop") await world.stop();
    if (scenario === "restart after") world = await start();
    if (scenario === "reopen") await world.open();
    await deliver(world, "auto");
    const allowed = scenario === "same CLI" || scenario === "reopen";
    assert.equal(world.sent.length, allowed ? 1 : 0);
    if (!allowed) assert.equal((await store.list())[0]?.state, "pending");
  });
}

test("refresh CLI evidence cannot establish a gateway opening", async () => {
  const world = await codexRoutes(() => onA);
  await world.open("refresh");
  await world.stop();
  await deliver(world, "auto");
  assert.equal(world.sent.length, 0);
  assert.equal((await store.list())[0]?.state, "pending");
  assert.equal((await store.list())[0]?.identity, undefined);
});

for (const { phase, opening, changed, expected } of [
  { phase: "prompt", opening: "missed", changed: true, expected: 0 },
  { phase: "prompt", opening: "missed", changed: false, expected: 1 },
  { phase: "prompt", opening: "observed", changed: true, expected: 0 },
  { phase: "prompt", opening: "observed", changed: false, expected: 1 },
  { phase: "prompt", opening: "recalled", changed: true, expected: 0 },
  { phase: "prompt", opening: "recalled", changed: false, expected: 1 },
  { phase: "recovery", opening: "missed", changed: true, expected: 0 },
  { phase: "recovery", opening: "missed", changed: false, expected: 1 },
  { phase: "outage", opening: "missed", changed: true, expected: 0 },
] as const) {
  test(
    `native delivery respects CLI evidence during ${phase} (${opening} opening, changed ${changed})`,
    { timeout: 10000 },
    async () => {
      let source = "codex";
      let interrupted = false;
      const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "", ANTHROPIC_BASE_URL: "" };
      const config = {
        get: async () => ({ config: { providers: { team: { extends: source, env } } } }),
      };
      const start = async (): Promise<Awaited<ReturnType<typeof codexRoutes>>> => {
        const world: Awaited<ReturnType<typeof codexRoutes>> = await codexRoutes(() => "native", {
          provider: "team",
          settings: () => DEFAULT_PROVIDER_SETTINGS,
          readResumeSettings: async () => {
            if (
              phase === "prompt" &&
              !interrupted &&
              (await store.list())[0]?.state === "sending"
            ) {
              interrupted = true;
              if (changed) source = "claude";
              await world.stop();
            }
            return DEFAULT_RESUME_SETTINGS;
          },
        });
        Object.assign(world.raw, { config });
        return world;
      };
      let world = await start();
      if (opening !== "missed") await world.open();
      await world.stop();
      assert.ok((await store.list())[0]?.identity);
      if (opening === "recalled") world = await start();
      if (phase !== "prompt") {
        const list = store.list;
        store.list = async () => {
          if (interrupted && phase !== "outage") return list();
          interrupted = true;
          throw new Error("EACCES: jobs.json");
        };
        try {
          world = await start();
          if (changed) source = "claude";
          if (phase === "outage") await world.open("refresh");
        } finally {
          store.list = list;
        }
        if (phase !== "outage") await world.open("refresh");
        source = "codex";
        world = await start();
        await world.open("refresh");
      }
      await deliver(world, "auto");
      assert.ok(interrupted);
      assert.equal(world.sent.length, expected);
      if (!expected) assert.equal((await store.list())[0]?.state, "pending");
    },
  );
}

test("recovering after a failed startup read never retires a live claim", async () => {
  const first = await codexRoutes(() => "native");
  await first.open();
  await first.stop();
  const list = store.list;
  let failed = false;
  let checked = false;
  store.list = async () => {
    if (failed) return list();
    failed = true;
    throw new Error("EACCES: jobs.json");
  };
  let world: Awaited<ReturnType<typeof codexRoutes>>;
  try {
    world = await codexRoutes(() => "native", {
      readResumeSettings: async () => {
        if ((await list())[0]?.state === "sending") {
          await world.resumer.recover();
          checked = true;
        }
        return DEFAULT_RESUME_SETTINGS;
      },
    });
  } finally {
    store.list = list;
  }
  await deliver(world, "auto");
  assert.ok(failed && checked);
  assert.equal(world.sent.length, 1);
  assert.equal((await list())[0]?.state, "sent");
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

for (const phase of ["pending overload", "claimed overload", "stop inspection"] as const) {
  for (const changed of [false, true]) {
    test(
      `a CLI sampled during ${phase} counts even if no stop is planned (changed ${changed})`,
      { timeout: 10000 },
      async () => {
        const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "", ANTHROPIC_BASE_URL: "" };
        let source = "codex";
        let next: string | undefined;
        const config = {
          get: async () => {
            const snapshot = { config: { providers: { team: { extends: source, env } } } };
            if (next) {
              source = next;
              next = undefined;
            }
            return snapshot;
          },
        };
        let observed = false;
        const interrupt = async () => {
          observed = true;
          if (phase === "stop inspection") {
            next = changed ? "claude" : "codex";
            await world.stop();
          } else {
            source = changed ? "claude" : "codex";
            next = "codex";
            const outcome = failed(changed ? "API Error: 529 Overloaded" : CAPACITY);
            await world.resumer.onTurnEnded(turnEnded("a1", "team", outcome), world.api);
          }
          assert.equal(next, undefined);
          source = "codex";
        };
        const world: Awaited<ReturnType<typeof codexRoutes>> = await codexRoutes(() => "native", {
          provider: "team",
          settings: () => DEFAULT_PROVIDER_SETTINGS,
          readResumeSettings: async () => {
            if (!observed && (await store.list())[0]?.state === "sending") await interrupt();
            return labs;
          },
        });
        Object.assign(world.raw, { config });
        await world.open();
        await world.stop();
        if (phase === "pending overload") await interrupt();
        await deliver(world, "auto");
        assert.ok(observed);
        assert.equal(world.sent.length, changed ? 0 : 1);
        if (changed) assert.equal((await store.list())[0]?.state, "pending");
      },
    );
  }
}

for (const sample of ["overload", "schedule", "inspection"] as const) {
  for (const { opening, reason, changed, restart, expected } of [
    { opening: true, reason: "refresh", changed: true, restart: false, expected: 0 },
    { opening: false, reason: "refresh", changed: true, restart: true, expected: 0 },
    { opening: true, reason: "refresh", changed: false, restart: false, expected: 1 },
    { opening: true, reason: "resume", changed: true, restart: false, expected: 1 },
  ] as const) {
    test(
      `late CLI sample at ${sample} across ${reason} (open ${opening}, changed ${changed})`,
      { timeout: 10000 },
      async () => {
        const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "", ANTHROPIC_BASE_URL: "" };
        const options = {
          provider: "team",
          settings: () => DEFAULT_PROVIDER_SETTINGS,
          readResumeSettings: async () => labs,
        };
        const world = await codexRoutes(() => "native", options);
        let phase = "normal";
        const config = {
          get: async () => {
            const source = phase === "sample" && changed ? "claude" : "codex";
            const snapshot = { config: { providers: { team: { extends: source, env } } } };
            if (phase === "sample") {
              phase = "returned";
              await world.open(reason);
            } else if (phase === "schedule") phase = "sample";
            return snapshot;
          },
        };
        Object.assign(world.raw, { config });
        if (opening) await world.open();
        await world.stop();
        const [original] = await store.list();
        assert.ok(original?.identity);
        phase = sample === "inspection" ? "schedule" : "sample";
        if (sample === "overload") {
          const outcome = failed(changed ? "API Error: 529 Overloaded" : CAPACITY);
          await world.resumer.onTurnEnded(turnEnded("a1", "team", outcome), world.api);
        } else await world.stop();
        assert.equal(phase, "returned");
        assert.equal(
          (await store.list())[0]?.id,
          original.id,
          "a stale stop cannot replace the reservation",
        );
        const delivery = restart ? await codexRoutes(() => "native", options) : world;
        Object.assign(delivery.raw, { config });
        await deliver(delivery, "auto");
        assert.equal(delivery.sent.length, expected);
        if (!expected) assert.equal((await store.list())[0]?.state, "pending");
      },
    );
  }
}

test("an ordinary login can resume on a provider named constructor", async () => {
  const provider = "constructor";
  const world = await codexRoutes(() => "native", {
    provider,
    settings: () => DEFAULT_PROVIDER_SETTINGS,
  });
  const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "" };
  const config = {
    get: async () => ({ config: { providers: { [provider]: { extends: "codex", env } } } }),
  };
  Object.assign(world.raw, { config });
  await world.open();
  await world.stop();
  await deliver(world, "manual");
  assert.equal(world.sent.length, 1);
});

for (const lookup of ["unsupported", "same", "no settings"] as const) {
  test(`a live stop during prompt reading distinguishes an unsupported CLI from no sample (${lookup})`, async () => {
    let checking = false;
    let sampled = false;
    let interrupted = false;
    const env = { CODEX_HOME: join(dir, "codex"), OPENAI_BASE_URL: "" };
    const config = {
      get: async () => {
        if (checking) sampled = true;
        const source = checking && lookup !== "same" ? "other" : "codex";
        return { config: { providers: { team: { extends: source, env } } } };
      },
    };
    const world: Awaited<ReturnType<typeof codexRoutes>> = await codexRoutes(() => "native", {
      provider: "team",
      settings: () => (checking && lookup === "no settings" ? null : DEFAULT_PROVIDER_SETTINGS),
      readResumeSettings: async () => {
        if (!interrupted && (await store.list())[0]?.state === "sending") {
          interrupted = true;
          checking = true;
          try {
            await world.stop();
          } finally {
            checking = false;
          }
        }
        return DEFAULT_RESUME_SETTINGS;
      },
    });
    Object.assign(world.raw, { config });
    await world.open();
    await world.stop();
    await deliver(world, "auto");
    assert.ok(interrupted);
    assert.equal(sampled, lookup !== "no settings");
    assert.equal(world.sent.length, lookup === "unsupported" ? 0 : 1);
    if (lookup === "unsupported") assert.equal((await store.list())[0]?.state, "pending");
  });
}

async function pooledCodex(limits: unknown[] = []) {
  const a = "https://a.example/backend-api/codex";
  const b = "https://b.example/backend-api/codex";
  let url = a;
  const config = () => ({
    model_provider: "pool",
    model_providers: { pool: { base_url: url, env_key: "POOL_KEY" } },
  });
  const requests: string[] = [];
  let duringSnapshot: (() => Promise<void>) | undefined;
  const readSubscription = createSubscriptionReader({
    codex: async () => {
      const snapshot = { account: null, config: { config: config() } };
      const run = duringSnapshot;
      duringSnapshot = undefined;
      await run?.();
      return snapshot;
    },
    fetch: async (request) => {
      requests.push(String(request));
      return new Response(JSON.stringify({ limits }));
    },
  });
  let settings: ProviderSettings = {
    ...DEFAULT_PROVIDER_SETTINGS,
    trustedGateways: { codex: { cli: "codex", urls: [a, b] } },
  };
  const agent = { provider: "codex", cwd: dir, model: "gpt-5" };
  let handoff: { remaining: number; before: boolean; restore: boolean } | undefined;
  const revokeOnRead = (remaining: number, before: boolean, restore = false) => {
    handoff = { remaining, before, restore };
  };
  let conflicts = 0;
  let afterClaim = 0;
  const conflictAtFinalRead = (count: number) => {
    afterClaim = count;
  };
  const world = await setup(
    { a1: agent },
    {
      readSubscription,
      readResumeSettings: async () => {
        conflicts = afterClaim;
        afterClaim = 0;
        return null;
      },
      readSettings: async (): Promise<ProviderSettings> => {
        const snapshot = settings;
        if (conflicts > 0) {
          const url = "https://other.example/" + conflicts--;
          settings = {
            ...settings,
            trustedGateways: { ...settings.trustedGateways, other: { cli: "codex", urls: [url] } },
          };
          world.resumer.providerSettingsChanged(settings);
        }
        if (handoff && --handoff.remaining === 0) {
          const restore = handoff.restore;
          const remove = () => {
            settings = DEFAULT_PROVIDER_SETTINGS;
            world.resumer.providerSettingsChanged(settings);
            if (restore) {
              settings = snapshot;
              world.resumer.providerSettingsChanged(settings);
            }
          };
          if (handoff.before) queueMicrotask(remove);
          else queueMicrotask(() => queueMicrotask(remove));
        }
        return snapshot;
      },
      readCodexConfig: async () => ({ config: config() }),
    },
  );
  const env = { OPENAI_BASE_URL: "", POOL_KEY: "fixture" };
  Object.assign(world.raw, {
    config: { get: async () => ({ config: { providers: { codex: { env } } } }) },
  });
  const open = () =>
    world.resumer.rememberSession(
      { ...codexOpen, cwd: dir, reason: "resume", env: { OPENAI_BASE_URL: "" } },
      world.api,
    );
  const revoke = async (restore = false) => {
    const previous = settings;
    settings = DEFAULT_PROVIDER_SETTINGS;
    await world.resumer.reconcileProviders();
    if (restore) {
      settings = previous;
      await world.resumer.reconcileProviders();
    }
  };
  const revokeAtSnapshot = (restore = false) => {
    duringSnapshot = () => revoke(restore);
  };
  return {
    world,
    agent,
    requests,
    open,
    conflictAtFinalRead,
    revokeOnRead,
    revoke,
    revokeAtSnapshot,
    select: (pool: "a" | "b") => {
      url = pool === "a" ? a : b;
    },
  };
}

for (const route of ["same", "changed", "unbound"] as const) {
  test(`codex-lb usage is read only for the stop's bound route (${route})`, async () => {
    const { world, requests, open, select } = await pooledCodex();
    if (route === "unbound") select("b");
    await open();
    select("a");
    await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), world.api);
    const [job] = await store.list();
    assert.ok(job);
    assert.equal(Boolean(job.identity), route !== "unbound");
    assert.deepEqual(requests, []);
    if (route === "changed") select("b");
    await open();
    await deliver(world, "auto");
    assert.equal(world.sent.length, route === "same" ? 1 : 0);
    if (route === "changed") assert.equal((await history.list())[0]?.reason, "account_changed");
    if (route === "unbound")
      assert.deepEqual(
        (await store.list()).map((row) => row.identity),
        [undefined],
      );
    assert.deepEqual(requests, route === "same" ? ["https://a.example/v1/usage"] : []);
  });
}

for (const origin of ["missed opening", "scan", "witnessed", "scan after open"] as const) {
  test(`codex-lb usage can schedule an untimed stop only in its observed session (${origin})`, async () => {
    const reset = "2026-10-06T12:00:00.000Z";
    const { world, agent, requests, open } = await pooledCodex([
      {
        limit_type: "credits",
        limit_window: "5h",
        max_value: 450,
        current_value: 450,
        remaining_value: 0,
        reset_at: reset,
        model_filter: null,
        source: "aggregate",
      },
    ]);
    const message = "You've hit your usage limit.";
    const witnessed = origin === "witnessed";
    if (witnessed || origin === "scan after open") await open();
    if (origin.startsWith("scan")) {
      Object.assign(agent, { status: "error", lastError: message });
      await world.resumer.scan(world.api);
    } else {
      await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(message)), world.api);
    }
    const [job] = await store.list();
    assert.ok(job);
    assert.deepEqual(requests, witnessed ? ["https://a.example/v1/usage"] : []);
    assert.equal(Boolean(job.identity), witnessed);
    assert.equal(job.resetAt, witnessed ? reset : null);
    if (!witnessed) assert.equal(job.waiting, "auth");
    assert.equal(world.sent.length, 0);
  });
}

for (const scan of [true, false]) {
  test(`an untimed Claude gateway stop needs a live observation even after open (scan ${scan})`, async () => {
    const env = { CLAUDE_CONFIG_DIR: join(dir, "claude"), ANTHROPIC_BASE_URL: GATEWAY_A };
    const settings: ProviderSettings = {
      ...DEFAULT_PROVIDER_SETTINGS,
      trustedGateways: { claude: { cli: "claude", urls: [GATEWAY_A] } },
    };
    const agent = { provider: "claude", cwd: dir, model: "claude-opus-4-6" };
    const { raw, api, resumer } = await setup(
      { a1: agent },
      {
        readSettings: async () => settings,
        readSubscription: createSubscriptionReader({
          run: async () => {
            throw new Error("unexpected CLI probe");
          },
        }),
      },
    );
    Object.assign(raw, {
      config: { get: async () => ({ config: { providers: { claude: { env } } } }) },
    });
    await resumer.rememberSession({ ...codexOpen, provider: "claude", cwd: dir, env: {} }, api);
    const message = "Claude usage limit reached";
    if (scan) {
      Object.assign(agent, { status: "error", lastError: message });
      await resumer.scan(api);
    } else {
      await resumer.onTurnEnded(turnEnded("a1", "claude", failed(message)), api);
    }
    const [job] = await store.list();
    assert.ok(job);
    assert.equal(Boolean(job.identity), !scan);
    assert.equal(job.waiting, scan ? "auth" : undefined);
  });
}

for (const phase of ["planning", "auto"] as const) {
  test(`revoking trust during a Codex snapshot prevents the pooled request (${phase})`, async () => {
    const { world, requests, open, revokeAtSnapshot } = await pooledCodex();
    await open();
    const stop = (message: string) =>
      world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(message)), world.api);
    if (phase !== "planning") await stop(CODEX_LIMIT);
    revokeAtSnapshot();
    if (phase === "planning") await stop("You've hit your usage limit.");
    else await deliver(world, phase);
    assert.deepEqual(requests, []);
    assert.equal(world.sent.length, 0);
    assert.deepEqual(await store.list(), []);
    if (phase !== "planning") assert.equal((await history.list())[0]?.reason, "api_route");
  });
}

test("a restored trust list defers the pooled request until a fresh check", async () => {
  const { world, requests, open, revokeAtSnapshot } = await pooledCodex();
  await open();
  await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), world.api);
  const before = await store.list();
  revokeAtSnapshot(true);
  await deliver(world, "auto");
  assert.deepEqual(requests, []);
  assert.equal(world.sent.length, 0);
  assert.deepEqual(await store.list(), before);
  await deliver(world, "auto");
  assert.deepEqual(requests, ["https://a.example/v1/usage"]);
  assert.equal(world.sent.length, 1);
});

for (const change of ["none", "restored", "removed", "restored with notice"] as const) {
  test(`writing a gateway plan uses only quota that still has the original trust (${change})`, async () => {
    const reset = "2026-10-06T12:00:00.000Z";
    const { world, requests, open, revoke } = await pooledCodex([
      {
        limit_type: "credits",
        limit_window: "5h",
        max_value: 450,
        current_value: 450,
        remaining_value: 0,
        reset_at: reset,
        model_filter: null,
        source: "aggregate",
      },
    ]);
    await open();
    const notice = change === "restored with notice";
    const update = store.update.bind(store);
    let intercepted = false;
    store.update = async (...args) => {
      if (!intercepted && (notice || requests.length)) {
        intercepted = true;
        if (change !== "none") await revoke(change !== "removed");
      }
      return update(...args);
    };
    await world.resumer.onTurnEnded(
      turnEnded("a1", "codex", failed(notice ? CODEX_LIMIT : "You've hit your usage limit.")),
      world.api,
    );
    assert.ok(intercepted);
    assert.equal(requests.length, notice ? 0 : 1);
    const [job] = await store.list();
    if (change === "removed") return assert.equal(job, undefined);
    assert.ok(job?.identity);
    if (notice) return assert.equal(job.dueAt, CODEX_DUE);
    if (change === "none") return assert.equal(job.resetAt, reset);
    assert.deepEqual(
      [job.waiting, job.resetAt, job.dueAt],
      ["usage", null, new Date(START.getTime() + 15 * MINUTE).toISOString()],
    );
  });
}

for (const phase of ["planning", "auto"] as const) {
  for (const before of [true, false]) {
    test(`a settings handoff cannot pair old gateway trust with a new revision (${phase}, before observation ${before})`, async () => {
      const { world, requests, open, revokeOnRead } = await pooledCodex();
      await open();
      const stop = (message: string) =>
        world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(message)), world.api);
      if (phase === "planning") {
        revokeOnRead(2, before);
        await stop("You've hit your usage limit.");
      } else {
        await stop(CODEX_LIMIT);
        revokeOnRead(1, before);
        await deliver(world, phase);
      }
      assert.deepEqual(requests, []);
      assert.equal(world.sent.length, 0);
      assert.deepEqual(await store.list(), []);
      if (phase !== "planning") assert.equal((await history.list())[0]?.reason, "api_route");
    });
  }
}

for (const provider of ["codex", "claude"] as const) {
  for (const removed of [true, false]) {
    test(`a recognized gateway without a model at admission (${provider}, removed ${removed})`, async () => {
      const agent = { provider, cwd: dir };
      let settings: ProviderSettings = {
        ...DEFAULT_PROVIDER_SETTINGS,
        trustedGateways: { [provider]: { cli: provider, urls: [GATEWAY_A] } },
      };
      const config = { model_provider: "pool", model_providers: { pool: { base_url: GATEWAY_A } } };
      const { raw, api, resumer } = await setup(
        { a1: agent },
        {
          readSettings: async () => settings,
          readSubscription: createSubscriptionReader({
            codex: async () => ({ account: null, config: { config } }),
          }),
          readCodexConfig: async () => ({ config }),
        },
      );
      const env = {
        OPENAI_BASE_URL: "",
        ANTHROPIC_BASE_URL: GATEWAY_A,
        CLAUDE_CONFIG_DIR: join(dir, "claude"),
      };
      Object.assign(raw, {
        config: { get: async () => ({ config: { providers: { [provider]: { env } } } }) },
      });
      await resumer.rememberSession({ ...codexOpen, cwd: dir, provider, env: {} }, api);
      const update = store.update.bind(store);
      store.update = async (...args) => {
        if (removed) {
          settings = DEFAULT_PROVIDER_SETTINGS;
          resumer.providerSettingsChanged(settings);
        }
        return update(...args);
      };
      await resumer.onTurnEnded(turnEnded("a1", provider, failed(CODEX_LIMIT)), api);
      assert.deepEqual(
        (await store.list()).map((row) => [row.identity, row.dueAt]),
        removed ? [] : [[undefined, CODEX_DUE]],
      );
    });
  }
}

test("a settings handoff remembers a trust change undone before observation", async () => {
  const { world, requests, open, revokeOnRead } = await pooledCodex();
  await open();
  await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), world.api);
  const before = await store.list();
  revokeOnRead(1, true, true);
  await deliver(world, "auto");
  assert.deepEqual(requests, []);
  assert.equal(world.sent.length, 0);
  assert.deepEqual(await store.list(), before);
  await deliver(world, "auto");
  assert.equal(world.sent.length, 1);
});

for (const conflicts of [1, 2]) {
  test(`the final settings read must settle before a claimed send (conflicting reads ${conflicts})`, async () => {
    const { world, open, conflictAtFinalRead } = await pooledCodex();
    await open();
    await world.resumer.onTurnEnded(turnEnded("a1", "codex", failed(CODEX_LIMIT)), world.api);
    const before = await store.list();
    conflictAtFinalRead(conflicts);
    await deliver(world, "auto");
    if (conflicts === 2) {
      assert.equal(world.sent.length, 0);
      assert.deepEqual(await store.list(), before);
      await deliver(world, "auto");
    }
    assert.equal(world.sent.length, 1);
  });
}

const MANUAL_CODEX: ProviderSettings = {
  ...DEFAULT_PROVIDER_SETTINGS,
  manualProviders: ["codex"],
};

const switches = async () =>
  (await store.list()).map((job) => [job.agentId, job.enabled, !!job.waitingForYou]);

/** A resumer started on the same files, as after a daemon restart. */
async function restarted(
  world: Pick<Awaited<ReturnType<typeof setup>>, "api" | "readSubscription">,
  readSettings: () => Promise<ProviderSettings> = async () => MANUAL_CODEX,
) {
  const resumer = createResumer({
    store: createJobStore(join(dir, "jobs.json")),
    history,
    now: () => clock,
    readSettings,
    readResumeSettings: async () => labs,
    readSubscription: world.readSubscription,
  });
  await resumer.attach(world.api);
  return resumer;
}

/** The first turn's stop, and the same stop reported again, which plans the reservation once more. */
const limitStop = (agentId = "a1", message = CODEX_LIMIT) =>
  turnEnded(agentId, "codex", failed(message));
const LATER_LIMIT = "You've hit your usage limit. Upgrade to Pro or try again in 4 hours.";

test("a Manual provider's resume waits past its time, over replanning and a restart, until Resume now", async () => {
  const world = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX },
  );
  const { api, sent } = world;
  await world.resumer.onTurnEnded(limitStop(), api);
  assert.deepEqual(await switches(), [["a1", false, true]]);
  assert.equal((await world.resumer.listScheduled(api))[0]?.waitingForYou, true);

  await world.resumer.onTurnEnded(limitStop("a1", LATER_LIMIT), api);
  assert.equal((await store.list())[0]?.dueAt, "2026-10-06T07:02:00.000Z");
  assert.deepEqual(await switches(), [["a1", false, true]]);

  const pin = await pinOf(store, "a1");
  const waits = await store.list();
  const target = "2026-10-08T03:00:00.000Z";
  const refusesLate = async (resumer: typeof world.resumer) => {
    const late = { resumeNowOnly: true };
    assert.deepEqual(await resumer.setEnabled("a1", pin, true), { changed: false, ...late });
    assert.deepEqual(await resumer.reschedule("a1", pin, target), {
      changed: false,
      reason: "changed",
      ...late,
    });
    assert.equal(await resumer.setAllEnabled(true, [{ agentId: "a1", ...pin }]), 0);
    for (const old of [
      { ...pin, dueAt: "2026-10-06T05:02:00.000Z" },
      { ...pin, id: "replaced" },
    ]) {
      assert.deepEqual(await resumer.setEnabled("a1", old, true), { changed: false });
      assert.deepEqual(await resumer.reschedule("a1", old, target), {
        changed: false,
        reason: "changed",
      });
    }
    await resumer.tick();
    assert.deepEqual(await store.list(), waits);
    assert.deepEqual(sent, []);
    assert.deepEqual(await recorded(), []);
  };
  clock = new Date("2026-10-06T07:02:00.000Z");
  await refusesLate(world.resumer);
  advance(24 * 60 * MINUTE);
  await world.resumer.tick();
  const resumer = await restarted(world);
  await refusesLate(resumer);
  advance(2 * 24 * 60 * MINUTE);
  await refusesLate(resumer);

  assert.deepEqual(await resumer.resumeNow(api, "a1", pin), { result: "sent" });
  await resumer.tick();
  assert.equal(sent.length, 1);
  assert.deepEqual(await recorded(), ["a1 continued (manual)"]);
});

test("a waiting resume turned on before its time continues once at that time, also once planned again", async () => {
  const world = await setup(
    { a1: { provider: "codex" }, a2: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX },
  );
  const { api, sent } = world;
  const continued = async (...agentIds: string[]) => {
    assert.deepEqual(
      sent.map((message) => message.agentId),
      agentIds,
    );
    assert.deepEqual(
      await recorded(),
      agentIds.map((agentId) => `${agentId} continued`),
    );
  };
  await world.resumer.onTurnEnded(limitStop("a1"), api);
  await world.resumer.onTurnEnded(limitStop("a2"), api);
  assert.deepEqual(await world.resumer.setEnabled("a1", await pinOf(store, "a1"), true), {
    changed: true,
  });
  await continued();
  assert.equal(
    (await world.resumer.reschedule("a2", await pinOf(store, "a2"), "2026-10-06T06:00:00.000Z"))
      .changed,
    true,
  );
  await continued();
  await world.resumer.onTurnEnded(limitStop("a1", LATER_LIMIT), api);
  await continued();
  const resumer = await restarted(world);
  await continued();
  await resumer.reconcileProviders();
  await continued();
  assert.deepEqual((await switches()).sort(), [
    ["a1", true, false],
    ["a2", true, false],
  ]);
  assert.deepEqual((await store.list()).map((job) => [job.agentId, job.dueAt]).sort(), [
    ["a1", "2026-10-06T07:02:00.000Z"],
    ["a2", "2026-10-06T06:00:00.000Z"],
  ]);

  for (const [time, ...agentIds] of [
    ["2026-10-06T05:02:00.000Z"],
    ["2026-10-06T05:59:59.999Z"],
    ["2026-10-06T06:00:00.000Z", "a2"],
    ["2026-10-06T06:00:00.000Z", "a2"],
    ["2026-10-06T07:01:59.999Z", "a2"],
    ["2026-10-06T07:02:00.000Z", "a2", "a1"],
    ["2026-10-06T07:02:00.000Z", "a2", "a1"],
  ] as const) {
    clock = new Date(time);
    await resumer.tick();
    await continued(...agentIds);
  }
});

test("a Manual resume switched off is skipped at its time; turning all off leaves waiting ones waiting", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" }, a2: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX },
  );
  await resumer.onTurnEnded(limitStop("a1"), api);
  await resumer.onTurnEnded(limitStop("a2"), api);
  await resumer.setEnabled("a1", await pinOf(store, "a1"), true);
  await resumer.setEnabled("a1", await pinOf(store, "a1"), false);
  const waiting = { agentId: "a2", ...(await pinOf(store, "a2")) };
  assert.equal(await resumer.setAllEnabled(false, [waiting]), 0);

  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 skipped"]);
  assert.deepEqual(await switches(), [["a2", false, true]]);
});

test("a message cancels a waiting resume, and so does a due check of an archived agent", async () => {
  const { api, sent, resumer, agents } = await setup(
    { a1: { provider: "codex" }, a2: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX },
  );
  await resumer.onTurnEnded(limitStop("a1"), api);
  await resumer.onTurnEnded(limitStop("a2"), api);
  agents.set("a1", { provider: "codex", lastUserMessageAt: "2026-10-06T04:00:00.000Z" });
  await resumer.onTurnStarted({ id: "a1", provider: "codex" }, api);
  agents.set("a2", { provider: "codex", archivedAt: "2026-10-06T04:00:00.000Z" });
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/new_message", "a2 canceled/archived"]);
});

test("a late Resume now that a check holds leaves the resume waiting, and nothing sends it later", async () => {
  let check: SubscriptionCheck = ready;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX, readSubscription: async () => check },
  );
  await resumer.onTurnEnded(limitStop(), api);
  advance(3 * 60 * MINUTE);
  const before = await store.list();
  for (const [held, result] of [
    [{ ...ready, status: "limited" }, "used_up"],
    [unknownCheck(), "unverified"],
  ] as Array<[SubscriptionCheck, string]>) {
    check = held;
    assert.equal(
      (await resumer.resumeNow(api, "a1", await pinOf(store, "a1"))).result,
      result,
      result,
    );
    check = ready;
    await resumer.tick();
    assert.deepEqual(sent, [], result);
    assert.deepEqual(await switches(), [["a1", false, true]], result);
    assert.equal((await store.list())[0]?.dueAt, before[0]?.dueAt, result);
  }
});

test("a change to Manual holds the enabled limit resumes once, and Automatic releases none", async () => {
  let selection = DEFAULT_PROVIDER_SETTINGS;
  const world = await setup(
    { on: { provider: "codex" }, off: { provider: "codex" }, busy: { provider: "codex" } },
    { readSettings: async () => selection, readResumeSettings: async () => labs },
  );
  const { api, sent, resumer } = world;
  await resumer.onTurnEnded(limitStop("on"), api);
  await resumer.onTurnEnded(limitStop("off"), api);
  await resumer.onTurnEnded(turnEnded("busy", "codex", failed(CAPACITY)), api);
  await resumer.setEnabled("off", await pinOf(store, "off"), false);
  const sorted = async () => (await switches()).sort();

  selection = MANUAL_CODEX;
  await resumer.reconcileProviders();
  const converted = [
    ["busy", true, false],
    ["off", false, false],
    ["on", false, true],
  ];
  assert.deepEqual(await sorted(), converted);

  await resumer.setEnabled("on", await pinOf(store, "on"), true);
  selection = { ...MANUAL_CODEX, resumeBackground: true };
  await resumer.reconcileProviders();
  await (await restarted(world, async () => selection)).reconcileProviders();
  assert.deepEqual((await sorted())[2], ["on", true, false]);

  await resumer.setEnabled("on", await pinOf(store, "on"), false);
  selection = DEFAULT_PROVIDER_SETTINGS;
  await resumer.reconcileProviders();
  assert.deepEqual((await sorted())[2], ["on", false, false]);
  assert.deepEqual(sent, []);
});

test("Automatic leaves waiting resumes waiting, and a later change to Manual holds what was turned on", async () => {
  let selection = MANUAL_CODEX;
  const { api, resumer } = await setup(
    { a1: { provider: "codex" }, a2: { provider: "codex" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(limitStop("a1"), api);
  await resumer.onTurnEnded(limitStop("a2"), api);
  await resumer.setEnabled("a2", await pinOf(store, "a2"), true);
  selection = DEFAULT_PROVIDER_SETTINGS;
  await resumer.reconcileProviders();
  assert.deepEqual((await switches()).sort(), [
    ["a1", false, true],
    ["a2", true, false],
  ]);
  selection = MANUAL_CODEX;
  await resumer.reconcileProviders();
  assert.deepEqual((await switches()).sort(), [
    ["a1", false, true],
    ["a2", false, true],
  ]);
});

test("a change to Manual made while the plugin was off is applied before anything is sent", async () => {
  const world = await setup({ a1: { provider: "codex" } });
  await world.resumer.onTurnEnded(limitStop(), world.api);
  advance(3 * 60 * MINUTE);
  await restarted(world);
  assert.deepEqual(world.sent, []);
  assert.deepEqual(await switches(), [["a1", false, true]]);
});

test("a due check holds a resume that the change to Manual has not reached", async () => {
  let selection = DEFAULT_PROVIDER_SETTINGS;
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => selection },
  );
  await resumer.onTurnEnded(limitStop(), api);
  selection = MANUAL_CODEX;
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.deepEqual(sent, []);
  assert.deepEqual(await switches(), [["a1", false, true]]);
});

test("a resume planned while the choice changes follows the new choice", async () => {
  for (const [before, after, expected] of [
    [DEFAULT_PROVIDER_SETTINGS, MANUAL_CODEX, [["a1", false, true]]],
    [MANUAL_CODEX, DEFAULT_PROVIDER_SETTINGS, [["a1", true, false]]],
  ] as const) {
    await rm(join(dir, "jobs.json"), { force: true });
    let selection: ProviderSettings = before;
    const { api, resumer } = await setup(
      { a1: { provider: "codex", workspaceId: "wks-1" } },
      {
        readSettings: async () => selection,
        duringWorkspaceRead: async () => {
          selection = after;
        },
      },
    );
    await resumer.onTurnEnded(limitStop(), api);
    assert.deepEqual(await switches(), expected);
  }
});

/** Holds the first write of a reservation once `when` says so, until `release`. */
function holdWrite(when: () => Promise<boolean> = async () => true) {
  let reach!: () => void;
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const update = store.update.bind(store);
  let held = false;
  store.update = async (...args) => {
    if (!held && (await when()) && !held) {
      held = true;
      reach();
      await released;
    }
    return update(...args);
  };
  return { reached, release };
}

const OFF_CODEX: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] };
const AUTOMATIC_CODEX = DEFAULT_PROVIDER_SETTINGS;
const LATER_DUE = "2026-10-06T07:02:00.000Z";
const dueAtOf = async () => (await store.list())[0]?.dueAt;

/** A resumer whose settings `save` changes as Paseo does: stored, then announced, then cleaned up. */
async function withChoice(
  first: ProviderSettings,
  options: FakeOptions = {},
  agent: Partial<PaseoAgent> = {},
) {
  let selection: ProviderSettings | null = first;
  const world = await setup(
    { a1: { provider: "codex", ...agent } },
    { ...options, readSettings: async () => selection },
  );
  const announce = (next: ProviderSettings | null) => {
    selection = next;
    world.resumer.providerSettingsChanged(next);
  };
  const save = (next: ProviderSettings | null) => {
    announce(next);
    return world.resumer.reconcileProviders();
  };
  return { ...world, announce, save };
}

for (const [name, before, after, listed, expected] of [
  ["Manual, a new resume", AUTOMATIC_CODEX, MANUAL_CODEX, false, ["a1", false, true]],
  ["Automatic, a new resume", MANUAL_CODEX, AUTOMATIC_CODEX, false, ["a1", true, false]],
  ["Automatic, a listed resume", MANUAL_CODEX, AUTOMATIC_CODEX, true, ["a1", false, true]],
] as const) {
  test(`a new resume follows the choice saved while its planning finishes, a listed one keeps its state (${name})`, async () => {
    const { api, sent, resumer, save } = await withChoice(before);
    if (listed) await resumer.onTurnEnded(limitStop(), api);
    const write = holdWrite(async () => (await dueAtOf()) === LATER_DUE);
    const planning = resumer.onTurnEnded(limitStop("a1", LATER_LIMIT), api);
    await write.reached;
    await save(after);
    assert.deepEqual(await switches(), [["a1", false, true]]);
    write.release();
    await planning;
    assert.deepEqual(await switches(), [expected]);
    assert.equal(await dueAtOf(), LATER_DUE);
    assert.deepEqual(sent, []);
    assert.deepEqual(await recorded(), []);
  });
}

for (const on of [true, false]) {
  test(`the user's switch made after Manual was applied stays when the planning finishes (${on ? "on" : "off"})`, async () => {
    const { api, resumer, save } = await withChoice(AUTOMATIC_CODEX);
    const write = holdWrite(async () => (await dueAtOf()) !== undefined);
    const planning = resumer.onTurnEnded(limitStop(), api);
    await write.reached;
    await save(MANUAL_CODEX);
    await resumer.setEnabled("a1", await pinOf(store, "a1"), true);
    if (!on) await resumer.setEnabled("a1", await pinOf(store, "a1"), false);
    write.release();
    await planning;
    assert.deepEqual(await switches(), [["a1", on, false]]);
    await resumer.reconcileProviders();
    assert.deepEqual(await switches(), [["a1", on, false]]);
  });
}

for (const [name, before, after, expected, results] of [
  ["Manual", AUTOMATIC_CODEX, MANUAL_CODEX, [["a1", false, true]], []],
  ["Automatic", MANUAL_CODEX, AUTOMATIC_CODEX, [["a1", true, false]], []],
  ["Off", AUTOMATIC_CODEX, OFF_CODEX, [], ["a1 canceled/provider_off"]],
] as const) {
  test(`a choice whose clean-up finds no resume yet applies once it is written (${name})`, async () => {
    const { api, resumer, save } = await withChoice(before);
    const write = holdWrite();
    const planning = resumer.onTurnEnded(limitStop(), api);
    await write.reached;
    await save(after);
    assert.deepEqual(await store.list(), []);
    write.release();
    await planning;
    assert.deepEqual(await switches(), expected);
    assert.deepEqual(await recorded(), results);
  });
}

const BACKGROUND_ON: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: true };

for (const [name, old, next, background] of [
  ["Manual, then Automatic", MANUAL_CODEX, AUTOMATIC_CODEX, false],
  ["Manual, then unreadable", MANUAL_CODEX, null, false],
  ["Off, then Automatic", OFF_CODEX, AUTOMATIC_CODEX, false],
  ["background off, then on", AUTOMATIC_CODEX, BACKGROUND_ON, true],
] as const) {
  test(`a clean-up overtaken by another choice changes nothing, and the resume is sent once at its time (${name})`, async () => {
    const { api, sent, resumer, announce, save } = await withChoice(
      background ? BACKGROUND_ON : AUTOMATIC_CODEX,
      background ? { backgroundWorkspaces: ["wks-bg"] } : {},
      background ? { workspaceId: "wks-bg" } : {},
    );
    await resumer.onTurnEnded(limitStop(), api);
    const planned = await store.list();
    const write = holdWrite();
    const cleaning = save(old);
    await write.reached;
    await save(next);
    write.release();
    await cleaning;
    assert.deepEqual(await store.list(), planned);
    announce(next ?? AUTOMATIC_CODEX);
    clock = new Date(CODEX_DUE);
    await resumer.tick();
    await resumer.tick();
    assert.equal(sent.length, 1);
  });
}

for (const [name, first, old, background] of [
  ["Manual", AUTOMATIC_CODEX, MANUAL_CODEX, "never"],
  ["Off", AUTOMATIC_CODEX, OFF_CODEX, "never"],
  ["background off", BACKGROUND_ON, AUTOMATIC_CODEX, "planned"],
  ["background off, moved there since", BACKGROUND_ON, AUTOMATIC_CODEX, "since"],
] as const) {
  test(`a due check overtaken by another choice leaves the resume to the next check (${name})`, async () => {
    const backgroundWorkspaces = background === "planned" ? ["wks-1"] : [];
    const { api, sent, resumer, announce, save } = await withChoice(
      first,
      { backgroundWorkspaces },
      { workspaceId: "wks-1" },
    );
    await resumer.onTurnEnded(limitStop(), api);
    const planned = await store.list();
    if (background === "since") backgroundWorkspaces.push("wks-1");
    clock = new Date(CODEX_DUE);
    announce(old);
    const write = holdWrite();
    const checking = resumer.tick();
    await write.reached;
    await save(first);
    write.release();
    await checking;
    assert.deepEqual(await store.list(), planned);
    assert.deepEqual(sent, []);
    await resumer.tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(await recorded(), ["a1 continued"]);
  });
}

for (const [name, old] of [
  ["Manual", MANUAL_CODEX],
  ["Off", OFF_CODEX],
] as const) {
  test(`settings that change while they are being read apply neither in a clean-up nor in a due check (${name})`, async () => {
    let selection: ProviderSettings = AUTOMATIC_CODEX;
    let onRead: (() => void) | undefined;
    const { api, sent, resumer } = await setup(
      { a1: { provider: "codex" } },
      {
        readSettings: async () => {
          const answer = selection;
          onRead?.();
          return answer;
        },
      },
    );
    /** The next read still answers with `old`, and Automatic is announced before that answer arrives. */
    const overtaken = () => {
      selection = old;
      onRead = () => {
        onRead = undefined;
        selection = AUTOMATIC_CODEX;
        resumer.providerSettingsChanged(AUTOMATIC_CODEX);
      };
    };
    await resumer.onTurnEnded(limitStop(), api);
    const planned = await store.list();
    overtaken();
    await resumer.reconcileProviders();
    assert.equal(onRead, undefined);
    assert.deepEqual(await store.list(), planned);
    clock = new Date(CODEX_DUE);
    overtaken();
    await resumer.tick();
    assert.equal(onRead, undefined);
    assert.deepEqual([await store.list(), sent, await recorded()], [planned, [], []]);
    await resumer.tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(await recorded(), ["a1 continued"]);
  });
}

test("another provider's choice changed while the continue prompt is read does not hold the send", async () => {
  let claimed = false;
  const { api, sent, resumer, announce } = await withChoice(AUTOMATIC_CODEX, {
    readResumeSettings: async () => {
      if ((await store.list())[0]?.state === "sending") {
        claimed = true;
        announce({ ...DEFAULT_PROVIDER_SETTINGS, manualProviders: ["claude"] });
      }
      return DEFAULT_RESUME_SETTINGS;
    },
  });
  await resumer.onTurnEnded(limitStop(), api);
  clock = new Date(CODEX_DUE);
  await resumer.tick();
  assert.equal(claimed, true);
  assert.equal(sent.length, 1);
  assert.deepEqual(await recorded(), ["a1 continued"]);
});

for (const mode of ["due check", "Resume now"] as const) {
  test(`a background switch turned off and on again during the last checks keeps the resume for the next attempt (${mode})`, async () => {
    let onRefresh: (() => void) | undefined;
    let refreshes = 0;
    const { api, sent, resumer, announce, save } = await withChoice(
      BACKGROUND_ON,
      {
        backgroundWorkspaces: ["wks-bg"],
        duringAgentRefresh: async () => {
          refreshes += 1;
          if (refreshes === 2) onRefresh?.();
        },
      },
      { workspaceId: "wks-bg" },
    );
    await resumer.onTurnEnded(limitStop(), api);
    const planned = await store.list();
    const pin = await pinOf(store, "a1");
    clock = new Date(CODEX_DUE);
    const attempt = () =>
      mode === "due check" ? resumer.tick() : resumer.resumeNow(api, "a1", pin);
    refreshes = 0;
    onRefresh = () => announce(AUTOMATIC_CODEX);
    const write = holdWrite();
    const checking = attempt();
    await write.reached;
    assert.equal(refreshes, 2);
    await save(BACKGROUND_ON);
    write.release();
    const answer = await checking;
    if (mode === "Resume now") assert.deepEqual(answer, { result: "changed" });
    assert.deepEqual(await store.list(), planned);
    assert.deepEqual(sent, []);
    assert.deepEqual(await recorded(), []);
    await attempt();
    assert.equal(sent.length, 1);
  });
}

test("a stop after a Manual resume was sent waits again", async () => {
  const { api, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX },
  );
  await resumer.onTurnEnded(limitStop(), api);
  await resumer.resumeNow(api, "a1", await pinOf(store, "a1"));
  await resumer.onTurnEnded(limitStop(), api);
  const [job] = await store.list();
  assert.equal(job?.attempts, 1);
  assert.deepEqual(await switches(), [["a1", false, true]]);
});

test("under Manual an overload retry starts on, and keeps that switch as a limit resume", async () => {
  const { api, sent, resumer } = await setup(
    { a1: { provider: "codex" } },
    { readSettings: async () => MANUAL_CODEX, readResumeSettings: async () => labs },
  );
  await resumer.onTurnEnded(turnEnded("a1", "codex", failed(CAPACITY)), api);
  assert.deepEqual(await switches(), [["a1", true, false]]);
  await resumer.onTurnEnded(limitStop(), api);
  await resumer.reconcileProviders();
  assert.equal((await store.list())[0]?.kind, undefined);
  assert.deepEqual(await switches(), [["a1", true, false]]);
  advance(3 * 60 * MINUTE);
  await resumer.tick();
  assert.equal(sent.length, 1);
});

test("turning a Manual provider off cancels its waiting resumes, and a startup scan under Manual waits", async () => {
  let selection = MANUAL_CODEX;
  const world = await setup(
    {
      a1: {
        provider: "codex",
        status: "error",
        lastError: CODEX_LIMIT,
        updatedAt: START.toISOString(),
      },
    },
    { readSettings: async () => selection },
  );
  assert.deepEqual(await switches(), [["a1", false, true]]);
  selection = { ...MANUAL_CODEX, disabledProviders: ["codex"] };
  await world.resumer.reconcileProviders();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(await recorded(), ["a1 canceled/provider_off"]);
});

test("dismissing a waiting resume removes it without sending, and no restart reserves that stop again", async () => {
  const stopped = {
    provider: "codex",
    status: "error" as const,
    lastError: CODEX_LIMIT,
    updatedAt: START.toISOString(),
  };
  const world = await setup({ a1: stopped }, { readSettings: async () => MANUAL_CODEX });
  const pin = await pinOf(store, "a1");
  advance(3 * 60 * MINUTE);
  assert.equal(await world.resumer.dismiss("a1", { ...pin, dueAt: clock.toISOString() }), false);
  assert.equal(await world.resumer.dismiss("a1", pin), true);
  await (await restarted(world)).tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(world.sent, []);
  assert.deepEqual(
    (await history.list()).map((entry) => [entry.outcome, entry.dismissed]),
    [["skipped", true]],
  );
});

test("only a resume that waits for the user can be dismissed", async () => {
  const { api, sent, resumer } = await setup({ a1: { provider: "codex" } });
  await resumer.onTurnEnded(limitStop(), api);
  const planned = await store.list();
  const pin = await pinOf(store, "a1");
  assert.equal(await resumer.dismiss("a1", pin), false);
  assert.deepEqual(await store.list(), planned);

  assert.deepEqual(await resumer.setEnabled("a1", pin, false), { changed: true });
  const off = await store.list();
  assert.equal(await resumer.dismiss("a1", await pinOf(store, "a1")), false);
  assert.deepEqual(await store.list(), off);
  assert.deepEqual(await switches(), [["a1", false, false]]);
  assert.deepEqual(await recorded(), []);

  clock = new Date("2026-10-06T05:02:00.000Z");
  await resumer.tick();
  assert.deepEqual(await store.list(), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(await recorded(), ["a1 skipped"]);
  assert.deepEqual(
    (await history.list()).map((entry) => [entry.outcome, !!entry.dismissed]),
    [["skipped", false]],
  );
});
