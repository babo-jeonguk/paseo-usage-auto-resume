import type { AgentTimelineItem, PaseoAgent, PaseoApi } from "./paseo-types";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { ACCOUNT_CHANGED, agentGate, API_ROUTE, canceled, turnAction, turnEventOf, type Cancellation, type Gate, type Outcome, type TurnEvent } from "./decisions";
import { claimed, isSameJob, noted, pinned, postponed, replan, replanOverload, rescheduled, sent, switched, verified, type Pin, type Plan } from "./reservation";
import { detectOverloadStop } from "./overload";
import { detectLimitStop } from "./limit";
import type { HistoryRow, RescheduleResult, ResumeNowResult, ScheduledJob, SetNoteResult, Waiting } from "../shared/rpc";
import type { HistoryStore } from "./history";
import type { JobStore, ResumeJob } from "./store";
import { createSubscriptionReader, subscriptionModel, unknownCheck, type LaunchContext, type SubscriptionCheck, type SubscriptionReader } from "./subscription";
import { RETRY_DELAYS_MS, rescheduleWindow } from "../shared/schedule";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type UsageSource } from "../shared/settings";
import { cliFor, providerLabels } from "./providers";
import { isExhausted } from "./quota";
import { continuePrompt, DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { readBackground } from "./background";
import { isConnectionClosed, throwIfConnectionClosed } from "./connection";
import { isSubagent } from "./subagent";
import { createHostObserver, laterTimestamp, type SessionLaunch, type SessionOpenLike, type TimelineTail } from "./observation";

/** Kept for callers that compare against the built-in prompt; sends go through `continuePrompt`. */
export const CONTINUE_PROMPT = DEFAULT_CONTINUE_PROMPT;

/** Startup scan looks at agents active this recently; older stops are left to the user. */
const SCAN_WINDOW_MS = 12 * 3_600_000;

export type ResumerApi = Pick<PaseoApi, "agents" | "config" | "providers" | "workspaces">;
type TurnEnded = PluginHookEvents["agent.turn.after"];

function log(message: string): void {
  console.log(`[usage-auto-resume] ${message}`);
}

const titleOf = (agent: Pick<PaseoAgent, "title">): string | null => agent.title?.trim() || null;

function exhaustedReset(check: SubscriptionCheck, at: Date): Date | null {
  const times = (check.windows ?? []).filter(isExhausted).map((w) => w.resetAt ? Date.parse(w.resetAt) : NaN);
  // Every applicable exhausted window must have a known future reset.
  return times.length && times.every((time) => Number.isFinite(time) && time > at.getTime()) ? new Date(Math.max(...times)) : null;
}

/** What the account says about sending now, before the notice's stated reset is considered. */
type UsageHold =
  | { kind: "ready" }
  | { kind: "used_up"; renews: Date | null }
  | { kind: "unverified"; waiting: Waiting };

function usageHold(check: SubscriptionCheck, at: Date): UsageHold {
  if (check.auth !== "subscription") return { kind: "unverified", waiting: "auth" };
  if (check.status === "limited") return { kind: "used_up", renews: exhaustedReset(check, at) };
  if (check.status !== "ready") return { kind: "unverified", waiting: "usage" };
  return { kind: "ready" };
}

/**
 * Without a reset in the notice, the applicable usage windows decide when to continue.
 * Credits and spending notices are limit stops like any other.
 */
function planFor(check: SubscriptionCheck, at: Date): Plan {
  const hold = usageHold(check, at);
  switch (hold.kind) {
    case "unverified":
      return { kind: "check", waiting: hold.waiting };
    case "used_up":
      return hold.renews ? { kind: "reset", resetAt: hold.renews } : { kind: "check", waiting: "usage" };
    case "ready":
      return { kind: "retry" };
  }
}

const providerOff = (provider: string) => canceled("provider_off", `automatic resume is turned off for ${provider}`);
const backgroundOff = () => canceled("background_off", "automatic resume is turned off for background agents");
const subagentCanceled = () => canceled("subagent", "subagents are managed by their parent agent");

/** The tick's attempt at a due job, or Resume now's on the user's request. */
type DeliverMode = "auto" | "manual";

/**
 * What one delivery attempt did. `skipped` (turned off at its time) and `postponed` (moved to
 * when its usage renews or can be checked again) belong to the tick alone.
 */
type Delivery = ResumeNowResult | { result: "skipped" } | { result: "postponed" };

/**
 * When a held continue can go: the used-up window's renewal, or a reset the notice stated, which
 * counts once the account is verified even while its usage is not. Null leaves only a check.
 */
function renewalFor(hold: UsageHold, stated: Date | null): Date | null {
  switch (hold.kind) {
    case "used_up":
      return hold.renews;
    case "unverified":
      return hold.waiting === "auth" ? null : stated;
    case "ready":
      return stated;
  }
}

/** What an attempt reports when the row is no longer the one it was given. */
const staleResult = (row: ResumeJob | null | undefined): ResumeNowResult =>
  row?.state === "sending" ? { result: "sending" } : { result: "changed" };

/** The stop a settled turn leaves for `schedule()` to plan once its Phase 1 write persisted. */
interface PendingPlan {
  agent: PaseoAgent;
  resetAt: Date | null;
  observedAt: Date;
  overload: boolean;
  seenRowId: string | null;
  timelineUserMessageAt?: string | null;
}


/**
 * Detects usage-limit stops, keeps one durable resume job per agent, and continues the same
 * agent once its limit resets. Paseo hands plugins an API only inside hooks and RPCs, so the
 * tick waits until a hook has attached it.
 */
export function createResumer(options: {
  store: JobStore;
  /** Where final results are recorded; without one nothing is kept. */
  history?: HistoryStore;
  now?: () => Date;
  random?: () => number;
  /** Null means unreadable settings: wait instead of enabling the public defaults. */
  readSettings?: () => Promise<ProviderSettings | null>;
  /**
   * Null means unreadable settings. A continue still goes with the built-in prompt; overload
   * retries are neither made nor canceled until the Labs switch can be read.
   */
  readResumeSettings?: () => Promise<ResumeSettings | null>;
  readSubscription?: SubscriptionReader;
}) {
  const { store } = options;
  const history: HistoryStore = options.history ?? { list: async () => [], append: async () => {} };
  const now = options.now ?? (() => new Date());
  const observer = createHostObserver({ now });
  const readSettings = options.readSettings ?? (async () => DEFAULT_PROVIDER_SETTINGS);
  const readResumeSettings = async (): Promise<ResumeSettings | null> => {
    try { return await (options.readResumeSettings?.() ?? DEFAULT_RESUME_SETTINGS); }
    catch { return null; }
  };
  /** The Labs overload switch; null while it cannot be read. */
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  const random = options.random ?? Math.random;
  let paseo: ResumerApi | null = null;
  let ticking = false;
  /** Monotonic sequence across turn starts, turn ends, and scans so older events never overwrite newer decisions. */
  let eventSeq = 0;
  const settledTurnSeq = new Map<string, Map<string, number>>();
  const confirmedProviderSeq = new Map<string, Map<string, number>>();
  const rowOriginSeq = new Map<string, { id: string; seq: number }>();
  /** Send-claim IDs whose turn already finished (or switched provider) before `send()` acknowledged. */
  const completedSendingIds = new Set<string>();

  function recordMaxSeq(map: Map<string, Map<string, number>>, agentId: string, provider: string | undefined, seq: number | undefined): void {
    if (seq === undefined || !provider) return;
    let byProvider = map.get(agentId);
    if (!byProvider) {
      byProvider = new Map();
      map.set(agentId, byProvider);
    }
    byProvider.set(provider, Math.max(byProvider.get(provider) ?? 0, seq));
  }

  const markTurnSettled = (agentId: string, provider: string | undefined, stopSeq: number | undefined) =>
    recordMaxSeq(settledTurnSeq, agentId, provider, stopSeq);

  const markProviderConfirmed = (agentId: string, provider: string | undefined, seq: number | undefined) =>
    recordMaxSeq(confirmedProviderSeq, agentId, provider, seq);

  function hasConfirmedOtherProvider(agentId: string, provider: string, seq: number): boolean {
    const confirmed = confirmedProviderSeq.get(agentId);
    if (!confirmed) return false;
    for (const [other, confirmedSeq] of confirmed) {
      if (other !== provider && seq < confirmedSeq) return true;
    }
    return false;
  }

  function isStaleTurn(agentId: string, provider: string | undefined, stopSeq: number | undefined): boolean {
    if (stopSeq === undefined || !provider) return false;
    if (stopSeq < (settledTurnSeq.get(agentId)?.get(provider) ?? 0)) return true;
    return hasConfirmedOtherProvider(agentId, provider, stopSeq);
  }

  const turnQueues = new Map<string, Promise<void>>();

  /** Serializes Phase 1 (timeline read + turn settlement) per agent in arrival order. */
  function serializeTurn<T>(agentId: string, run: () => Promise<T>): Promise<T> {
    const prev = turnQueues.get(agentId) ?? Promise.resolve();
    const result = prev.then(run);
    const tail = result.then(() => {}, () => {});
    turnQueues.set(agentId, tail);
    tail.finally(() => {
      if (turnQueues.get(agentId) === tail) turnQueues.delete(agentId);
    });
    return result;
  }

  const readSubscription = options.readSubscription ?? createSubscriptionReader();
  const inspect = async (api: ResumerApi, agent: PaseoAgent, source: UsageSource, at: Date, { launch, tokens }: SessionLaunch, mode?: "identity" | "usage") => {
    try { return await readSubscription(api, agent, source, at, launch, mode, tokens); }
    catch (error) {
      // An unreadable account is that check's fallback; a closed connection says nothing about it.
      throwIfConnectionClosed(error);
      return unknownCheck();
    }
  };

  /** Whether Paseo treats the agent as background; a workspace read failure is logged once. */
  const unreadableWorkspaces = new Set<string>();
  function isBackground(api: ResumerApi, agent: Pick<PaseoAgent, "id" | "background" | "workspaceId">): Promise<boolean> {
    return readBackground(api, agent, (workspaceId, error) => {
      if (unreadableWorkspaces.has(workspaceId)) return;
      unreadableWorkspaces.add(workspaceId);
      console.error(`[usage-auto-resume] could not read workspace ${workspaceId}; using the agent's own background flag`, String(error));
    });
  }

  /**
   * The session a check verified the reservation's account with. A token rotated for the same
   * account is saved with it, so a restart that only has the new token still recognizes it.
   */
  const verifiedLaunch = (check: SubscriptionCheck, launch: LaunchContext | undefined) => check.identity ? launch : undefined;

  function rememberSession(request: SessionOpenLike): void {
    observer.onSessionOpened(request);
  }

  async function loadAgent(api: ResumerApi, agentId: string): Promise<PaseoAgent | null> {
    return (await api.agents.ref(agentId).refresh())?.agent ?? null;
  }

  /** The CLI behind a provider that is turned on, or null when its agents are not resumed. */
  async function resumableSource(api: ResumerApi, provider: string, settings: ProviderSettings): Promise<UsageSource | null> {
    if (!isProviderOn(provider, settings)) return null;
    return cliFor((await api.config.get()).config, provider);
  }

  async function onTurnEnded(event: TurnEnded, api: ResumerApi): Promise<void> {
    const endTurn = observer.beginTurnEnd(event.agent.id, event.agent.provider);
    try {
      const { outcome } = event;
      const observedAt = now();
      const stopSeq = ++eventSeq;
      const pendingPlan = await serializeTurn(event.agent.id, async () => {
        if (isStaleTurn(event.agent.id, event.agent.provider, stopSeq)) return null;
        const subagent = isSubagent(event.agent);
        // Read the reservation before the timeline read so a replacement written meanwhile is never
        // mistaken for the row this turn-end saw, and so `timeline.agent` is causally after it.
        const seenRow = (await store.list()).find((job) => job.agentId === event.agent.id) ?? null;
        // A subagent is the parent's to resume, so its turn end is not inspected: with no row, or a
        // claim left sending, nothing is read or planned. A legacy row is still settled below.
        if (subagent && (!seenRow || seenRow.state === "sending")) return null;
        let stop = null;
        let overloaded = false;
        let timeline: TimelineTail | null = null;
        if (outcome.kind !== "canceled") {
          // The event carries an empty timeline, so the agent's own tail is read instead.
          timeline = await observer.readTimeline(api, event.agent.id);
          stop = detectLimitStop(outcome, timeline.items, observedAt);
          if (!stop) overloaded = await isOverloadStop(api, event, timeline.items);
        }
        const kind = turnEventOf(outcome.kind, !!stop, overloaded);
        return onTurn(api, event.agent.id, kind, stop || overloaded ? { resetAt: stop?.resetAt ?? null, observedAt } : undefined,
          { subagent, seenRow, stopSeq }, event.agent.provider, timeline ?? undefined);
      });
      if (!pendingPlan) return;
      // Phase 2 runs outside the per-agent queue so slow account/usage inspection never blocks
      // later turns or provider switches on the same agent.
      const settings = await readSettings();
      const source = settings && (await resumableSource(api, pendingPlan.agent.provider, settings));
      if (isStaleTurn(event.agent.id, pendingPlan.agent.provider, stopSeq)) return;
      if (source) await schedule(api, pendingPlan.agent, source, pendingPlan.resetAt, pendingPlan.observedAt,
        { origin: "turn", overload: pendingPlan.overload, seenRowId: pendingPlan.seenRowId, stopSeq }, pendingPlan.timelineUserMessageAt);
    } catch (error) {
      // A daemon stopping mid-turn decides nothing here; the same turn may be seen after a restart.
      if (isConnectionClosed(error)) return log("turn end stopped: the daemon connection closed");
      throw error;
    } finally {
      endTurn();
    }
  }

  /**
   * Overload is read on top of the turn event Labs off would see, so anything it cannot read
   * leaves that event: a finished turn still cancels and clears as without Labs.
   */
  async function isOverloadStop(api: ResumerApi, event: TurnEnded, timeline: readonly AgentTimelineItem[]): Promise<boolean> {
    try {
      if (!(await overloadRetry())) return false;
      const source = cliFor((await api.config.get()).config, event.agent.provider);
      return !!source && detectOverloadStop(event.outcome, timeline, source);
    } catch (error) {
      // An unreadable switch or CLI leaves the event Labs off would see; a closed connection
      // says nothing about it, so it stops the turn end instead.
      throwIfConnectionClosed(error);
      console.error(`[usage-auto-resume] could not check ${event.agent.id} for an overload`, String(error));
      return false;
    }
  }

  function onTurnStarted(agentId: string, api: ResumerApi, eventProvider?: string): Promise<void> {
    observer.onTurnStarted(agentId, eventProvider);
    const startSeq = ++eventSeq;
    const entrySwitchPromise = eventProvider
      ? (async () => {
        const agent = await loadAgent(api, agentId).catch((error) => {
          throwIfConnectionClosed(error);
          return null;
        });
        if (!agent || agent.provider !== eventProvider) return { ok: true as const };
        markProviderConfirmed(agentId, eventProvider, startSeq);
        let canceledRow = null as ResumeJob | null;
        let clearedProvider: string | undefined;
        let markedSendingProvider: string | undefined;
        await store.update(agentId, (current) => {
          canceledRow = null;
          clearedProvider = undefined;
          markedSendingProvider = undefined;
          if (!current || current.provider === eventProvider) return undefined;
          const origin = rowOriginSeq.get(agentId);
          if (origin && origin.id === current.id && origin.seq > startSeq) return undefined;
          if (current.state === "sending") {
            completedSendingIds.add(current.id);
            markedSendingProvider = current.provider;
            return undefined;
          }
          if (current.state === "pending") {
            canceledRow = current;
            return null;
          }
          if (current.state === "sent") {
            clearedProvider = current.provider;
            return null;
          }
          return undefined;
        });
        const retiredProvider = canceledRow?.provider ?? clearedProvider ?? markedSendingProvider;
        if (retiredProvider) markTurnSettled(agentId, retiredProvider, startSeq);
        if (canceledRow || clearedProvider) rowOriginSeq.delete(agentId);
        if (canceledRow) {
          const outcome = { ...canceled("provider_changed", `provider changed to ${eventProvider}`), title: titleOf(agent) };
          log(`${outcome.outcome} ${agentId}: ${outcome.detail}`);
          await record(canceledRow, outcome);
        }
        return { ok: true as const };
      })().catch((error) => ({ failed: error as unknown }))
      : null;
    return serializeTurn(agentId, async () => {
      if (entrySwitchPromise) {
        const entry = await entrySwitchPromise;
        if ("failed" in entry) throw entry.failed;
      }
      await onTurn(api, agentId, "started", undefined, { stopSeq: startSeq }, eventProvider);
    }).catch((error) => {
      if (isConnectionClosed(error)) return log(`turn start of ${agentId} stopped: the daemon connection closed`);
      throw error;
    });
  }

  /**
   * Applies the table's turn events. The agent is read only when a new message could matter. A
   * cancel or a clear acts on the reservation the event read, by its id, wherever it has moved
   * meanwhile; a stop at a limit is planned by `replan` inside its own write.
   */
  async function onTurn(
    api: ResumerApi,
    agentId: string,
    event: TurnEvent,
    stop?: { resetAt: Date | null; observedAt: Date },
    options?: { subagent?: boolean; seenRow?: ResumeJob | null; stopSeq?: number },
    eventProvider?: string,
    timeline?: TimelineTail,
  ): Promise<PendingPlan | null> {
    // A legacy subagent's turn end acts on the row it saw before reading the timeline, so a
    // replacement stored meanwhile is not taken for it.
    const seenRow = options && "seenRow" in options ? (options.seenRow ?? null) : (await store.list()).find((job) => job.agentId === agentId) ?? null;
    // An agent that cannot be read only loses the message check; a finished turn still clears. A
    // closed connection says nothing about the agent, so the turn event stops instead.
    const refreshed = seenRow || event === "limit" || event === "overload"
      ? await loadAgent(api, agentId).catch((error) => {
        throwIfConnectionClosed(error);
        return null;
      })
      : null;
    if (eventProvider && refreshed && refreshed.provider === eventProvider) {
      markProviderConfirmed(agentId, eventProvider, options?.stopSeq);
    }
    const observeFor = (target: ResumeJob | null) => {
      // A timeline snapshot can only prove the agent left this event's provider; never let a stale
      // snapshot for the event's own provider erase a row that already belongs to another provider.
      const staleTimelineAgent = !!target && !!eventProvider && target.provider !== eventProvider
        && timeline?.agent?.provider === eventProvider;
      const effectiveAgent = refreshed ?? (staleTimelineAgent ? null : timeline?.agent ?? null);
      const lastUserMessageAt = timeline === undefined
        ? undefined
        : laterTimestamp(effectiveAgent?.lastUserMessageAt, timeline.lastUserMessageAt);
      return { agent: effectiveAgent, lastUserMessageAt, eventProvider };
    };
    // A reservation that replaced the one read is not this event's.
    const preliminary = seenRow ? turnAction(seenRow, observeFor(seenRow), event) : null;
    const schedulesWithoutRow = () => !!turnAction(null, observeFor(null), event).schedules;
    let schedules = schedulesWithoutRow();
    // Assigned inside the callback, which TypeScript does not follow.
    let canceledRow = null as { row: ResumeJob; outcome: Outcome } | null;
    let clearedProvider: string | undefined;
    let markedSendingProvider: string | undefined;
    if (seenRow) {
      schedules = !!preliminary!.schedules;
    }
    // The live row decides in one write, so a send that finished, a replacement stored, or a
    // finished turn whose row moved is seen as it is now rather than as the event first read it.
    if (event === "finished" || (!!seenRow && (seenRow.state === "sending" || !!preliminary!.cancel || !!preliminary!.clearSent))) {
      await store.update(agentId, (current) => {
        canceledRow = null;
        clearedProvider = undefined;
        markedSendingProvider = undefined;
        if (isStaleTurn(agentId, eventProvider, options?.stopSeq)) {
          schedules = false;
          return undefined;
        }
        const origin = current ? rowOriginSeq.get(agentId) : undefined;
        const originSeq = origin && origin.id === current!.id ? origin.seq : undefined;
        const isNewerRow = options?.stopSeq !== undefined && originSeq !== undefined && originSeq > options.stopSeq;
        const isOlderRow = options?.stopSeq !== undefined && originSeq !== undefined && originSeq <= options.stopSeq;
        const targetMatches = !!current && !isNewerRow && (
          (seenRow !== null && current.id === seenRow.id)
          || (seenRow === null && event === "finished" && isOlderRow)
        );
        if (!targetMatches) {
          schedules = schedulesWithoutRow();
          return undefined;
        }
        if (current!.state === "sending") {
          // Keep the sending claim on disk until `send()` finishes, but note that this turn
          // already settled so `deliver()` clears it instead of writing a stale `sent` row.
          if (turnAction({ ...current!, state: "sent" }, observeFor(current!), event).clearSent) {
            completedSendingIds.add(current!.id);
            markedSendingProvider = current!.provider;
          }
          return undefined;
        }
        const action = turnAction(current!, observeFor(current!), event);
        schedules = !!action.schedules;
        if (action.cancel && current!.state === "pending") {
          canceledRow = { row: current!, outcome: action.cancel };
          return null;
        }
        if (action.clearSent && current!.state === "sent") {
          clearedProvider = current!.provider;
          return null;
        }
        return undefined;
      });
      const retiredProvider = canceledRow?.row.provider ?? clearedProvider ?? markedSendingProvider;
      if (retiredProvider) {
        markTurnSettled(agentId, retiredProvider, options?.stopSeq ?? ++eventSeq);
      }
      if (canceledRow || clearedProvider) {
        rowOriginSeq.delete(agentId);
      }
      if (canceledRow) {
        log(`${canceledRow.outcome.outcome} ${agentId}: ${canceledRow.outcome.detail}`);
        await record(canceledRow.row, canceledRow.outcome);
      }
    }
    if (event === "finished" && !isStaleTurn(agentId, eventProvider, options?.stopSeq)) {
      markTurnSettled(agentId, eventProvider, options?.stopSeq);
    }
    // A subagent is planned by its parent: a legacy row above is settled, but nothing new is made.
    // The hook knows this even when the refreshed snapshot omits the labels.
    const liveAgent = refreshed ?? timeline?.agent ?? null;
    if (options?.subagent || (liveAgent && isSubagent(liveAgent))) return null;
    if (!schedules || !refreshed || !stop) return null;
    return { agent: refreshed, resetAt: stop.resetAt, observedAt: stop.observedAt, overload: event === "overload", seenRowId: seenRow?.id ?? null, timelineUserMessageAt: timeline?.lastUserMessageAt };
  }

  async function schedule(
    api: ResumerApi,
    agent: PaseoAgent,
    source: UsageSource,
    stated: Date | null,
    observedAt: Date,
    options: { origin: "turn" | "scan"; overload?: boolean; seenRowId?: string | null; stopSeq?: number },
    timelineUserMessageAt?: string | null,
  ): Promise<void> {
    const isScan = options.origin === "scan";
    // Only a parent agent's stops are resumed; a subagent's reservation is never planned.
    if (isSubagent(agent)) return;
    if (options.overload && !(await overloadRetry())) return;
    const previous = (await store.list()).find((job) => job.agentId === agent.id);
    // A missed stop is planned unless a reservation is still waiting or being sent. An obsolete
    // old-provider pending row does not wait when it is about to be replaced; a sent one never does.
    const waits = (row: ResumeJob | null | undefined) =>
      !!row && (row.state === "sending" || (row.state === "pending" && (!isScan || row.provider === agent.provider)));
    if (isScan && waits(previous)) return;
    // The stop belongs to the provider it was seen on: a saved session is reused only while that
    // provider is still the agent's, and a session captured meanwhile is never deleted by its stop.
    const session = observer.launchFor(agent.id, agent.provider, previous?.provider === agent.provider ? previous?.launch : undefined);
    const { launch } = session;
    const at = now();
    // A notice or capacity failure supplies the schedule; bind identity without reading usage.
    const check = await inspect(api, agent, source, at, session, stated || options.overload ? "identity" : "usage");
    // Subscription-only policy reads happen before any mutation, so a refused write leaves the
    // stored session and any row exactly as they were.
    let background = false;
    let canWrite = false;
    if (check.auth !== "api") {
      const settings = await readSettings();
      if (settings && isProviderOn(agent.provider, settings)) {
        // A background agent is resumed only when the user turns that on.
        background = await isBackground(api, agent);
        canWrite = !(background && !settings.resumeBackground);
        if (canWrite && options.overload) canWrite = (await overloadRetry()) === true;
      }
      if (isScan && !canWrite) return;
    }
    // One live read for both auth paths, before any retire or write. A failed refresh
    // says nothing about the agent, so a remembered launch and any row are left for the next look.
    const latest = await loadAgent(api, agent.id).catch((error) => {
      throwIfConnectionClosed(error);
      return null;
    });
    if (!latest || latest.archivedAt) return;
    const retireSeen = async (outcome: Outcome) => {
      if (isScan || !options.seenRowId || isStaleTurn(agent.id, agent.provider, options.stopSeq)) return;
      const sameSeen = (current: ResumeJob) => !isStaleTurn(agent.id, agent.provider, options.stopSeq)
        && current.id === options.seenRowId && current.provider === agent.provider;
      await retire(agent.id, (current) => current.state === "pending" && sameSeen(current),
        { ...outcome, title: titleOf(latest) },
        { clearSent: sameSeen, afterUpdate: () => { if (!isScan) markTurnSettled(agent.id, agent.provider, options.stopSeq); } });
    };
    // A confirmed provider switch ends the old provider's reservation on a turn stop; a scan
    // leaves stored rows to their own time or sweep, as the table documents.
    if (latest.provider !== agent.provider) {
      await retireSeen(canceled("provider_changed", `provider changed to ${latest.provider}`));
      if (!isScan) markTurnSettled(agent.id, agent.provider, options.stopSeq);
      return;
    }
    if (check.auth === "api") {
      // Only the reservation this stop saw for this provider is canceled; a continue already sent
      // for it was reported, and a replacement or another provider's row is not this stop's.
      await retireSeen(API_ROUTE);
      if (!isScan) markTurnSettled(agent.id, agent.provider, options.stopSeq);
      return;
    }
    if (!canWrite) return;
    const plan: Plan = stated ? { kind: "reset", resetAt: stated } : planFor(check, at);
    const stop = {
      id: randomUUID(),
      agentId: agent.id, provider: agent.provider, plan, at: options.overload ? observedAt : at, baseline: laterTimestamp(agent.lastUserMessageAt, timelineUserMessageAt),
      identity: check.identity, model: subscriptionModel(agent), launch, background,
    };
    // Assigned inside the callback, which TypeScript does not follow.
    let ended = null as { row: ResumeJob; outcome: Outcome } | null;
    let written = null as ResumeJob | null;
    let consumedCompletedClaimId: string | null = null;
    let decided = false;
    await store.update(agent.id, (current) => {
      ended = null;
      written = null;
      consumedCompletedClaimId = null;
      decided = false;
      if (isScan && waits(current)) return undefined;
      // An older turn stop that finishes inspecting late must never overwrite a reservation
      // already written by a newer turn stop, even if both saw the same user-message baseline.
      if (isStaleTurn(agent.id, agent.provider, options.stopSeq)) return undefined;
      // A sending claim whose turn already completed before `send()` acknowledged ended the
      // previous continue chain, so a new limit/overload starts fresh at zero attempts.
      const completedClaim = current?.state === "sending"
        && current.provider === agent.provider
        && completedSendingIds.has(current.id);
      const basis = completedClaim ? null : current;
      const next = options.overload
        ? replanOverload(basis, stop, random)
        : replan(basis, stop, { replaceOldProvider: isScan });
      const confirmedPending = !isScan && !options.overload && current?.state === "pending" && current.provider === agent.provider;
      if (!next) {
        if (confirmedPending) decided = true;
        return undefined;
      }
      if (completedClaim) consumedCompletedClaimId = current.id;
      decided = true;
      // A plan only ends the row it found.
      if (next.end && current) {
        log(`${next.end.outcome} ${agent.id}: ${next.end.detail}`);
        ended = { row: current, outcome: next.end };
      }
      const job = next.write;
      if (!job) return null;
      log(`scheduled ${agent.id} (${agent.provider}) for ${job.dueAt}; ${job.kind === "overload" ? `overload retry ${job.overloadStep} of 3` : plan.kind === "retry" ? `retry ${job.retries} of ${RETRY_DELAYS_MS.length}` : `reset ${job.resetAt ?? "unknown"}`}`);
      written = job;
      return job;
    });
    if (written && options.stopSeq !== undefined) {
      rowOriginSeq.set(agent.id, { id: written.id, seq: options.stopSeq });
    } else if (ended) {
      rowOriginSeq.delete(agent.id);
    }
    if (consumedCompletedClaimId) completedSendingIds.delete(consumedCompletedClaimId);
    if (decided) markTurnSettled(agent.id, agent.provider, options.stopSeq);
    // Recorded outside the update so the job file is never held waiting on the history file.
    if (ended) await record(ended.row, { ...ended.outcome, title: titleOf(latest) });
    if (written) await retireIfSwitchedOff(written);
  }

  /**
   * The switches were read before the write, and turning one off sweeps only the reservations
   * stored when it runs. Reading them again after the write closes that gap for both switches: a
   * sweep that ran first is seen here as the switch being off, and one that runs later finds the
   * row. The row stored now decides, as in the sweeps, so one planned again or a switch turned
   * back on meanwhile is left alone. Unreadable settings retire nothing.
   */
  async function retireIfSwitchedOff(job: ResumeJob): Promise<void> {
    const pending = (current: ResumeJob) => current.id === job.id && current.state === "pending";
    const settings = await readSettings();
    if (settings && !isProviderOn(job.provider, settings)) {
      if (await retire(job.agentId, (current) => pending(current) && !isProviderOn(current.provider, settings), providerOff(job.provider))) return;
    }
    if (settings && !settings.resumeBackground) {
      if (await retire(job.agentId, (current) => pending(current) && current.background === true, backgroundOff())) return;
    }
    if ((await overloadRetry()) === false) {
      await retire(job.agentId, (current) => pending(current) && current.kind === "overload", canceled("overload_off", "overload retry turned off"));
    }
  }

  /**
   * Finds agents that a limit stopped while this plugin was not running (before install, or
   * during a reload), whose turn_ended was therefore never seen. Codex failures leave the
   * agent in `error` with the notice as `lastError`; Claude, and Antigravity over ACP (Paseo
   * 0.17), end idle with a closing notice.
   */
  async function scan(api: ResumerApi): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const { config } = await api.config.get();
    // Visibility does not opt an agent out of recovery, so background work is scanned too.
    const filter = { statuses: ["idle", "error"] satisfies PaseoAgent["status"][], includeBackground: true };
    const query: NonNullable<Parameters<ResumerApi["agents"]["list"]>[0]> = {
      filter,
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    };
    const scanSeq = ++eventSeq;
    const { entries } = await api.agents.list(query);
    const since = now().getTime() - SCAN_WINDOW_MS;
    for (const { agent } of entries) {
      // A subagent is the parent's to resume, so it is skipped before any workspace or timeline read.
      if (isSubagent(agent)) continue;
      const source = isProviderOn(agent.provider, settings) ? cliFor(config, agent.provider) : null;
      if (!source || agent.archivedAt) continue;
      if (Date.parse(agent.updatedAt) < since) continue;
      if (agent.activeTurn || agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") continue;
      // Read the workspace only for agents that could be scheduled; it is not needed to filter.
      if (!settings.resumeBackground && (await isBackground(api, agent))) continue;
      const observedAt = new Date(agent.updatedAt);
      let stop = null;
      let timelineUserMessageAt: string | null = null;
      if (agent.status === "error" && agent.lastError) {
        stop = detectLimitStop({ kind: "failed", error: { message: agent.lastError } }, [], observedAt);
        // The snapshot's lastUserMessageAt may lag the stop's prompt, so the baseline comes from
        // the timeline whenever this path schedules; delivery reads the same timeline and would
        // otherwise take the stale prompt for a newer message and cancel its own reservation.
        if (stop) timelineUserMessageAt = (await observer.readTimeline(api, agent.id)).lastUserMessageAt;
      } else if (source === "claude" || source === "antigravity") {
        const timeline = await observer.readTimeline(api, agent.id);
        timelineUserMessageAt = timeline.lastUserMessageAt;
        stop = detectLimitStop({ kind: "completed" }, timeline.items, observedAt);
      }
      if (stop) {
        await (turnQueues.get(agent.id) ?? Promise.resolve());
        if (isStaleTurn(agent.id, agent.provider, scanSeq)) continue;
        await schedule(api, agent, source, stop.resetAt, observedAt, { origin: "scan", stopSeq: scanSeq }, timelineUserMessageAt);
      }
    }
  }

  /**
   * Adds how a reservation ended to the history, described by that row; a failed write is logged
   * and never stops a resume.
   */
  async function record(row: Pick<ResumeJob, "agentId" | "provider" | "kind">, outcome: Outcome): Promise<void> {
    const { agentId, provider, kind } = row;
    await history.append({ agentId, provider, ...(kind ? { kind } : {}), outcome: outcome.outcome, reason: outcome.reason, title: outcome.title ?? null, trigger: outcome.trigger })
      .catch((error) => console.error("[usage-auto-resume] could not record history", String(error)));
  }

  /**
   * Removes the agent's job when `matches` accepts the current row, then logs and records why.
   * With `clearSent`, a sent record `matches` rejects and the predicate accepts is removed in the
   * same update without a report; a continue still being sent keeps its claim.
   * Returns whether a matching job was removed; one that changed meanwhile is left alone, or only
   * cleared, and nothing is recorded.
   */
  async function retire(agentId: string, matches: (current: ResumeJob) => boolean, outcome: Outcome, options: { clearSent?: (current: ResumeJob) => boolean; afterUpdate?: () => void } = {}): Promise<boolean> {
    // Assigned inside the callback, which TypeScript does not follow.
    let removed = null as ResumeJob | null;
    let cleared = false;
    await store.update(agentId, (current) => {
      removed = null;
      cleared = false;
      if (!current) return undefined;
      if (!matches(current)) {
        if (current.state === "sent" && options.clearSent?.(current)) {
          cleared = true;
          return null;
        }
        return undefined;
      }
      removed = current;
      return null;
    });
    if (removed || cleared) options.afterUpdate?.();
    if (removed || cleared) rowOriginSeq.delete(agentId);
    if (!removed) return false;
    log(outcome.outcome === "interrupted" ? `dropped interrupted continue for ${agentId}` : `${outcome.outcome} ${agentId}: ${outcome.detail}`);
    await record(removed, outcome);
    return true;
  }

  /** An archived agent's reservation goes with it; a continue already sent is cleared quietly. */
  async function forget(agentId: string): Promise<void> {
    observer.onAgentArchived(agentId);
    settledTurnSeq.delete(agentId);
    confirmedProviderSeq.delete(agentId);
    rowOriginSeq.delete(agentId);
    await retire(agentId, (job) => job.state === "pending", canceled("archived", "agent was archived"), { clearSent: () => true });
  }

  /** A closed agent's session is gone, and any startup recovery grace with it. */
  function onAgentClosed(agentId: string, provider?: string): void {
    observer.onAgentClosed(agentId, provider);
  }

  /**
   * A used-up window, or a stated reset still ahead, moves a due job to when it renews; unverified
   * auth or usage moves it to the next check. False when nothing holds it.
   */
  async function postpone(job: ResumeJob, check: SubscriptionCheck, at: Date, launch: ResumeJob["launch"]): Promise<boolean> {
    const hold = usageHold(check, at);
    const stated = job.resetAt && Date.parse(job.resetAt) > at.getTime() ? new Date(job.resetAt) : null;
    const renewsAt = renewalFor(hold, stated);
    if (hold.kind === "ready" && !renewsAt) return false;
    const waiting = hold.kind === "unverified" ? hold.waiting : "usage";
    await store.update(job.agentId, (current) => current && isSameJob(current, job) && current.enabled
      ? postponed(current, { renewsAt, waiting, identity: check.identity, at, usedUp: hold.kind === "used_up", launch: verifiedLaunch(check, launch) }) : undefined);
    return true;
  }

  /**
   * One delivery attempt: the due-time checks of the table in docs/behavior.md, then the claim
   * and the send. Resume now differs where the table says. Only the tick skips or postpones, so
   * each mode gets its own result type.
   */
  function deliver(job: ResumeJob, api: ResumerApi, at: Date, mode: "auto"): Promise<Delivery>;
  function deliver(job: ResumeJob, api: ResumerApi, at: Date, mode: "manual"): Promise<ResumeNowResult>;
  async function deliver(job: ResumeJob, api: ResumerApi, at: Date, mode: DeliverMode): Promise<Delivery> {
    const manual = mode === "manual";
    // Its results say Resume now caused them; the tick's carry no trigger.
    const trigger = manual ? "manual" : undefined;
    const same = (current: ResumeJob) => isSameJob(current, job);
    const cancel = async (outcome: Cancellation): Promise<Delivery> =>
      await retire(job.agentId, same, { ...outcome, trigger }) ? { result: "canceled", reason: outcome.reason } : { result: "changed" };
    const gated = async (gate: Exclude<Gate, null>, title: string | null): Promise<Delivery> => {
      // A turn holds the continue without reading usage; the tick tries again after it.
      if (gate === "wait") return { result: "busy" };
      if (gate !== "skip") return cancel({ ...gate, title });
      // Switching it back on just now keeps it; the next tick sends it.
      const removed = await retire(job.agentId, (current) => same(current) && !current.enabled, { outcome: "skipped", detail: "turned off in Auto Resume" });
      return removed ? { result: "skipped" } : { result: "changed" };
    };
    const labsGate = async (title: string | null): Promise<Delivery | null> => {
      if (job.kind !== "overload") return null;
      const on = await overloadRetry();
      if (on === null) return { result: "unavailable" };
      return on ? null : cancel({ ...canceled("overload_off", "overload retry turned off"), title });
    };
    const checkProvider = async (title: string | null): Promise<Delivery | ProviderSettings> => {
      const settings = await readSettings();
      if (!settings) return { result: "unavailable" };
      if (!isProviderOn(job.provider, settings)) return cancel({ ...providerOff(job.provider), title });
      return settings;
    };
    const checkAgent = async (
      agent: PaseoAgent | null,
      settings: ProviderSettings,
      source: UsageSource,
      title: string | null,
      resumeOnStartup: boolean,
      sinceTurnSeq: number,
    ): Promise<Delivery | PaseoAgent> => {
      // A subagent is the parent's to resume: a reservation made before this check ends here, ahead
      // of the background switch and every other check, like an agent that is gone.
      if (agent && isSubagent(agent)) return cancel({ ...subagentCanceled(), title });
      // Step 2 precedes the agent's state: the stored flag decides on its own, even when the agent
      // is gone, and a row written before the switch existed reads the agent when it still exists.
      if (!settings.resumeBackground && (job.background === true || (agent && (await isBackground(api, agent))))) {
        return cancel({ ...backgroundOff(), title });
      }
      // Checks that cancel ahead of the message gate need neither the timeline nor the queue.
      const observation = agent
        ? agent.archivedAt || agent.provider !== job.provider
          ? { agent, lastUserMessageAt: agent.lastUserMessageAt ?? null, queue: "empty" as const, recovering: false, turnActive: false, timelineUnavailable: false }
          : await observer.observeForDelivery(api, agent, { resumeOnStartup, sinceTurnSeq })
        : null;
      const gate = agentGate(job, observation, mode, source);
      const effectiveTitle = (observation?.agent && titleOf(observation.agent)) ?? title;
      if (observation && isSubagent(observation.agent)) return cancel({ ...subagentCanceled(), title: effectiveTitle });
      if (gate) return gated(gate, effectiveTitle);
      // agentGate returned null, which it only does for an agent it found.
      return observation!.agent;
    };

    const labs = await labsGate(null);
    if (labs) return labs;
    const settings = await checkProvider(null);
    if ("result" in settings) return settings;
    const { config } = await api.config.get();
    const resumeOnStartup = config.resumeOnStartup === true;
    const source = cliFor(config, job.provider);
    if (!source) return cancel(canceled("unsupported_cli", `${job.provider} no longer runs Claude, Codex, Antigravity, or OpenCode`));
    const attemptTurnSeq = observer.turnSequence();
    const preAgent = await loadAgent(api, job.agentId);
    const title = preAgent && titleOf(preAgent);
    const agent = await checkAgent(preAgent, settings, source, title, resumeOnStartup, attemptTurnSeq);
    if ("result" in agent) return agent;
    const session = observer.launchFor(job.agentId, job.provider, job.launch);
    const check = await inspect(api, agent, source, at, session);
    if (check.auth === "api") return cancel({ ...API_ROUTE, title });
    if (job.identity && check.identity && job.identity !== check.identity) {
      return cancel({ ...ACCOUNT_CHANGED, title });
    }
    if (manual) {
      // Only the account's own usage holds a continue the user asked for; the notice may be outdated.
      const hold = usageHold(check, at);
      if (hold.kind !== "ready") {
        // Blocked, it keeps its time and switch, but the account and the session that verified it are still saved.
        const update = { identity: check.identity, launch: verifiedLaunch(check, session.launch) };
        if (verified(job, update)) {
          await store.update(job.agentId, (current) => current && same(current) ? verified(current, update) : undefined);
        }
      }
      if (hold.kind === "used_up") return { result: "used_up", until: hold.renews?.toISOString() ?? null };
      if (hold.kind === "unverified") return { result: "unverified", waiting: hold.waiting };
    } else if (await postpone(job, check, at, session.launch)) {
      return { result: "postponed" };
    }
    // The usage lookup takes seconds, and Paseo's send unarchives an agent, clears its permission
    // requests and replaces a running turn, so the agent and the switches are read once more just
    // before the claim. The agent is read first, then the provider settings and the workspace's
    // background flag, and Labs last, so a switch turned off during any of them is seen.
    const latestAgent = await loadAgent(api, job.agentId);
    const latestTitle = (latestAgent && titleOf(latestAgent)) ?? title;
    const currentSettings = await checkProvider(latestTitle);
    if ("result" in currentSettings) return currentSettings;
    const rechecked = await checkAgent(latestAgent, currentSettings, source, latestTitle, resumeOnStartup, attemptTurnSeq);
    if ("result" in rechecked) return rechecked;
    const latestLabs = await labsGate(latestTitle);
    if (latestLabs) return latestLabs;
    // A recovery session may open or a turn may start during Labs, after the last snapshot: hold
    // rather than steer into it.
    if (observer.isHoldingDelivery(rechecked, { resumeOnStartup, sinceTurnSeq: attemptTurnSeq })) return { result: "busy" };
    // Claim before sending so a crash mid-send, or a tick and Resume now at once, never delivers
    // a second continue. The current row decides: the job may have been turned off while the
    // agent was being checked, which only stops the tick.
    // Assigned inside the callback, which TypeScript does not follow. The returned row cannot
    // tell: a row another attempt already claimed comes back unchanged, also as `sending`.
    // The note is taken from the claimed row, not `job`: one saved while the agent was being
    // checked must go with it, and `isSameJob` ignores notes so that saving one never fails a claim.
    let won = false as boolean;
    let note: string | undefined;
    const latest = await store.update(job.agentId, (current) => {
      if (!current || !isSameJob(current, job) || (!manual && !current.enabled)) return undefined;
      const origin = rowOriginSeq.get(job.agentId);
      const originSeq = origin && origin.id === current.id ? origin.seq : 0;
      if (hasConfirmedOtherProvider(job.agentId, current.provider, originSeq)) return undefined;
      won = true;
      note = current.note;
      return claimed(current, check.identity, verifiedLaunch(check, session.launch));
    });
    if (!won) return staleResult(latest);
    // Read once claimed, so a prompt saved while the agent was being checked is the one sent. A
    // failure here must not leave the claim behind, so it falls back to the built-in prompt.
    const custom = (await readResumeSettings())?.continuePrompt ?? null;
    // Paseo reopens a closed agent by sending, and the open hook must not arm startup recovery.
    const endSend = observer.beginSend(job.agentId, job.provider);
    try {
      // A turn that starts after the last check is steered, not replaced, where the provider can.
      await api.agents.ref(job.agentId).send(continuePrompt({ custom, note, kind: job.kind }), { activeTurnBehavior: "steer" });
    } catch (error) {
      // A send cut by the daemon closing may already have gone, and its claim is what the next
      // start's recover() drops as interrupted. Only a real send failure is reported as one.
      if (isConnectionClosed(error)) {
        completedSendingIds.delete(job.id);
        throw error;
      }
      await store.update(job.agentId, (current) => (current?.state === "sending" && current.id === job.id ? null : undefined));
      completedSendingIds.delete(job.id);
      console.error(`[usage-auto-resume] could not continue ${job.agentId}`, String(error));
      await record(job, { outcome: "send_failed", title: latestTitle, trigger });
      return { result: "send_failed" };
    } finally {
      endSend();
    }
    // The sent row stays until the agent's next turn ends, which clears it without a report. If
    // that turn already completed before `send()` acknowledged, drop the claim instead.
    await store.update(job.agentId, (current) => (current?.state === "sending" && current.id === job.id
      ? (completedSendingIds.has(job.id) ? null : sent(current))
      : undefined));
    completedSendingIds.delete(job.id);
    log(`continued ${job.agentId}${manual ? " on request" : ""}`);
    await record(job, { outcome: "continued", title: latestTitle, trigger });
    return { result: "sent" };
  }

  /** Sends the continue now if the agent and its usage allow it, for the reservation and time the screen showed. */
  async function resumeNow(api: ResumerApi, agentId: string, pin: Required<Pin>): Promise<ResumeNowResult> {
    const job = (await store.list()).find((entry) => entry.agentId === agentId) ?? null;
    const state = pinned(job, pin);
    if (!job || state !== "pending") return { result: state === "pending" ? "changed" : state };
    log(`resume now requested for ${agentId}`);
    return deliver(job, api, now(), "manual");
  }

  /**
   * Turning a provider off also retires the reservations it already has: it concerns the agent,
   * so whatever pending reservation is stored when the write happens goes, moved or not. That
   * pass reads no agent, so a disconnect or refresh failure cannot keep a disabled provider's
   * rows alive. The background switch retires a row only after the live agent confirms it is not
   * a subagent, and re-reads the switch before the write: a live subagent, an agent that cannot
   * be read, or an unattached API is left for delivery to cancel with the right reason.
   */
  async function reconcileProviders(): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const jobs = await store.list();
    // Pass 1: disabled providers, with no agent lookups, so nothing about an agent can block it.
    for (const job of jobs) {
      if (job.state !== "pending" || isProviderOn(job.provider, settings)) continue;
      // The row stored when the write happens decides, so a reservation turned on again meanwhile stays.
      await retire(job.agentId, (current) => current.state === "pending" && !isProviderOn(current.provider, settings),
        providerOff(job.provider));
    }
    // Pass 2: the background switch, only once an agent can be read and it is off.
    if (settings.resumeBackground || !paseo) return;
    for (const job of jobs) {
      if (job.state !== "pending" || !isProviderOn(job.provider, settings) || job.background !== true) continue;
      let agent: PaseoAgent | null;
      try {
        agent = await loadAgent(paseo, job.agentId);
      } catch (error) {
        // The rest of this pass can read nothing either; leaving the row is safer than guessing.
        if (isConnectionClosed(error)) return log("provider reconciliation stopped: the daemon connection closed");
        continue;
      }
      // A live subagent is delivery's to cancel, and an unreadable one says nothing about it.
      if (agent && isSubagent(agent)) continue;
      // The switch may have been turned back on while the agent was read, and a row may have been
      // replaced meanwhile: only the reservation checked above is retired.
      const latest = await readSettings();
      if (!latest || latest.resumeBackground) return;
      await retire(job.agentId, (current) => current.state === "pending" && current.id === job.id
        && !latest.resumeBackground && current.background === true, backgroundOff());
    }
  }

  /** Labs off retires pending capacity retries; enabling never restores them, and unreadable settings keep them. */
  async function reconcileOverload(): Promise<void> {
    if ((await overloadRetry()) !== false) return;
    for (const job of await store.list()) {
      if (job.kind !== "overload" || job.state !== "pending") continue;
      await retire(job.agentId, (current) => current.state === "pending" && current.kind === "overload",
        canceled("overload_off", "overload retry turned off"));
    }
  }

  async function tick(): Promise<void> {
    const api = paseo;
    if (!api || ticking) return;
    ticking = true;
    try {
      const at = now();
      for (const job of await store.list()) {
        if (job.state !== "pending" || Date.parse(job.dueAt) > at.getTime()) continue;
        try {
          await deliver(job, api, at, "auto");
        } catch (error) {
          // The rest of this tick can read nothing either; the reservation stays as it was and
          // the next tick after a reconnect tries again.
          if (isConnectionClosed(error)) return log("due checks stopped: the daemon connection closed");
          console.error(`[usage-auto-resume] resume check failed for ${job.agentId}`, String(error));
        }
      }
    } finally {
      ticking = false;
    }
  }

  /** Called from every hook; the first one after a start scans for missed stops and runs due jobs. */
  function attach(api: ResumerApi): Promise<void> {
    const first = paseo === null;
    paseo = api;
    if (!first) return Promise.resolve();
    return reconcileProviders().then(reconcileOverload).then(() => scan(api))
      .catch((error) => {
        // The daemon stopping mid-scan is expected; only a real failure is an error.
        if (isConnectionClosed(error)) log("startup scan stopped: the daemon connection closed");
        else console.error("[usage-auto-resume] startup scan failed", String(error));
      })
      .then(tick);
  }

  /**
   * A setting that widens what is scanned (the background switch) looks for missed stops at once,
   * when the API is attached; otherwise the next attach's scan covers it.
   */
  function scanIfAttached(): Promise<void> {
    const api = paseo;
    if (!api) return Promise.resolve();
    return scan(api).catch((error) => {
      if (isConnectionClosed(error)) return log("rescan stopped: the daemon connection closed");
      console.error("[usage-auto-resume] scan after enabling background agents failed", String(error));
    });
  }

  /** A job left mid-send by a crash may already have been delivered, so it is dropped. */
  async function recover(): Promise<void> {
    for (const job of await store.list()) {
      if (job.state !== "sending") continue;
      await retire(job.agentId, (current) => current.state === "sending", { outcome: "interrupted" });
    }
  }

  /** Jobs still ahead, with the agent's title and project for display. */
  async function listScheduled(api: ResumerApi): Promise<ScheduledJob[]> {
    const jobs = (await store.list()).filter((job) => job.state === "pending" || job.state === "sending");
    const labels = providerLabels(api);
    const [rows] = await Promise.all([
      Promise.all(
        jobs.map(async (job): Promise<ScheduledJob> => {
          // A disappeared agent only loses its title and project; a closed connection would make
          // every row look gone, so the RPC fails instead.
          const loaded = await api.agents
            .ref(job.agentId)
            .refresh()
            .catch((error) => {
              throwIfConnectionClosed(error);
              return null;
            });
          const label = (await labels).get(job.provider);
          return {
            ...(job.kind ? { kind: job.kind } : {}),
            id: job.id,
            agentId: job.agentId,
            provider: job.provider,
            ...(label ? { providerLabel: label } : {}),
            workspaceId: loaded?.agent.workspaceId ?? null,
            title: loaded ? titleOf(loaded.agent) : null,
            projectName: loaded?.project?.projectName ?? null,
            workspaceName: loaded?.project?.workspaceName ?? null,
            resetAt: job.resetAt,
            dueAt: job.dueAt,
            enabled: job.enabled,
            sending: job.state === "sending",
            waiting: job.waiting,
            note: job.note,
            // The stored flag is authoritative; a row written before it existed reads the agent.
            background: job.background ?? (loaded ? await isBackground(api, loaded.agent) : false),
          };
        }),
      ),
      // Joined even when no row above needs a name, so a closed connection fails this request
      // instead of rejecting with nobody listening.
      labels,
    ]);
    return rows.sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  /** Recent results, newest first, named and placed by the live agent when it still exists. */
  async function listHistory(api: ResumerApi): Promise<HistoryRow[]> {
    const entries = await history.list();
    const labels = providerLabels(api);
    const ids = [...new Set(entries.map((entry) => entry.agentId))];
    const [pairs, labelOf] = await Promise.all([
      Promise.all(ids.map(async (id) => {
        const loaded = await api.agents.ref(id).refresh().catch((error) => {
          throwIfConnectionClosed(error);
          return null;
        });
        return [id, loaded ? { agent: loaded.agent, background: await isBackground(api, loaded.agent) } : null] as const;
      })),
      // Joined beside the agent reads, so either failure reaches the caller as this request's.
      labels,
    ]);
    const agents = new Map(pairs);
    return entries.map((entry) => {
      const live = agents.get(entry.agentId);
      const agent = live?.agent;
      const label = labelOf.get(entry.provider);
      return {
        ...entry,
        ...(label ? { providerLabel: label } : {}),
        title: (agent && titleOf(agent)) || entry.title,
        workspaceId: agent?.workspaceId ?? null,
        archived: !!agent?.archivedAt,
        background: live?.background ?? false,
      };
    });
  }

  /** Turns one pending job on or off, for the reservation and time the screen showed. */
  async function setEnabled(agentId: string, pin: Required<Pin>, enabled: boolean): Promise<boolean> {
    let changed = false;
    await store.update(agentId, (current) => {
      if (pinned(current, pin) !== "pending") return undefined;
      changed = true;
      log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
      return switched(current!, enabled);
    });
    return changed;
  }

  /**
   * Turns the jobs the screen showed on or off and counts the ones that flipped. Jobs scheduled
   * after the screen loaded are not in `jobs`, and one being sent is no longer pending.
   */
  async function setAllEnabled(enabled: boolean, jobs: ReadonlyArray<{ agentId: string } & Required<Pin>>): Promise<number> {
    let changed = 0;
    for (const { agentId, ...pin } of jobs) {
      await store.update(agentId, (current) => {
        if (pinned(current, pin) !== "pending" || current!.enabled === enabled) return undefined;
        changed += 1;
        log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
        return switched(current!, enabled);
      });
    }
    return changed;
  }

  /**
   * Saves or, when blank, removes the note sent with one pending job's continue. Its time and
   * switch stay as they are. The note is for the reservation, not its time, so the pin is the
   * reservation alone: one moved since the screen showed it still takes it. The log never has the text.
   */
  async function setNote(agentId: string, pin: { id: string }, note: string): Promise<SetNoteResult> {
    const text = note.trim();
    let result: SetNoteResult = { changed: false, reason: "changed" };
    await store.update(agentId, (current) => {
      const state = pinned(current, { id: pin.id });
      if (state !== "pending") {
        result = { changed: false, reason: state };
        return undefined;
      }
      result = { changed: true };
      log(`note ${text ? "updated" : "removed"} for ${agentId}`);
      return noted(current!, text);
    });
    return result;
  }

  /**
   * Moves one pending job to `newDueAt` and turns it on, like changing an alarm's time, for the
   * reservation and time the screen showed.
   */
  async function reschedule(agentId: string, pin: Required<Pin>, newDueAt: string): Promise<RescheduleResult> {
    let result: RescheduleResult = { changed: false, reason: "changed" };
    const at = now();
    const target = new Date(newDueAt);
    await store.update(agentId, (current) => {
      const state = pinned(current, pin);
      if (state !== "pending") {
        result = { changed: false, reason: state };
        return undefined;
      }
      if (!current) return undefined;
      const { earliest, earliestMinute, latest } = rescheduleWindow(current.resetAt, at.getTime());
      if (target.getTime() < earliest) {
        result = { changed: false, reason: "too-early", earliest: new Date(earliestMinute).toISOString() };
        return undefined;
      }
      if (target.getTime() > latest) {
        result = { changed: false, reason: "too-late" };
        return undefined;
      }
      const next = target.toISOString();
      result = { changed: true, dueAt: next };
      log(`rescheduled ${agentId} for ${next} (was ${current.dueAt}${current.enabled ? "" : "; turned on"})`);
      return rescheduled(current, next);
    });
    return result;
  }

  return {
    rememberSession,
    attach,
    onTurnEnded,
    onTurnStarted,
    forget,
    onAgentClosed,
    tick,
    recover,
    scan,
    scanIfAttached,
    listScheduled,
    listHistory,
    setEnabled,
    setAllEnabled,
    reschedule,
    setNote,
    resumeNow,
    reconcileProviders,
    reconcileOverload,
  };
}
