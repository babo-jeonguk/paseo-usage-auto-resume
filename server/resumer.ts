import type { AgentTimelineEntry, AgentTimelineItem, PaseoAgent, PaseoApi } from "./paseo-types";
import type { PluginHookEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { ACCOUNT_CHANGED, agentGate, API_ROUTE, canceled, isLater, NEW_MESSAGE, resolveLiveSettlement, turnAction, turnEventOf, type Cancellation, type Gate, type Outcome, type TurnEvent } from "./decisions";
import { claimed, isSameJob, noted, pinned, postponed, replan, replanOverload, rescheduled, sent, switched, verified, type Pin, type Plan } from "./reservation";
import { detectOverloadStop } from "./overload";
import { detectLimitStop, type LimitStop } from "./limit";
import type { HistoryRow, RescheduleResult, ResumeNowResult, ScheduledJob, SetNoteResult, Waiting } from "../shared/rpc";
import type { HistoryStore } from "./history";
import type { JobStore, ResumeJob } from "./store";
import { captureLaunch, captureTokens, createSubscriptionReader, subscriptionModel, unknownCheck, type LaunchContext, type LaunchTokens, type SubscriptionCheck, type SubscriptionReader } from "./subscription";
import { RETRY_DELAYS_MS, rescheduleWindow } from "../shared/schedule";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type UsageSource } from "../shared/settings";
import { cliFor, providerLabels } from "./providers";
import { isExhausted } from "./quota";
import { continuePrompt, DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { readBackground } from "./background";
import { isConnectionClosed, throwIfConnectionClosed } from "./connection";
import { isSubagent } from "./subagent";
import { isNotificationOnlyTurn, liveTurnView, promptRecordedAfter, type LiveTurnView } from "./timeline";

/** Kept for callers that compare against the built-in prompt; sends go through `continuePrompt`. */
export const CONTINUE_PROMPT = DEFAULT_CONTINUE_PROMPT;

/** Startup scan looks at agents active this recently; older stops are left to the user. */
const SCAN_WINDOW_MS = 12 * 3_600_000;
const TAIL_TIMELINE_ITEMS = 20;

export type ResumerApi = Pick<PaseoApi, "agents" | "config" | "providers" | "workspaces">;
type TurnEnded = PluginHookEvents["agent.turn.after"];

/** A stop at a limit or an overload as the plugin saw it: on which provider, its stated reset, and when. */
interface SeenStop {
  provider: string;
  resetAt: Date | null;
  at: Date;
  overload?: boolean;
}

/** The provisional stop seen before turn IDs settled the live evidence. */
type ProvisionalStop =
  | { kind: "limit" }
  | { kind: "overload"; source: UsageSource | null };

/** The reservation and agent seen before a turn end's async reads, pinned for its whole handling. */
interface TurnState {
  turnId: string | null;
  seenRow: ResumeJob | null;
  /** The agent's last message time captured before the async timeline read; undefined when unobserved. */
  initialMarker: string | null | undefined;
  /** The latest verified marker by timestamp across all observations; undefined when none was observed. */
  latestMarker: string | null | undefined;
  /** Undefined before an attempt, the last attempted marker, or null once the pending row was retired. */
  retiredMarker: string | null | undefined;
  identified: boolean;
  outcome: TurnEnded["outcome"];
  observedAt: Date;
  provisional: ProvisionalStop | null;
}

/** One final live-tail and agent observation, already resolved when turn IDs changed the evidence. */
interface FinalTurnObservation {
  agent: PaseoAgent | null;
  unreadable: boolean;
  stale: boolean;
  decision: ReturnType<typeof resolveLiveSettlement> | null;
}

/** The session route and invalidation epoch captured before reading an agent. */
interface SessionObservation {
  agentId: string;
  epoch: number;
  remembered: { provider: string; context: LaunchContext; tokens: LaunchTokens } | undefined;
  /** The runtime session ID of the first agent read, once bound. */
  sessionId: string | null | undefined;
}

const eligibleAgent = (agent: PaseoAgent | null, provider: string): agent is PaseoAgent =>
  !!agent && !agent.archivedAt && agent.provider === provider;

const activeTurnId = (agent: PaseoAgent | null): string | null => {
  const turnId = agent?.activeTurn?.turnId;
  return turnId?.trim() ? turnId : null;
};

/** A known active turn on the agent that is not the ended turn. */
const activeTurnConflicts = (agent: PaseoAgent | null, turnId: string | null): boolean => {
  const active = activeTurnId(agent);
  if (!active) return false;
  return !turnId?.trim() || active !== turnId;
};

const itemsOf = (entries: readonly AgentTimelineEntry[]): AgentTimelineItem[] => entries.map((entry) => entry.item);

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
  /**
   * Each agent's latest session, with the provider it was opened on: the context a reservation
   * saves, and beside it the automation token values, which stay in this map and are never saved
   * or logged.
   */
  const launches = new Map<string, { provider: string; context: LaunchContext; tokens: LaunchTokens }>();
  /** Each agent's session invalidation epoch, advanced synchronously on session open and forget. */
  const sessionEpochs = new Map<string, number>();
  const bumpSession = (agentId: string) => sessionEpochs.set(agentId, (sessionEpochs.get(agentId) ?? 0) + 1);
  const observeSession = (agentId: string): SessionObservation => ({
    agentId,
    epoch: sessionEpochs.get(agentId) ?? 0,
    remembered: launches.get(agentId),
    sessionId: undefined,
  });
  const observationCurrent = (observation: SessionObservation) =>
    (sessionEpochs.get(observation.agentId) ?? 0) === observation.epoch;
  const runtimeSessionId = (agent: PaseoAgent | null | undefined): string | null => {
    const id = agent?.runtimeInfo?.sessionId;
    return typeof id === "string" && id.trim() ? id : null;
  };
  const bindSession = (observation: SessionObservation, agent: PaseoAgent | null | undefined): void => {
    if (observation.sessionId === undefined) observation.sessionId = runtimeSessionId(agent);
  };
  const sessionCompatible = (observation: SessionObservation, agent: PaseoAgent | null | undefined): boolean => {
    const id = runtimeSessionId(agent);
    return !observation.sessionId || !id || observation.sessionId === id;
  };
  /**
   * The session the agent opened on `provider` at the observation, else the context its reservation
   * for that provider saved. A session or reservation of another provider is never used: Paseo
   * 0.19 switches a conversation's provider under the same agent, and two profiles of one CLI keep
   * their accounts in different places.
   */
  const routeOf = (observation: SessionObservation, provider: string, saved: ResumeJob | null | undefined) => {
    const remembered = observation.remembered;
    if (remembered?.provider === provider) return { launch: remembered.context, tokens: remembered.tokens };
    return { launch: saved?.provider === provider ? saved.launch : undefined, tokens: undefined };
  };
  const readSubscription = options.readSubscription ?? createSubscriptionReader();
  const inspect = async (api: ResumerApi, agent: PaseoAgent, source: UsageSource, at: Date, { launch, tokens }: ReturnType<typeof routeOf>, mode?: "identity" | "usage") => {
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

  /** A closed agent invalidates in-flight session observations; its captured launch stays for a reopen. */
  function sessionClosed(agentId: string): void {
    bumpSession(agentId);
  }

  // Only the fields read here, so the request type can grow across Paseo versions.
  function rememberSession(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { labels?: PluginSessionOpenRequest["labels"] | null }): void {
    // A subagent's session belongs to its parent; nothing here is resumed on its own.
    if (request.purpose === "interactive" && !isSubagent(request)) {
      bumpSession(request.agentId);
      launches.set(request.agentId, { provider: request.provider, context: captureLaunch(request), tokens: captureTokens(request) });
    }
  }

  async function loadAgent(api: ResumerApi, agentId: string): Promise<PaseoAgent | null> {
    return (await api.agents.ref(agentId).refresh())?.agent ?? null;
  }

  /** Refreshes an agent, telling an absent one from one this read could not supply. */
  async function refreshAgent(api: ResumerApi, agentId: string): Promise<{ agent: PaseoAgent | null; unreadable: boolean }> {
    try {
      return { agent: await loadAgent(api, agentId), unreadable: false };
    } catch (error) {
      throwIfConnectionClosed(error);
      return { agent: null, unreadable: true };
    }
  }

  async function loadAgentAtTurn(api: ResumerApi, agentId: string): Promise<PaseoAgent | null> {
    return (await refreshAgent(api, agentId)).agent;
  }

  /** The CLI behind a provider that is turned on, or null when its agents are not resumed. */
  async function resumableSource(api: ResumerApi, provider: string, settings: ProviderSettings): Promise<UsageSource | null> {
    if (!isProviderOn(provider, settings)) return null;
    return cliFor((await api.config.get()).config, provider);
  }

  async function onTurnEnded(event: TurnEnded, api: ResumerApi): Promise<void> {
    try {
      const { outcome } = event;
      const observation = observeSession(event.agent.id);
      // A subagent is the parent's to resume, so its turn end is not inspected: with no row, or a
      // claim left sending, nothing is read or planned. A legacy row is still settled below.
      const subagent = isSubagent(event.agent);
      // Capture the reservation and agent marker before any async timeline read, so a later
      // prompt cannot become this stop's baseline or replace the reservation read here.
      const seenRow = (await store.list()).find((job) => job.agentId === event.agent.id) ?? null;
      if (subagent && (!seenRow || seenRow.state === "sending")) return;
      const observedAt = now();
      const needsInitialAgent = outcome.kind !== "canceled" || seenRow?.state === "pending";
      let initialAgent: PaseoAgent | null = null;
      let initialMarker: string | null | undefined = null;
      let latestMarker: string | null | undefined = undefined;
      if (needsInitialAgent) {
        // An ordinary failed read is retried once; an absent agent, a null marker or a closed
        // connection is already an observation and is not retried.
        let observed = await refreshAgent(api, event.agent.id);
        if (observed.unreadable) observed = await refreshAgent(api, event.agent.id);
        if (observed.unreadable) {
          initialMarker = undefined;
          latestMarker = undefined;
        } else {
          initialAgent = observed.agent;
          bindSession(observation, initialAgent);
          initialMarker = initialAgent?.lastUserMessageAt ?? null;
          latestMarker = initialMarker;
        }
      }
      let stop = null;
      let overloaded = false;
      let overloadSource: UsageSource | null = null;
      let notificationOnly = false;
      let view: LiveTurnView | null = null;
      if (outcome.kind !== "canceled") {
        // The event carries an empty timeline, so the agent's own tail is read instead.
        const entries = await timelineTail(api, event.agent.id);
        notificationOnly = outcome.kind === "completed" && isNotificationOnlyTurn(entries, event.turnId);
        view = liveTurnView(entries, event.turnId);
        if (!notificationOnly) {
          const timeline = itemsOf(entries);
          stop = detectLimitStop(outcome, timeline, observedAt, view ?? undefined);
          if (!stop) {
            const overloadCheck = await isOverloadStop(api, event, timeline, view);
            overloaded = overloadCheck.overloaded;
            overloadSource = overloadCheck.source;
          }
        }
      }
      const kind = notificationOnly ? "notification-only" : turnEventOf(outcome.kind, !!stop, overloaded);
      const { provider } = event.agent;
      const seen = stop || overloaded ? { provider, resetAt: stop?.resetAt ?? null, at: observedAt, overload: overloaded } : undefined;
      const provisional: ProvisionalStop | null = stop
        ? { kind: "limit" }
        : overloaded ? { kind: "overload", source: overloadSource } : null;
      const turn: TurnState = {
        turnId: event.turnId ?? null,
        seenRow,
        initialMarker,
        latestMarker,
        retiredMarker: undefined,
        identified: view?.identified ?? false,
        outcome,
        observedAt,
        provisional,
      };
      await onTurn(api, event.agent.id, provider, kind, seen, { subagent, initialAgent, view, turn, observation });
    } catch (error) {
      // A daemon stopping mid-turn decides nothing here; the same turn may be seen after a restart.
      if (isConnectionClosed(error)) return log("turn end stopped: the daemon connection closed");
      throw error;
    }
  }

  /**
   * Overload is read on top of the turn event Labs off would see, so anything it cannot read
   * leaves that event: a finished turn still cancels and clears as without Labs.
   */
  async function isOverloadStop(
    api: ResumerApi,
    event: TurnEnded,
    timeline: readonly AgentTimelineItem[],
    view: LiveTurnView | null,
  ): Promise<{ overloaded: boolean; source: UsageSource | null }> {
    try {
      if (!(await overloadRetry())) return { overloaded: false, source: null };
      const source = cliFor((await api.config.get()).config, event.agent.provider) ?? null;
      return { overloaded: !!source && detectOverloadStop(event.outcome, timeline, source, view?.closing), source };
    } catch (error) {
      // An unreadable switch or CLI leaves the event Labs off would see; a closed connection
      // says nothing about it, so it stops the turn end instead.
      throwIfConnectionClosed(error);
      console.error(`[usage-auto-resume] could not check ${event.agent.id} for an overload`, String(error));
      return { overloaded: false, source: null };
    }
  }

  function onTurnStarted(agent: { id: string; provider: string }, api: ResumerApi): Promise<void> {
    const start = async () => {
      const row = (await store.list()).find((job) => job.agentId === agent.id) ?? null;
      if (!row || row.state !== "pending") return;
      const loaded = await loadAgentAtTurn(api, agent.id);
      const action = turnAction(row, loaded, "started", agent.provider);
      if (action.cancel) await retireNewer(agent.id, row, loaded?.lastUserMessageAt ?? null);
    };
    return start().catch((error) => {
      if (isConnectionClosed(error)) return log(`turn start of ${agent.id} stopped: the daemon connection closed`);
      throw error;
    });
  }

  /**
   * Applies the table's turn events for a turn of `provider`. The agent is read only when a new
   * message could matter. A cancel or a clear acts on the reservation the event read, by its id,
   * wherever it has moved meanwhile; a stop at a limit is planned by `replan` inside its own write.
   */
  async function onTurn(
    api: ResumerApi,
    agentId: string,
    provider: string,
    event: TurnEvent,
    stop: SeenStop | undefined,
    options: {
      subagent: boolean;
      initialAgent: PaseoAgent | null;
      view: LiveTurnView | null;
      turn: TurnState;
      observation: SessionObservation;
    },
  ): Promise<void> {
    const state = options.turn;
    const { initialAgent, view } = options;
    const row = state.seenRow;
    // The timeline read is async; a canceled turn has no tail to read. Read the agent again after
    // a tail read to see a marker or active turn that changed meanwhile.
    let agent = initialAgent;
    if (view) {
      const refreshed = await refreshAgent(api, agentId);
      agent = refreshed.agent;
      if (!refreshed.unreadable) {
        observeMarker(state, agent ? agent.lastUserMessageAt ?? null : null);
        bindSession(options.observation, agent);
      }
    }
    if (view && state.initialMarker === undefined && agent) {
      state.initialMarker = agent.lastUserMessageAt ?? null;
    }
    await retireObservedNewer(agentId, state);
    const newer = hasVerifiedNewer(state);
    const activeConflict = activeTurnConflicts(initialAgent, state.turnId) || activeTurnConflicts(agent, state.turnId);
    const markerAdvanced = state.initialMarker !== undefined && isLater(state.latestMarker, state.initialMarker);
    const stale = !!view?.stale || activeConflict || markerAdvanced;
    if (stale) return;
    const action = await applyOrdinaryAction(agentId, newer ? null : row, agent, event, provider);
    const settleRecovered = async () => {
      if (newer) return;
      await settleAttributionOnly(api, agentId, provider, state);
    };
    // A subagent is planned by its parent: a legacy row above is settled, but nothing new is made.
    // The hook knows this even when the refreshed snapshot omits the labels.
    if (options.subagent || (agent && isSubagent(agent))) {
      await settleRecovered();
      return;
    }
    if (!action.schedules || !agent || !stop) {
      await settleRecovered();
      return;
    }
    const settings = await readSettings();
    const source = settings && (await resumableSource(api, agent.provider, settings));
    if (source) {
      await schedule(api, agent, source, stop, { onlyIfNone: false, turn: state, observation: options.observation, fallback: settleRecovered });
      return;
    }
    await settleRecovered();
  }

  /** Whether a stored row is still the exact reservation a turn event saw. */
  const pinMatches = (current: ResumeJob | null, row: ResumeJob | null, stateName: ResumeJob["state"]) =>
    !!current && !!row && current.id === row.id && current.state === stateName && current.baseline === row.baseline;

  /** Shared settlement of a turn event's cancel or quiet sent clear against its pinned row. */
  async function applyOrdinaryAction(
    agentId: string,
    row: ResumeJob | null,
    agent: PaseoAgent | null,
    event: TurnEvent,
    provider: string,
  ) {
    const action = turnAction(row, agent, event, provider);
    if (action.cancel && action.cancel.reason !== "new_message") {
      await retire(agentId, (current) => pinMatches(current, row, "pending"), action.cancel);
    }
    if (action.clearSent) await store.update(agentId, (current) => (pinMatches(current, row, "sent") ? null : undefined));
    return action;
  }

  /** Existing CLI/Labs facts for evaluating overload evidence without account or usage reads. */
  async function settlementOverloadSource(
    api: ResumerApi,
    provider: string,
    provisional: ProvisionalStop,
    baseSource: UsageSource | null,
  ): Promise<UsageSource | null> {
    if (provisional.kind === "overload") return provisional.source ?? baseSource;
    if (!(await overloadRetry())) return null;
    if (baseSource) return baseSource;
    try {
      return cliFor((await api.config.get()).config, provider) ?? null;
    } catch (error) {
      throwIfConnectionClosed(error);
      return null;
    }
  }

  /**
   * One final bounded-tail read, Labs/CLI facts before the final agent refresh, then guards and
   * scoped resolution. Nothing external is read between that refresh and the pinned settlement.
   */
  async function observeFinalTurn(
    api: ResumerApi,
    agentId: string,
    provider: string,
    source: UsageSource | null,
    turn: TurnState,
  ): Promise<FinalTurnObservation> {
    const entries = await timelineTail(api, agentId);
    const finalView = liveTurnView(entries, turn.turnId);
    const lostIds = turn.identified && !finalView.identified;
    const tailStale = finalView.stale || lostIds;
    const transition = !turn.identified && finalView.identified && !!turn.provisional;
    const overloadSource = transition && !tailStale && turn.provisional
      ? await settlementOverloadSource(api, provider, turn.provisional, source)
      : null;
    const refreshed = await refreshAgent(api, agentId);
    const latest = refreshed.agent;
    if (!refreshed.unreadable) observeMarker(turn, latest ? latest.lastUserMessageAt ?? null : null);
    await retireObservedNewer(agentId, turn);
    const markerAdvanced = turn.initialMarker !== undefined &&
      isLater(turn.latestMarker, turn.initialMarker);
    const stale = tailStale || activeTurnConflicts(latest, turn.turnId) || markerAdvanced;
    const decision = transition && !stale && turn.provisional
      ? resolveLiveSettlement({
          outcome: turn.outcome, observedAt: turn.observedAt, entries, view: finalView,
          turnId: turn.turnId, provisional: turn.provisional.kind, overloadSource,
        })
      : null;
    return { agent: latest, unreadable: refreshed.unreadable, stale, decision };
  }

  /** Applies a resolved ordinary finish to the pinned row, once the current agent is readable and eligible. */
  async function settleFinalOrdinary(
    agentId: string,
    provider: string,
    turn: TurnState,
    observation: FinalTurnObservation,
  ): Promise<void> {
    if (observation.decision?.kind !== "ordinary" || observation.decision.outcome !== "finished") return;
    if (observation.unreadable || !eligibleAgent(observation.agent, provider)) return;
    await applyOrdinaryAction(agentId, hasVerifiedNewer(turn) ? null : turn.seenRow, observation.agent, "finished", provider);
  }

  /**
   * Narrow attribution-only read for an initially untagged completed stop that could settle a
   * pinned pending or sent row, when the path never reached the scheduled admission gate.
   */
  async function settleAttributionOnly(
    api: ResumerApi,
    agentId: string,
    provider: string,
    turn: TurnState,
  ): Promise<void> {
    if (!turn.provisional || turn.outcome.kind !== "completed" || turn.identified) return;
    const row = turn.seenRow;
    if (!row || (row.state !== "pending" && row.state !== "sent")) return;
    const observation = await observeFinalTurn(api, agentId, provider, null, turn);
    if (!observation.stale) await settleFinalOrdinary(agentId, provider, turn, observation);
  }

  /**
   * Plans a reservation for a stop seen on `agent`. A stop belongs to the provider it happened on:
   * after Paseo 0.19 switches the agent to another provider, that provider has not stopped, so the
   * stop changes nothing. The account check takes seconds, so the agent is read again just before
   * either write the stop makes (the plan, or the cleanup for API billing), which an agent archived,
   * deleted or switched meanwhile does not get.
   */
  async function schedule(
    api: ResumerApi,
    agent: PaseoAgent,
    source: UsageSource,
    seen: SeenStop,
    options: { onlyIfNone: boolean; turn?: TurnState; observation?: SessionObservation; fallback?: () => Promise<void> },
  ): Promise<void> {
    const { resetAt: stated, at: observedAt, overload } = seen;
    const observation = options.observation ?? observeSession(agent.id);
    bindSession(observation, agent);
    // Only a parent agent's stops are resumed; a subagent's reservation is never planned.
    if (isSubagent(agent) || agent.provider !== seen.provider) {
      await options.fallback?.();
      return;
    }
    if (overload && !(await overloadRetry())) {
      await options.fallback?.();
      return;
    }
    const previous = (await store.list()).find((job) => job.agentId === agent.id);
    // A missed stop is planned unless a reservation is still waiting or being sent; after a sent
    // continue it counts as one more.
    // A pending row of a provider the agent has left does not wait: `replan` replaces it.
    const waits = (row: ResumeJob | null | undefined) => !!row && (row.state === "sending" || (row.state === "pending" && row.provider === seen.provider));
    if (options.onlyIfNone && waits(previous)) return;
    // The session may have closed or been replaced while the stop was being observed; never read
    // credentials for a route that no longer matches this observation, but still settle an
    // independently proven ordinary finish.
    if (!observationCurrent(observation) || !sessionCompatible(observation, agent)) {
      await options.fallback?.();
      return;
    }
    const session = routeOf(observation, seen.provider, previous);
    const { launch } = session;
    const at = now();
    // A notice or capacity failure supplies the schedule; bind identity without reading usage.
    const check = await inspect(api, agent, source, at, session, stated || overload ? "identity" : "usage");
    const baseline = options.turn ? options.turn.initialMarker ?? null : agent.lastUserMessageAt ?? null;
    if (check.auth === "api") {
      // Only this provider's reservation still waiting is canceled; a continue already sent was
      // reported. The session stays open, so its capture stays too: its next stop must find the
      // same route. A turn event acts only on the row it saw for both its pending row and sent record.
      const gate = await admitAtMutation(api, agent.id, seen.provider, source, options.turn, observation);
      if (!gate.allowed) return;
      const valid = () => observationCurrent(observation) && sessionCompatible(observation, gate.agent);
      const pinned = (current: ResumeJob) => !options.turn || samePinnedRow(current, options.turn);
      const own = (current: ResumeJob) => current.provider === seen.provider;
      await retire(agent.id, (current) => pinned(current) && own(current) && current.state === "pending",
        { ...API_ROUTE, title: titleOf(agent) }, { clearSent: (current) => pinned(current) && own(current), guard: valid });
      return;
    }
    const settings = await readSettings();
    if (!settings || !isProviderOn(agent.provider, settings)) {
      await options.fallback?.();
      return;
    }
    // A background agent is resumed only when the user turns that on.
    const background = await isBackground(api, agent);
    if (background && !settings.resumeBackground) {
      await options.fallback?.();
      return;
    }
    if (overload && !(await overloadRetry())) {
      await options.fallback?.();
      return;
    }
    const gate = await admitAtMutation(api, agent.id, seen.provider, source, options.turn, observation);
    if (!gate.allowed) return;
    const valid = () => observationCurrent(observation) && sessionCompatible(observation, gate.agent);
    const resetAt = gate.stop ? gate.stop.resetAt : stated;
    if (stated && !resetAt) return;
    const plan: Plan = resetAt ? { kind: "reset", resetAt } : planFor(check, at);
    const stop = {
      id: randomUUID(),
      agentId: agent.id, provider: seen.provider, plan, at: overload ? observedAt : at, baseline,
      stoppedAt: observedAt.toISOString(), identity: check.identity, model: subscriptionModel(agent), launch, background,
    };
    // Assigned inside the callback, which TypeScript does not follow.
    let ended = null as { row: ResumeJob; outcome: Outcome } | null;
    let written = null as ResumeJob | null;
    await store.update(agent.id, (current) => {
      if (!valid()) return undefined;
      if (options.onlyIfNone && waits(current)) return undefined;
      if (options.turn && !canWriteTurn(current, options.turn)) return undefined;
      const next = overload ? replanOverload(current, stop, random) : replan(current, stop);
      if (!next) return undefined;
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
    // Recorded outside the update so the job file is never held waiting on the history file.
    if (ended) await record(ended.row, { ...ended.outcome, title: titleOf(agent) });
    if (written) await retireIfSwitchedOff(written);
  }

  /** Whether a stored row is still the reservation a turn event saw, not a replacement or newer plan. */
  function samePinnedRow(current: ResumeJob, turn: TurnState): boolean {
    const pinned = turn.seenRow;
    return !!pinned && current.id === pinned.id && !isLater(current.baseline, pinned.baseline);
  }

  /** A turn-event stop still belongs to the row it saw, unless that row was replaced or replanned newer. */
  function canWriteTurn(current: ResumeJob | null, turn: TurnState): boolean {
    if (!turn.seenRow) return current === null;
    if (!current) {
      // A stop for a strictly later prompt owns a fresh plan even when another hook already
      // retired the seen pending row for that same prompt.
      return turn.seenRow.state === "pending" &&
        turn.initialMarker !== null && turn.initialMarker !== undefined &&
        isLater(turn.initialMarker, turn.seenRow.baseline);
    }
    return samePinnedRow(current, turn);
  }

  /**
   * Rechecks the bounded tail for every live stop, refreshes the agent at the mutation, and
   * refuses a stale turn while still retiring a seen pending row for a strictly newer marker.
   * An untagged stop that gains turn IDs is resolved against its scoped view.
   */
  async function admitAtMutation(
    api: ResumerApi,
    agentId: string,
    provider: string,
    source: UsageSource,
    turn?: TurnState,
    sessionObservation?: SessionObservation,
  ): Promise<{ allowed: boolean; stop?: LimitStop; agent?: PaseoAgent | null }> {
    const admitObserved = (
      observed: { agent: PaseoAgent | null; unreadable: boolean },
      allowUnreadable: boolean,
      stop?: LimitStop,
    ): { allowed: boolean; stop?: LimitStop; agent?: PaseoAgent | null } => {
      if (observed.unreadable) return stop ? { allowed: allowUnreadable, stop, agent: observed.agent } : { allowed: allowUnreadable, agent: observed.agent };
      if (!eligibleAgent(observed.agent, provider)) return { allowed: false, agent: observed.agent };
      return stop ? { allowed: true, stop, agent: observed.agent } : { allowed: true, agent: observed.agent };
    };
    const sessionStale = (agent: PaseoAgent | null) =>
      !!sessionObservation && (!observationCurrent(sessionObservation) || !sessionCompatible(sessionObservation, agent));
    if (!turn) {
      const observed = await refreshAgent(api, agentId);
      if (sessionStale(observed.agent)) return { allowed: false, agent: observed.agent };
      return admitObserved(observed, true);
    }
    const final = await observeFinalTurn(api, agentId, provider, source, turn);
    if (final.stale) return { allowed: false, agent: final.agent };
    if (final.decision) {
      const decision = final.decision;
      if (decision.kind === "ignore") return { allowed: false, agent: final.agent };
      if (decision.kind === "confirmedLimit") {
        if (sessionStale(final.agent)) return { allowed: false, agent: final.agent };
        return admitObserved(final, !turn.identified, { resetAt: decision.resetAt });
      }
      if (decision.kind === "confirmedOverload") {
        if (sessionStale(final.agent)) return { allowed: false, agent: final.agent };
        return admitObserved(final, !turn.identified);
      }
      // An independently proven ordinary finish settles even when the session changed; stale
      // evidence can still never authorize a plan or API cleanup.
      await settleFinalOrdinary(agentId, provider, turn, final);
      return { allowed: false, agent: final.agent };
    }
    if (sessionStale(final.agent)) return { allowed: false, agent: final.agent };
    return admitObserved(final, !turn.identified);
  }

  /** Keeps the latest verified marker by timestamp; an observed null stays distinct from unobserved. */
  function observeMarker(turn: TurnState, marker: string | null): void {
    if (marker === null) {
      if (turn.latestMarker === undefined) turn.latestMarker = null;
      return;
    }
    if (turn.latestMarker === undefined || turn.latestMarker === null || isLater(marker, turn.latestMarker)) {
      turn.latestMarker = marker;
    }
  }

  /** Whether a verified marker is strictly newer than the original pending row's baseline. */
  function hasVerifiedNewer(turn: TurnState): boolean {
    const row = turn.seenRow;
    return !!row && row.state === "pending" && typeof turn.latestMarker === "string" &&
      isLater(turn.latestMarker, row.baseline);
  }

  /** Independently retires the pending row seen for the latest verified newer marker, without rechecking unchanged markers. */
  async function retireObservedNewer(agentId: string, turn: TurnState): Promise<void> {
    if (turn.retiredMarker === null) return;
    const row = turn.seenRow;
    const marker = turn.latestMarker;
    if (!row || row.state !== "pending" || typeof marker !== "string") return;
    if (!isLater(marker, row.baseline) || turn.retiredMarker === marker) return;
    turn.retiredMarker = marker;
    if (await retireNewer(agentId, row, marker)) turn.retiredMarker = null;
  }

  /** A pending row seen by this event is retired for a marker newer than its stored baseline, once. */
  async function retireNewer(agentId: string, row: ResumeJob | null, marker: string | null): Promise<boolean> {
    if (!row || row.state !== "pending" || !marker) return false;
    return retire(agentId, (current) =>
      current.id === row.id && current.state === "pending" && isLater(marker, current.baseline), NEW_MESSAGE);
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

  /** The agent's latest timeline entries, oldest first; none, and a log line, when they cannot be read. */
  async function timelineTail(api: ResumerApi, agentId: string): Promise<AgentTimelineEntry[]> {
    let page;
    try {
      page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: TAIL_TIMELINE_ITEMS });
    } catch (error) {
      // A timeline this one agent cannot supply counts as empty; a closed connection is not
      // about the agent at all, so the scan or turn end stops there.
      throwIfConnectionClosed(error);
      page = { error: String(error), entries: [] };
    }
    if (page.error) {
      console.error(`[usage-auto-resume] could not read the timeline of ${agentId}`, page.error);
      return [];
    }
    return [...page.entries].sort((left, right) => left.seqStart - right.seqStart);
  }

  /**
   * Finds agents that a limit stopped while this plugin was not running (before install, or
   * during a reload), whose turn_ended was therefore never seen. Codex failures leave the
   * agent in `error` with the notice as `lastError`; Claude, and Antigravity over ACP (Paseo
   * 0.17), end idle with a closing notice. An agent whose runtime Paseo released since is `closed`
   * and keeps that error until its next turn, so it is judged by the error alone: its timeline is
   * not read, which would load the agent again on Paseo 0.18 and earlier. Its stop is counted from
   * updatedAt, which is the stop or a later change to the closed agent, never earlier.
   */
  async function scan(api: ResumerApi): Promise<void> {
    const settings = await readSettings();
    if (!settings) return;
    const { config } = await api.config.get();
    // Visibility does not opt an agent out of recovery, so background work is scanned too.
    const filter = { statuses: ["idle", "error", "closed"] satisfies PaseoAgent["status"][], includeBackground: true };
    const query: NonNullable<Parameters<ResumerApi["agents"]["list"]>[0]> = {
      filter,
      sort: [{ key: "updated_at", direction: "desc" }],
      page: { limit: 200 },
    };
    const { entries } = await api.agents.list(query);
    const since = now().getTime() - SCAN_WINDOW_MS;
    for (const { agent } of entries) {
      // A subagent is the parent's to resume, so it is skipped before any workspace or timeline read.
      if (isSubagent(agent)) continue;
      const observation = observeSession(agent.id);
      const source = isProviderOn(agent.provider, settings) ? cliFor(config, agent.provider) : null;
      if (!source || agent.archivedAt) continue;
      if (Date.parse(agent.updatedAt) < since) continue;
      // Paseo also moves a closed agent's updatedAt when it is marked read, renamed, labelled or restored,
      // so its error is recent only if the prompt of the turn that failed is.
      if (agent.status === "closed" && !(Date.parse(agent.lastUserMessageAt ?? "") >= since)) continue;
      if (agent.activeTurn || agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") continue;
      // Read the workspace only for agents that could be scheduled; it is not needed to filter.
      if (!settings.resumeBackground && (await isBackground(api, agent))) continue;
      // Paseo moves updatedAt when a turn ends, so a prompt recorded after it is a new message.
      const observedAt = new Date(agent.updatedAt);
      let stop = null;
      if (agent.status !== "idle" && agent.lastError) {
        stop = detectLimitStop({ kind: "failed", error: { message: agent.lastError } }, [], observedAt);
      } else if (agent.status !== "closed" && (source === "claude" || source === "antigravity")) {
        stop = detectLimitStop({ kind: "completed" }, itemsOf(await timelineTail(api, agent.id)), observedAt);
      }
      if (stop) await schedule(api, agent, source, { provider: agent.provider, resetAt: stop.resetAt, at: observedAt }, { onlyIfNone: true, observation });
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
   * A sent record `matches` rejects is removed in the same update without a report when
   * `clearSent` accepts it; a continue still being sent keeps its claim.
   * Returns whether a matching job was removed; one that changed meanwhile is left alone, or only
   * cleared, and nothing is recorded.
   */
  async function retire(agentId: string, matches: (current: ResumeJob) => boolean, outcome: Outcome, options: { clearSent?: (current: ResumeJob) => boolean; guard?: () => boolean } = {}): Promise<boolean> {
    // Assigned inside the callback, which TypeScript does not follow.
    let removed = null as ResumeJob | null;
    await store.update(agentId, (current) => {
      if (options.guard && !options.guard()) return undefined;
      if (!current) return undefined;
      if (!matches(current)) return current.state === "sent" && options.clearSent?.(current) ? null : undefined;
      removed = current;
      return null;
    });
    if (!removed) return false;
    log(outcome.outcome === "interrupted" ? `dropped interrupted continue for ${agentId}` : `${outcome.outcome} ${agentId}: ${outcome.detail}`);
    await record(removed, outcome);
    return true;
  }

  /** An archived agent's reservation goes with it; a continue already sent is cleared quietly. */
  async function forget(agentId: string): Promise<void> {
    bumpSession(agentId);
    launches.delete(agentId);
    await retire(agentId, (job) => job.state === "pending", canceled("archived", "agent was archived"), { clearSent: () => true });
  }

  /**
   * A used-up window, or a stated reset still ahead, moves a due job to when it renews; unverified
   * auth or usage moves it to the next check. Stale when the observed session was invalidated.
   */
  async function postpone(job: ResumeJob, check: SubscriptionCheck, at: Date, launch: ResumeJob["launch"], valid: () => boolean, precheck?: () => Promise<boolean>): Promise<"postponed" | "stale" | "continue"> {
    const hold = usageHold(check, at);
    const stated = job.resetAt && Date.parse(job.resetAt) > at.getTime() ? new Date(job.resetAt) : null;
    const renewsAt = renewalFor(hold, stated);
    if (hold.kind === "ready" && !renewsAt) return "continue";
    if (precheck && !(await precheck())) return "stale";
    if (!valid()) return "stale";
    const waiting = hold.kind === "unverified" ? hold.waiting : "usage";
    let stale = false;
    await store.update(job.agentId, (current) => {
      if (!valid()) {
        stale = true;
        return undefined;
      }
      return current && isSameJob(current, job) && current.enabled
        ? postponed(current, { renewsAt, waiting, identity: check.identity, at, usedUp: hold.kind === "used_up", launch: verifiedLaunch(check, launch) }) : undefined;
    });
    return stale ? "stale" : "postponed";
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
    const staleDelivery = (): Delivery => ({ result: "changed" });
    const cancel = async (outcome: Cancellation, guard?: () => boolean): Promise<Delivery> => {
      const removed = await retire(job.agentId, same, { ...outcome, trigger }, guard ? { guard } : {});
      return removed ? { result: "canceled", reason: outcome.reason } : { result: "changed" };
    };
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
    ): Promise<Delivery | PaseoAgent> => {
      // A subagent is the parent's to resume: a reservation made before this check ends here, ahead
      // of the background switch and every other check, like an agent that is gone.
      if (agent && isSubagent(agent)) return cancel({ ...subagentCanceled(), title });
      // Step 2 precedes the agent's state: the stored flag decides on its own, even when the agent
      // is gone, and a row written before the switch existed reads the agent when it still exists.
      if (!settings.resumeBackground && (job.background === true || (agent && (await isBackground(api, agent))))) {
        return cancel({ ...backgroundOff(), title });
      }
      const gate = agentGate(job, agent, mode, source);
      if (gate) return gated(gate, title);
      // agentGate returned null, which it only does for an agent it found.
      return agent!;
    };

    const labs = await labsGate(null);
    if (labs) return labs;
    const settings = await checkProvider(null);
    if ("result" in settings) return settings;
    const source = cliFor((await api.config.get()).config, job.provider);
    if (!source) return cancel(canceled("unsupported_cli", `${job.provider} no longer runs Claude, Codex, Antigravity, or OpenCode`));
    const observation = observeSession(job.agentId);
    const preAgent = await loadAgent(api, job.agentId);
    bindSession(observation, preAgent);
    const title = preAgent && titleOf(preAgent);
    const agent = await checkAgent(preAgent, settings, source, title);
    if ("result" in agent) return agent;
    if (!observationCurrent(observation)) return staleDelivery();
    // Early inspection-derived results must not outlive a runtime session replacement either.
    const earlySessionValid = async (): Promise<boolean> => {
      if (!observationCurrent(observation)) return false;
      if (!observation.sessionId) return true;
      const refreshed = await refreshAgent(api, job.agentId);
      return observationCurrent(observation) && !refreshed.unreadable &&
        eligibleAgent(refreshed.agent, job.provider) && sessionCompatible(observation, refreshed.agent);
    };
    const session = routeOf(observation, job.provider, job);
    const check = await inspect(api, agent, source, at, session);
    if (!observationCurrent(observation)) return staleDelivery();
    if (check.auth === "api") {
      if (!(await earlySessionValid())) return staleDelivery();
      return cancel({ ...API_ROUTE, title }, () => observationCurrent(observation));
    }
    if (job.identity && check.identity && job.identity !== check.identity) {
      if (!(await earlySessionValid())) return staleDelivery();
      return cancel({ ...ACCOUNT_CHANGED, title }, () => observationCurrent(observation));
    }
    // A pinned identity that the check cannot confirm cannot authorize a ready continue.
    const effective = job.identity && check.auth === "subscription" && check.status === "ready" && !check.identity
      ? { ...check, status: "unknown" as const }
      : check;
    if (manual) {
      // Only the account's own usage holds a continue the user asked for; the notice may be outdated.
      const hold = usageHold(effective, at);
      if (hold.kind !== "ready") {
        if (!(await earlySessionValid()) || !observationCurrent(observation)) return staleDelivery();
        // Blocked, it keeps its time and switch, but the account and the session that verified it are still saved.
        const update = { identity: check.identity, launch: verifiedLaunch(check, session.launch) };
        if (verified(job, update)) {
          let applied = false;
          await store.update(job.agentId, (current) => {
            if (!observationCurrent(observation) || !current || !same(current)) return undefined;
            const next = verified(current, update);
            if (!next) return undefined;
            applied = true;
            return next;
          });
          if (!applied && !observationCurrent(observation)) return staleDelivery();
        }
      }
      if (hold.kind === "used_up") return { result: "used_up", until: hold.renews?.toISOString() ?? null };
      if (hold.kind === "unverified") return { result: "unverified", waiting: hold.waiting };
    } else {
      const held = await postpone(job, effective, at, session.launch, () => observationCurrent(observation), earlySessionValid);
      if (held === "stale") return staleDelivery();
      if (held === "postponed") return { result: "postponed" };
    }
    // Once usage lets the continue go, and before the second reading below, so a provider switched
    // during this read is still seen: the prompts the timeline recorded stand in for a message time
    // the agent record lost. On Paseo 0.18 and earlier, reading the timeline loads a closed agent,
    // which the continue would reopen anyway. One that cannot be read leaves the agent's message
    // time to decide.
    if (job.stoppedAt && promptRecordedAfter(await timelineTail(api, job.agentId), job.stoppedAt)) {
      return cancel({ ...NEW_MESSAGE, title });
    }
    // The usage lookup takes seconds, and Paseo's send unarchives an agent, clears its permission
    // requests and replaces a running turn, so the agent and the switches are read once more just
    // before the claim. The agent is read first, then the provider settings and the workspace's
    // background flag, and Labs last, so a switch turned off during any of them is seen.
    const latestAgent = await loadAgent(api, job.agentId);
    const latestTitle = (latestAgent && titleOf(latestAgent)) ?? title;
    const currentSettings = await checkProvider(latestTitle);
    if ("result" in currentSettings) return currentSettings;
    const rechecked = await checkAgent(latestAgent, currentSettings, source, latestTitle);
    if ("result" in rechecked) return rechecked;
    const latestLabs = await labsGate(latestTitle);
    if (latestLabs) return latestLabs;
    // Claim before sending so a crash mid-send, or a tick and Resume now at once, never delivers
    // a second continue. The current row decides: the job may have been turned off while the
    // agent was being checked, which only stops the tick.
    // Assigned inside the callback, which TypeScript does not follow. The returned row cannot
    // tell: a row another attempt already claimed comes back unchanged, also as `sending`.
    // The note is taken from the claimed row, not `job`: one saved while the agent was being
    // checked must go with it, and `isSameJob` ignores notes so that saving one never fails a claim.
    let won = false as boolean;
    let note: string | undefined;
    let prior: ResumeJob | null = null;
    const claimId = randomUUID();
    const owns = (current: ResumeJob | null | undefined): current is ResumeJob =>
      current?.state === "sending" && current.id === job.id && current.claimId === claimId;
    const finalValid = observationCurrent(observation) && sessionCompatible(observation, latestAgent);
    const latest = await store.update(job.agentId, (current) => {
      if (!current || !isSameJob(current, job) || (!manual && !current.enabled)) return undefined;
      if (!finalValid || !observationCurrent(observation)) return undefined;
      won = true;
      prior = current;
      note = current.note;
      return claimed(current, check.identity, verifiedLaunch(check, session.launch), claimId);
    });
    if (!won) return staleResult(latest);
    // Read once claimed, so a prompt saved while the agent was being checked is the one sent. A
    // failure here must not leave the claim behind, so it falls back to the built-in prompt.
    const custom = (await readResumeSettings())?.continuePrompt ?? null;
    if (!observationCurrent(observation)) {
      // The session was replaced while the prompt settings were read: restore the exact pending
      // row only while it is still this claim, never a newer or replaced row.
      await store.update(job.agentId, (current) => (owns(current) ? prior! : undefined));
      return staleDelivery();
    }
    try {
      // A turn that starts after the last check is steered, not replaced, where the provider can.
      await api.agents.ref(job.agentId).send(continuePrompt({ custom, note, kind: job.kind }), { activeTurnBehavior: "steer" });
    } catch (error) {
      // A send cut by the daemon closing may already have gone, and its claim is what the next
      // start's recover() drops as interrupted. Only a real send failure is reported as one.
      if (isConnectionClosed(error)) throw error;
      await store.update(job.agentId, (current) => (owns(current) ? null : undefined));
      console.error(`[usage-auto-resume] could not continue ${job.agentId}`, String(error));
      await record(job, { outcome: "send_failed", title: latestTitle, trigger });
      return { result: "send_failed" };
    }
    // The sent row stays until the agent's next turn ends, which clears it without a report. The
    // note went with the continue, so the user's text is not kept any longer.
    await store.update(job.agentId, (current) => (owns(current) ? sent(current) : undefined));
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
    sessionClosed,
    attach,
    onTurnEnded,
    onTurnStarted,
    forget,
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
