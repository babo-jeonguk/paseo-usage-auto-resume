import assert from "node:assert/strict";
import test from "node:test";
import type { AgentTimelineItem, PaseoAgent } from "./paseo-types";
import type { ResumerApi } from "./resumer";
import { classifyQueue, createHostObserver, laterTimestamp, type QueueListResultLike } from "./observation";

const T1 = "2026-10-06T02:00:00.000Z";
const T2 = "2026-10-06T02:05:00.000Z";
const T3 = "2026-10-06T02:10:00.000Z";

const agent = (fields: Partial<PaseoAgent> = {}): PaseoAgent => ({
  id: "a1",
  provider: "claude",
  status: "idle",
  updatedAt: T1,
  lastUserMessageAt: T1,
  pendingPermissions: [],
  attentionReason: null,
  archivedAt: null,
  activeTurn: null,
  ...fields,
}) as PaseoAgent;

interface FakeHostOptions {
  timelineEntries?: Array<{ item: AgentTimelineItem; seqStart: number; timestamp?: string }>;
  timelineAgent?: PaseoAgent;
  onTimelineRead?: () => void;
  timelineError?: Error;
  timelinePageError?: string;
  queue?: QueueListResultLike;
  queueError?: Error;
  omitQueue?: boolean;
  onQueueList?: () => Promise<void> | void;
}

function fakeApi(options: FakeHostOptions = {}) {
  let queueCalls = 0;
  let timelineCalls = 0;
  const api = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async () => {
            timelineCalls += 1;
            options.onTimelineRead?.();
            if (options.timelineError) throw options.timelineError;
            if (options.timelinePageError) return { error: options.timelinePageError, entries: [] };
            return {
              error: null,
              entries: options.timelineEntries ?? [],
              ...(options.timelineAgent ? { agent: options.timelineAgent } : {}),
            };
          },
        },
        ...(options.omitQueue ? {} : {
          queue: {
            list: async () => {
              queueCalls += 1;
              await options.onQueueList?.();
              if (options.queueError) throw options.queueError;
              return options.queue ?? { held: false, items: [] };
            },
          },
        }),
      }),
    },
  } as unknown as ResumerApi;
  return { api, queueCalls: () => queueCalls, timelineCalls: () => timelineCalls };
}

test("laterTimestamp picks the later valid ISO timestamp and ignores null or invalid values", () => {
  assert.equal(laterTimestamp(null, null), null);
  assert.equal(laterTimestamp(undefined, T1), T1);
  assert.equal(laterTimestamp(T1, undefined), T1);
  assert.equal(laterTimestamp(T1, T2), T2);
  assert.equal(laterTimestamp(T2, T1), T2);
  assert.equal(laterTimestamp("not-a-date", T1), T1);
  assert.equal(laterTimestamp(T1, "not-a-date"), T1);
  assert.equal(laterTimestamp("bad", "also-bad"), null);
});

test("classifyQueue orders provider_switch > user_message > pending > empty", () => {
  assert.equal(classifyQueue({ held: false, items: [] }), "empty");
  assert.equal(classifyQueue({ held: true, items: [] }), "empty");
  assert.equal(
    classifyQueue({
      held: false,
      items: [
        { sender: { kind: "agent_notification" }, held: false },
        { sender: { kind: "user" }, held: false, providerSwitch: { provider: "codex" } },
      ],
    }),
    "provider_switch",
  );
  assert.equal(
    classifyQueue({
      held: true,
      items: [
        { sender: { kind: "agent_message" }, held: true },
        { sender: { kind: "user" }, held: true },
      ],
    }),
    "user_message",
  );
  assert.equal(
    classifyQueue({
      held: false,
      items: [{ sender: { kind: "agent_notification" }, held: false }],
    }),
    "pending",
  );
  assert.equal(
    classifyQueue({
      held: true,
      items: [{ sender: { kind: "agent_message" }, held: true }],
    }),
    "pending",
  );
});

test("readTimeline sorts entries by seqStart, finds the latest user_message timestamp, and handles errors", async () => {
  const observer = createHostObserver();
  const { api } = fakeApi({
    timelineEntries: [
      { seqStart: 3, timestamp: T3, item: { type: "assistant_message", text: "done" } },
      { seqStart: 2, timestamp: T2, item: { type: "user_message", text: "second" } },
      { seqStart: 1, timestamp: T1, item: { type: "user_message", text: "first" } },
    ],
  });
  const tail = await observer.readTimeline(api, "a1");
  assert.deepEqual(tail.items.map((item) => item.type), ["user_message", "user_message", "assistant_message"]);
  assert.equal(tail.lastUserMessageAt, T2);
  assert.equal(tail.ok, true);

  // Per-agent timeline page error falls back to empty tail marked unavailable.
  const pageFail = fakeApi({ timelinePageError: "unavailable" });
  assert.deepEqual(await observer.readTimeline(pageFail.api, "a1"), { items: [], lastUserMessageAt: null, agent: null, ok: false });

  // Per-agent thrown error falls back marked unavailable, while connection-closed propagates.
  const thrown = fakeApi({ timelineError: new Error("agent missing") });
  assert.deepEqual(await observer.readTimeline(thrown.api, "a1"), { items: [], lastUserMessageAt: null, agent: null, ok: false });

  const closed = fakeApi({ timelineError: new Error("Daemon client closed") });
  await assert.rejects(() => observer.readTimeline(closed.api, "a1"), /Daemon client closed/);
});

test("observeForDelivery synthesizes timeline timestamps, adopts fresher timeline agent snapshots, and flags unreadable timelines", async () => {
  const observer = createHostObserver();
  const { api } = fakeApi({
    timelineEntries: [
      { seqStart: 1, timestamp: T1, item: { type: "user_message", text: "first" } },
      { seqStart: 2, timestamp: T2, item: { type: "user_message", text: "sent before crash" } },
    ],
  });
  const obs = await observer.observeForDelivery(api, agent({ lastUserMessageAt: T1 }), { resumeOnStartup: false });
  assert.equal(obs.lastUserMessageAt, T2);
  assert.equal(obs.queue, "empty");
  assert.equal(obs.recovering, false);
  assert.equal(obs.timelineUnavailable, false);

  // Fresher agent snapshot returned by Paseo 0.19 timeline.refetch() supersedes the earlier snapshot.
  const switched = fakeApi({
    timelineAgent: agent({ provider: "codex", attentionReason: "permission" }),
    queue: { held: false, items: [{ sender: { kind: "user" } }] },
  });
  const switchedObs = await observer.observeForDelivery(switched.api, agent({ provider: "claude" }), { resumeOnStartup: false });
  assert.equal(switchedObs.agent.provider, "codex");
  assert.equal(switchedObs.agent.attentionReason, "permission");
  assert.equal(switched.queueCalls(), 0, "provider switch on timeline page skips queue read");

  // Subagent link on timeline page also skips queue read.
  const subagentPage = fakeApi({
    timelineAgent: agent({ provider: "claude", labels: { "paseo.parent-agent-id": "parent-1" } }),
    queue: { held: false, items: [{ sender: { kind: "user" } }] },
  });
  const subagentObs = await observer.observeForDelivery(subagentPage.api, agent({ provider: "claude" }), { resumeOnStartup: false });
  assert.equal(subagentObs.agent.labels?.["paseo.parent-agent-id"], "parent-1");
  assert.equal(subagentPage.queueCalls(), 0, "subagent on timeline page skips queue read");

  // Unreadable timeline during delivery marks timelineUnavailable so delivery holds instead of sending on a stale snapshot.
  const unreadable = fakeApi({ timelinePageError: "SQLITE_BUSY" });
  const unreadableObs = await observer.observeForDelivery(unreadable.api, agent(), { resumeOnStartup: false });
  assert.equal(unreadableObs.timelineUnavailable, true);
});

test("observeForDelivery falls back on hosts without queue support and fails closed on 0.19+ reconnect or transient errors", async () => {
  const observer = createHostObserver();

  // Older SDK without `.queue` (Paseo 0.16–0.18.2)
  const noQueue = fakeApi({ omitQueue: true });
  assert.equal((await observer.observeForDelivery(noQueue.api, agent(), { resumeOnStartup: false })).queue, "empty");

  // RPC-level unsupported error degrades to empty without caching.
  const unsupportedRpc = fakeApi({ queueError: new Error("unknown request") });
  assert.equal((await observer.observeForDelivery(unsupportedRpc.api, agent(), { resumeOnStartup: false })).queue, "empty");

  // Paseo 0.19+ client-side negotiation error ("Update the host...") during reconnect fails closed as pending
  // even on the very first attempt, and recovers on the next check once server info arrives.
  const reconnectingOpts: FakeHostOptions = {
    queueError: new Error("Update the host to view or manage an agent's message queue."),
  };
  const reconnecting = fakeApi(reconnectingOpts);
  assert.equal(
    (await observer.observeForDelivery(reconnecting.api, agent(), { resumeOnStartup: false })).queue,
    "pending",
    "reconnect negotiation error on a 0.19+ SDK holds delivery even before any queue read has succeeded",
  );
  reconnectingOpts.queueError = undefined;
  reconnectingOpts.queue = { held: false, items: [{ sender: { kind: "user" } }] };
  assert.equal((await observer.observeForDelivery(reconnecting.api, agent(), { resumeOnStartup: false })).queue, "user_message");
  assert.equal(reconnecting.queueCalls(), 2, "reconnect recovery re-enables queue checks on the same API instance");

  // Subsequent reconnect on the same API also fails closed as pending.
  reconnectingOpts.queueError = new Error("Update the host to view or manage an agent's message queue.");
  assert.equal(
    (await observer.observeForDelivery(reconnecting.api, agent(), { resumeOnStartup: false })).queue,
    "pending",
    "known queue-capable host hitting reconnect negotiation holds delivery on the current attempt",
  );

  // Transient error on a 0.19+ host (including DaemonRpcError with requestType=agent.queue.sync.request)
  // fails closed as pending and never caches the host as unsupported.
  const transient = fakeApi({
    queueError: Object.assign(new Error("SQLITE_BUSY requestType=agent.queue.sync.request code=INTERNAL"), { name: "DaemonRpcError" }),
  });
  assert.equal((await observer.observeForDelivery(transient.api, agent(), { resumeOnStartup: false })).queue, "pending");
  assert.equal((await observer.observeForDelivery(transient.api, agent(), { resumeOnStartup: false })).queue, "pending");
  assert.equal(transient.queueCalls(), 2, "transient RPC error with agent.queue requestType does not cache unsupported host");

  // Single-request timeout on a 0.19+ host fails closed as pending rather than closing the connection.
  const timedOut = fakeApi({
    queueError: Object.assign(new Error("No response to agent.queue.sync.request after 30000ms"), {
      name: "DaemonConnectionError",
      code: "DAEMON_REQUEST_TIMEOUT",
    }),
  });
  assert.equal((await observer.observeForDelivery(timedOut.api, agent(), { resumeOnStartup: false })).queue, "pending");
  assert.equal((await observer.observeForDelivery(timedOut.api, agent(), { resumeOnStartup: false })).queue, "pending");
  assert.equal(timedOut.queueCalls(), 2, "request timeout does not cache unsupported host");

  // Connection closed propagates.
  const closed = fakeApi({ queueError: new Error("Transport not connected") });
  await assert.rejects(() => observer.observeForDelivery(closed.api, agent(), { resumeOnStartup: false }), /Transport not connected/);
  const lost = fakeApi({
    queueError: Object.assign(new Error("Connection lost"), { name: "DaemonConnectionError", code: "DAEMON_CONNECTION_LOST" }),
  });
  await assert.rejects(() => observer.observeForDelivery(lost.api, agent(), { resumeOnStartup: false }), /Connection lost/);
});

test("external interactive session resume arms provider-scoped startup-recovery grace and launch isolation", async () => {
  let clock = new Date(T1);
  const observer = createHostObserver({ now: () => clock });
  const { api } = fakeApi();

  // Non-resume, history, or subagent opens do not arm recovery grace or capture launch.
  observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "interactive", reason: "create", env: {} });
  observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "history", reason: "resume", env: {} });
  observer.onSessionOpened({
    agentId: "a1",
    provider: "claude",
    purpose: "interactive",
    reason: "resume",
    env: { CLAUDE_CODE_OAUTH_TOKEN: "sub-tok" },
    labels: { "paseo.parent-agent-id": "parent-1" },
  });
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "claude" }), { resumeOnStartup: true })).recovering, false);
  assert.equal(observer.launchFor("a1", "claude", undefined).tokens?.CLAUDE_CODE_OAUTH_TOKEN, undefined);

  // Plugin's own send opening a closed agent does not arm recovery grace for that provider,
  // and overlapping sends own independent markers.
  const endFirst = observer.beginSend("a1", "claude");
  const endSecond = observer.beginSend("a1", "claude");
  endFirst();
  observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "interactive", reason: "resume", env: {} });
  endSecond();
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "claude" }), { resumeOnStartup: true })).recovering, false);

  // An external interactive resume arriving during a timeline read MUST arm startup-recovery grace
  // (never suppressed, because Paseo's open hook cannot distinguish a concurrent restart recovery).
  const recoveryDuringTimeline = fakeApi({
    onTimelineRead: () => {
      observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "interactive", reason: "resume", env: {} });
    },
  });
  assert.equal((await observer.observeForDelivery(recoveryDuringTimeline.api, agent({ provider: "claude", status: "closed" }), { resumeOnStartup: true })).recovering, true);

  // External interactive resume arms grace for its provider while resumeOnStartup is enabled.
  observer.onSessionOpened({
    agentId: "a1",
    provider: "codex",
    purpose: "interactive",
    reason: "resume",
    env: { CODEX_ACCESS_TOKEN: "codex-tok" },
  });
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: false })).recovering, false);
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: true })).recovering, true);
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "claude" }), { resumeOnStartup: true })).recovering, false);

  // Stale events from another provider never clear the active provider's grace or read its launch.
  observer.onTurnStarted("a1", "claude");
  const endStaleTurn = observer.beginTurnEnd("a1", "claude");
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: true })).turnActive, false);
  endStaleTurn();
  observer.onAgentClosed("a1", "claude");
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: true })).recovering, true);
  assert.equal(observer.launchFor("a1", "claude", undefined).tokens, undefined);
  const codexLaunch = observer.launchFor("a1", "codex", undefined);
  assert.equal(codexLaunch.tokens?.CODEX_ACCESS_TOKEN, "codex-tok");

  // Same-provider turn activity clears grace while preserving remembered launch; in-flight turn-end holds delivery until settled.
  observer.onTurnStarted("a1", "codex");
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: true })).recovering, false);
  assert.equal(observer.launchFor("a1", "codex", undefined).tokens?.CODEX_ACCESS_TOKEN, "codex-tok");
  const endLiveTurn = observer.beginTurnEnd("a1", "codex");
  const postStartSeq = observer.turnSequence();
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: true, sinceTurnSeq: postStartSeq })).turnActive, true);
  assert.equal(observer.isHoldingDelivery(agent({ provider: "codex" }), { resumeOnStartup: false, sinceTurnSeq: postStartSeq }), true);
  endLiveTurn();
  assert.equal(observer.isHoldingDelivery(agent({ provider: "codex" }), { resumeOnStartup: false, sinceTurnSeq: postStartSeq }), false);

  // A matching turn starting while observeForDelivery awaits queue.list() reports turnActive: true
  // even after it clears recovery grace, whereas a stale old-provider turn start does not.
  const staleDuringQueue = fakeApi({
    onQueueList: () => { observer.onTurnStarted("a1", "claude"); },
  });
  const staleObs = await observer.observeForDelivery(staleDuringQueue.api, agent({ provider: "codex" }), { resumeOnStartup: true });
  assert.equal(staleObs.turnActive, false);

  const recoveryDuringQueue = fakeApi({
    onQueueList: () => {
      observer.onSessionOpened({ agentId: "a1", provider: "codex", purpose: "interactive", reason: "resume", env: {} });
      observer.onTurnStarted("a1", "codex");
    },
  });
  const liveObs = await observer.observeForDelivery(recoveryDuringQueue.api, agent({ provider: "codex" }), { resumeOnStartup: true });
  assert.equal(liveObs.recovering, false);
  assert.equal(liveObs.turnActive, true);

  // isHoldingDelivery covers both active startup-recovery grace and any turn started since the sequence.
  const seq = observer.turnSequence();
  assert.equal(observer.isHoldingDelivery(agent({ provider: "codex" }), { resumeOnStartup: true, sinceTurnSeq: seq }), false);
  observer.onSessionOpened({ agentId: "a1", provider: "codex", purpose: "interactive", reason: "resume", env: {} });
  assert.equal(observer.isHoldingDelivery(agent({ provider: "codex" }), { resumeOnStartup: true, sinceTurnSeq: seq }), true);
  assert.equal(observer.isHoldingDelivery(agent({ provider: "codex" }), { resumeOnStartup: false, sinceTurnSeq: seq }), false);
  observer.onTurnStarted("a1", "codex");
  assert.equal(observer.isHoldingDelivery(agent({ provider: "codex" }), { resumeOnStartup: false, sinceTurnSeq: seq }), true);

  // Opening a new provider supersedes both launch and grace while an open session keeps its launch.
  observer.onSessionOpened({ agentId: "a1", provider: "codex", purpose: "interactive", reason: "resume", env: { CODEX_ACCESS_TOKEN: "codex-tok-2" } });
  assert.equal(observer.launchFor("a1", "codex", undefined).tokens?.CODEX_ACCESS_TOKEN, "codex-tok-2");
  observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "interactive", reason: "create", env: { CLAUDE_CODE_OAUTH_TOKEN: "claude-tok" } });
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "codex" }), { resumeOnStartup: true })).recovering, false);
  assert.equal(observer.launchFor("a1", "codex", undefined).tokens, undefined);
  assert.equal(observer.launchFor("a1", "claude", undefined).tokens?.CLAUDE_CODE_OAUTH_TOKEN, "claude-tok");

  // Archive drops both launch and grace.
  observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "interactive", reason: "resume", env: { CLAUDE_CODE_OAUTH_TOKEN: "claude-tok" } });
  observer.onAgentArchived("a1");
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "claude" }), { resumeOnStartup: true })).recovering, false);
  assert.equal(observer.launchFor("a1", "claude", undefined).tokens, undefined);

  // Expires automatically after 45s.
  observer.onSessionOpened({ agentId: "a1", provider: "claude", purpose: "interactive", reason: "resume", env: {} });
  clock = new Date(clock.getTime() + 44_999);
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "claude" }), { resumeOnStartup: true })).recovering, true);
  clock = new Date(clock.getTime() + 1);
  assert.equal((await observer.observeForDelivery(api, agent({ provider: "claude" }), { resumeOnStartup: true })).recovering, false);
});
