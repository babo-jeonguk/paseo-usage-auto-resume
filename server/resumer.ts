import { subscriptionModel, type AgentTimelineEntry, type AgentTimelineItem, type PaseoAgent, type PaseoApi } from "./paseo-types";
import type { PluginHookEvents, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { randomUUID } from "node:crypto";
import { API_ROUTE, backgroundOff, canceled, NEW_MESSAGE, providerOff, resolveLiveSettlement, turnAction, turnEventOf, type Cancellation, type TurnEvent } from "./decisions";
import { pinned, scanWaits, type Pin, type Plan, type Retire } from "./reservation";
import { createStoredReservations } from "./stored-reservations";
import { detectOverloadStop } from "./overload";
import { detectLimitStop, type LimitStop } from "./limit";
import type { HistoryRow, ResumeNowResult, ScheduledJob } from "../shared/rpc";
import type { HistoryStore } from "./history";
import type { JobStore, ResumeJob } from "./store";
import { createSubscriptionReader, type LaunchContext, type SubscriptionReader } from "./subscription";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, isProviderOn, type ProviderSettings, type ResumeSettings, type UsageSource } from "../shared/settings";
import { cliFor, providerLabels } from "./providers";
import { planFor, unknownCheck, type SubscriptionCheck } from "./quota";
import { continuePrompt, DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { checkCli, checkLabs, checkProvider, decideLive, decideUsage, scopePlan } from "./delivery-policy";
import { readBackground } from "./background";
import { isConnectionClosed, throwIfConnectionClosed } from "./connection";
import { isSubagent } from "./subagent";
import { isNotificationOnlyTurn, liveTurnView, promptRecordedAfter, type LiveTurnView } from "./timeline";
import { agentOrNull, agentOrThrow, paseoResumeReads, type AgentRead } from "./resume-reads";
import { createSessionFreshness, eligibleFor, type AtWrite, type Observation } from "./session-freshness";
import { createMarkerLedger, type MarkerLedger } from "./turn-observation";

/** Kept for callers that compare against the built-in prompt; sends go through `continuePrompt`. */
export const CONTINUE_PROMPT = DEFAULT_CONTINUE_PROMPT;

/** Startup scan looks at agents active this recently; older stops are left to the user. */
const SCAN_WINDOW_MS = 12 * 3_600_000;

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
  readonly turnId: string | null;
  readonly seenRow: ResumeJob | null;
  readonly markers: MarkerLedger;
  readonly identified: boolean;
  readonly outcome: TurnEnded["outcome"];
  readonly observedAt: Date;
  readonly provisional: ProvisionalStop | null;
}

/** One final live-tail and agent observation, already resolved when turn IDs changed the evidence. */
interface FinalTurnObservation {
  agent: PaseoAgent | null;
  unreadable: boolean;
  stale: boolean;
  decision: ReturnType<typeof resolveLiveSettlement> | null;
}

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

/** The tick's attempt at a due job, or Resume now's on the user's request. */
type DeliverMode = "auto" | "manual";

/**
 * What one delivery attempt did. `skipped` (turned off at its time) and `postponed` (moved to
 * when its usage renews or can be checked again) belong to the tick alone.
 */
type Delivery = ResumeNowResult | { result: "skipped" } | { result: "postponed" };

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
  const rows = createStoredReservations({ store, history, random, now });
  let paseo: ResumerApi | null = null;
  let ticking = false;
  const sessions = createSessionFreshness();
  const readSubscription = options.readSubscription ?? createSubscriptionReader();
  const inspect = async (api: ResumerApi, agent: PaseoAgent, source: UsageSource, at: Date, { launch, tokens }: ReturnType<Observation["route"]>, mode?: "identity" | "usage") => {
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

  function sessionClosed(agentId: string): void {
    sessions.closed(agentId);
  }

  // Only the fields read here, so the request type can grow across Paseo versions.
  function rememberSession(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { labels?: PluginSessionOpenRequest["labels"] | null }): void {
    sessions.opened(request);
  }

  /** The CLI behind a provider that is turned on, or null when its agents are not resumed. */
  async function resumableSource(api: ResumerApi, provider: string, settings: ProviderSettings): Promise<UsageSource | null> {
    if (!isProviderOn(provider, settings)) return null;
    return cliFor((await api.config.get()).config, provider);
  }

  async function onTurnEnded(event: TurnEnded, api: ResumerApi): Promise<void> {
    try {
      const { outcome } = event;
      const observation = sessions.begin(event.agent.id);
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
        let observed = await paseoResumeReads(api).agent(event.agent.id);
        if (observed.kind === "unreadable") observed = await paseoResumeReads(api).agent(event.agent.id);
        if (observed.kind === "unreadable") {
          initialMarker = undefined;
          latestMarker = undefined;
        } else {
          initialAgent = agentOrNull(observed);
          observation.bindFirst(initialAgent);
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
        const entries = await paseoResumeReads(api).tail(event.agent.id);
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
        markers: createMarkerLedger({ seenRow, initialMarker, latestMarker }, (row, marker) => retireNewer(event.agent.id, row, marker)),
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
      const loaded = agentOrNull(await paseoResumeReads(api).agent(agent.id));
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
      observation: Observation;
    },
  ): Promise<void> {
    const state = options.turn;
    const { initialAgent, view } = options;
    const row = state.seenRow;
    // The timeline read is async; a canceled turn has no tail to read. Read the agent again after
    // a tail read to see a marker or active turn that changed meanwhile.
    let agent = initialAgent;
    if (view) {
      const refreshed = await paseoResumeReads(api).agent(agentId);
      agent = agentOrNull(refreshed);
      if (refreshed.kind !== "unreadable") {
        state.markers.observe(agent ? agent.lastUserMessageAt ?? null : null);
        options.observation.bindFirst(agent);
      }
    }
    if (view && agent) state.markers.repairInitial(agent.lastUserMessageAt ?? null);
    await state.markers.retireNewer();
    const newer = state.markers.newer();
    const activeConflict = activeTurnConflicts(initialAgent, state.turnId) || activeTurnConflicts(agent, state.turnId);
    const markerAdvanced = state.markers.advanced();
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
      await rows.retire(agentId, { kind: "turnPending", seen: row }, action.cancel);
    }
    if (action.clearSent) await rows.clearFinished(agentId, row);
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
    const entries = await paseoResumeReads(api).tail(agentId);
    const finalView = liveTurnView(entries, turn.turnId);
    const lostIds = turn.identified && !finalView.identified;
    const tailStale = finalView.stale || lostIds;
    const transition = !turn.identified && finalView.identified && !!turn.provisional;
    const overloadSource = transition && !tailStale && turn.provisional
      ? await settlementOverloadSource(api, provider, turn.provisional, source)
      : null;
    const refreshed = await paseoResumeReads(api).agent(agentId);
    const latest = agentOrNull(refreshed);
    if (refreshed.kind !== "unreadable") turn.markers.observe(latest ? latest.lastUserMessageAt ?? null : null);
    await turn.markers.retireNewer();
    const markerAdvanced = turn.markers.advanced();
    const stale = tailStale || activeTurnConflicts(latest, turn.turnId) || markerAdvanced;
    const decision = transition && !stale && turn.provisional
      ? resolveLiveSettlement({
          outcome: turn.outcome, observedAt: turn.observedAt, entries, view: finalView,
          turnId: turn.turnId, provisional: turn.provisional.kind, overloadSource,
        })
      : null;
    return { agent: latest, unreadable: refreshed.kind === "unreadable", stale, decision };
  }

  /** Applies a resolved ordinary finish to the pinned row, once the current agent is readable and eligible. */
  async function settleFinalOrdinary(
    agentId: string,
    provider: string,
    turn: TurnState,
    observation: FinalTurnObservation,
  ): Promise<void> {
    if (observation.decision?.kind !== "ordinary" || observation.decision.outcome !== "finished") return;
    if (observation.unreadable || !eligibleFor(observation.agent, provider)) return;
    await applyOrdinaryAction(agentId, turn.markers.newer() ? null : turn.seenRow, observation.agent, "finished", provider);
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
    options: { onlyIfNone: boolean; turn?: TurnState; observation?: Observation; fallback?: () => Promise<void> },
  ): Promise<void> {
    const { resetAt: stated, at: observedAt, overload } = seen;
    const observation = options.observation ?? sessions.begin(agent.id);
    observation.bindFirst(agent);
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
    if (options.onlyIfNone && scanWaits(previous, seen.provider)) return;
    // The session may have closed or been replaced while the stop was being observed; never read
    // credentials for a route that no longer matches this observation, but still settle an
    // independently proven ordinary finish.
    if (!observation.against(agent)()) {
      await options.fallback?.();
      return;
    }
    const session = observation.route(seen.provider, previous);
    const { launch } = session;
    const at = now();
    // A notice or capacity failure supplies the schedule; bind identity without reading usage.
    const check = await inspect(api, agent, source, at, session, stated || overload ? "identity" : "usage");
    const baseline = options.turn ? options.turn.markers.baseline() : agent.lastUserMessageAt ?? null;
    if (check.auth === "api") {
      // Only this provider's reservation still waiting is canceled; a continue already sent was
      // reported. The session stays open, so its capture stays too: its next stop must find the
      // same route. A turn event acts only on the row it saw for both its pending row and sent record.
      const gate = await admitAtMutation(api, agent.id, seen.provider, source, options.turn, observation);
      if (!gate.valid) return;
      const valid = gate.valid;
      const request: Exclude<Retire, { kind: "turnSent" }> = options.turn
        ? { kind: "api", provider: seen.provider, seen: { row: options.turn.seenRow, initialMarker: options.turn.markers.initialMarker } }
        : { kind: "api", provider: seen.provider };
      await rows.retire(agent.id, request, { ...API_ROUTE, title: titleOf(agent) }, valid);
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
    if (!gate.valid) return;
    const valid = gate.valid;
    const resetAt = gate.stop ? gate.stop.resetAt : stated;
    if (stated && !resetAt) return;
    const plan: Plan = resetAt ? { kind: "reset", resetAt } : planFor(check, at);
    const stop = {
      id: randomUUID(),
      agentId: agent.id, provider: seen.provider, plan, at: overload ? observedAt : at, baseline,
      stoppedAt: observedAt.toISOString(), identity: check.identity, model: subscriptionModel(agent), launch, background,
    };
    const written = await rows.plan(
      stop,
      overload ? "overload" : "limit",
      options.turn ? { kind: "turn", seen: { row: options.turn.seenRow, initialMarker: options.turn.markers.initialMarker } } : { kind: "scan" },
      valid,
      titleOf(agent),
    );
    if (written) await retireIfSwitchedOff(written);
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
    turn: TurnState | undefined,
    observation: Observation,
  ): Promise<{ valid: AtWrite | null; stop?: LimitStop; agent?: PaseoAgent | null }> {
    const readOf = (final: FinalTurnObservation): AgentRead =>
      final.unreadable
        ? { kind: "unreadable", cause: undefined }
        : final.agent ? { kind: "found", agent: final.agent } : { kind: "missing" };
    const admitted = (
      read: AgentRead,
      unreadable: "allow" | "deny",
      stop?: LimitStop,
    ): { valid: AtWrite | null; stop?: LimitStop; agent?: PaseoAgent | null } => {
      const agent = agentOrNull(read);
      const valid = observation.admit(provider, read, unreadable);
      if (!valid) return { valid: null, agent };
      return stop ? { valid, stop, agent } : { valid, agent };
    };
    if (!turn) {
      const read = await paseoResumeReads(api).agent(agentId);
      return admitted(read, "allow");
    }
    const final = await observeFinalTurn(api, agentId, provider, source, turn);
    if (final.stale) return { valid: null, agent: final.agent };
    if (final.decision) {
      const decision = final.decision;
      if (decision.kind === "ignore") return { valid: null, agent: final.agent };
      if (decision.kind === "confirmedLimit") {
        return admitted(readOf(final), !turn.identified ? "allow" : "deny", { resetAt: decision.resetAt });
      }
      if (decision.kind === "confirmedOverload") {
        return admitted(readOf(final), !turn.identified ? "allow" : "deny");
      }
      // An independently proven ordinary finish settles even when the session changed; stale
      // evidence can still never authorize a plan or API cleanup.
      await settleFinalOrdinary(agentId, provider, turn, final);
      return { valid: null, agent: final.agent };
    }
    return admitted(readOf(final), !turn.identified ? "allow" : "deny");
  }

  /** A pending row seen by this event is retired for a marker newer than its stored baseline, once. */
  async function retireNewer(agentId: string, row: ResumeJob | null, marker: string | null): Promise<boolean> {
    if (!row || row.state !== "pending" || !marker) return false;
    return rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE);
  }

  /**
   * The switches were read before the write, and turning one off sweeps only the reservations
   * stored when it runs. Reading them again after the write closes that gap for both switches: a
   * sweep that ran first is seen here as the switch being off, and one that runs later finds the
   * row. The row stored now decides, as in the sweeps, so one planned again or a switch turned
   * back on meanwhile is left alone. Unreadable settings retire nothing.
   */
  async function retireIfSwitchedOff(job: ResumeJob): Promise<void> {
    const settings = await readSettings();
    if (settings && !isProviderOn(job.provider, settings)) {
      if (await rows.retire(job.agentId, { kind: "providerOff", settings, id: job.id }, providerOff(job.provider))) return;
    }
    if (settings && !settings.resumeBackground) {
      if (await rows.retire(job.agentId, { kind: "backgroundOff", id: job.id }, backgroundOff())) return;
    }
    if ((await overloadRetry()) === false) {
      await rows.retire(job.agentId, { kind: "overloadOff", id: job.id }, canceled("overload_off", "overload retry turned off"));
    }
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
      const observation = sessions.begin(agent.id);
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
        stop = detectLimitStop({ kind: "completed" }, itemsOf(await paseoResumeReads(api).tail(agent.id)), observedAt);
      }
      if (stop) await schedule(api, agent, source, { provider: agent.provider, resetAt: stop.resetAt, at: observedAt }, { onlyIfNone: true, observation });
    }
  }

  /** An archived agent's reservation goes with it; a continue already sent is cleared quietly. */
  async function forget(agentId: string): Promise<void> {
    sessions.forgotten(agentId);
    await rows.retire(agentId, { kind: "archived" }, canceled("archived", "agent was archived"));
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
    const staleDelivery = (): Delivery => ({ result: "changed" });
    const cancel = async (outcome: Cancellation, guard?: () => boolean): Promise<Delivery> => {
      const removed = await rows.retire(job.agentId, { kind: "checked", checked: job }, { ...outcome, trigger }, guard);
      return removed ? { result: "canceled", reason: outcome.reason } : { result: "changed" };
    };
    const labsGate = async (title: string | null): Promise<Delivery | null> => {
      if (job.kind !== "overload") return null;
      const labs = checkLabs(job, await overloadRetry());
      if (labs.kind === "unavailable") return { result: "unavailable" };
      if (labs.kind === "cancel") return cancel({ ...labs.outcome, title });
      return null;
    };
    const providerGate = async (title: string | null): Promise<Delivery | ProviderSettings> => {
      const p = checkProvider(job, await readSettings());
      if (p.kind === "unavailable") return { result: "unavailable" };
      if (p.kind === "cancel") return cancel({ ...p.outcome, title });
      return p.settings;
    };
    const checkAgent = async (
      agent: PaseoAgent | null,
      settings: ProviderSettings,
      source: UsageSource,
      title: string | null,
    ): Promise<Delivery | PaseoAgent> => {
      // A subagent is the parent's to resume: a reservation made before this check ends here, ahead
      // of the background switch and every other check, like an agent that is gone. Step 2 precedes
      // the agent's state: the stored flag decides on its own, even when the agent is gone, and a
      // row written before the switch existed reads the agent when it still exists.
      const plan = scopePlan(job, settings, agent);
      const scope = typeof plan === "object"
        ? (await isBackground(api, plan.readBackgroundFor) ? "blockedBackground" : "ordinary")
        : plan;
      const live = decideLive(job, mode, { source, agent, scope });
      if (live.kind === "cancel") return cancel({ ...live.outcome, title });
      // A turn holds the continue without reading usage; the tick tries again after it.
      if (live.kind === "busy") return { result: "busy" };
      if (live.kind === "skip") {
        // Switching it back on just now keeps it; the next tick sends it.
        const removed = await rows.retire(job.agentId, { kind: "checkedSkip", checked: job }, { outcome: "skipped", detail: "turned off in Auto Resume" });
        return removed ? { result: "skipped" } : { result: "changed" };
      }
      return live.agent;
    };

    const labs = await labsGate(null);
    if (labs) return labs;
    const settings = await providerGate(null);
    if ("result" in settings) return settings;
    const cli = checkCli(job, cliFor((await api.config.get()).config, job.provider));
    if (cli.kind === "cancel") return cancel(cli.outcome);
    const { source } = cli;
    const observation = sessions.begin(job.agentId);
    const preAgent = agentOrThrow(await paseoResumeReads(api).agent(job.agentId));
    observation.bindFirst(preAgent);
    const title = preAgent && titleOf(preAgent);
    const agent = await checkAgent(preAgent, settings, source, title);
    if ("result" in agent) return agent;
    if (!observation.current()) return staleDelivery();
    // Early inspection-derived results must not outlive a runtime session replacement either.
    const earlySessionValid = () => observation.beforeEarlyResult(job.provider, () => paseoResumeReads(api).agent(job.agentId));
    const session = observation.route(job.provider, job);
    const check = await inspect(api, agent, source, at, session);
    if (!observation.current()) return staleDelivery();
    const usage = decideUsage(job, mode, at, check);
    if (usage.kind === "cancel") {
      if (!(await earlySessionValid())) return staleDelivery();
      return cancel({ ...usage.outcome, title }, observation.current);
    }
    if (usage.kind === "keep") {
      if (!(await earlySessionValid())) return staleDelivery();
      // Blocked, it keeps its time and switch, but the account and the session that verified it are still saved.
      const held = await rows.verifyHeld(job, { identity: check.identity, launch: verifiedLaunch(check, session.launch) }, observation.current);
      if (held === "stale") return staleDelivery();
      return usage.answer;
    }
    if (usage.kind === "postpone") {
      if (!(await earlySessionValid())) return staleDelivery();
      const held = await rows.postpone(job, {
        renewsAt: usage.renewsAt, waiting: usage.waiting, identity: check.identity, at, usedUp: usage.usedUp,
        launch: verifiedLaunch(check, session.launch),
      }, observation.current);
      if (held === "stale") return staleDelivery();
      return { result: "postponed" };
    }
    // Once usage lets the continue go, and before the second reading below, so a provider switched
    // during this read is still seen: the prompts the timeline recorded stand in for a message time
    // the agent record lost. On Paseo 0.18 and earlier, reading the timeline loads a closed agent,
    // which the continue would reopen anyway. One that cannot be read leaves the agent's message
    // time to decide.
    if (job.stoppedAt && promptRecordedAfter(await paseoResumeReads(api).tail(job.agentId), job.stoppedAt)) {
      return cancel({ ...NEW_MESSAGE, title });
    }
    // The usage lookup takes seconds, and Paseo's send unarchives an agent, clears its permission
    // requests and replaces a running turn, so the agent and the switches are read once more just
    // before the claim. The agent is read first, then the provider settings and the workspace's
    // background flag, and Labs last, so a switch turned off during any of them is seen.
    const latestAgent = agentOrThrow(await paseoResumeReads(api).agent(job.agentId));
    const latestTitle = (latestAgent && titleOf(latestAgent)) ?? title;
    const currentSettings = await providerGate(latestTitle);
    if ("result" in currentSettings) return currentSettings;
    const rechecked = await checkAgent(latestAgent, currentSettings, source, latestTitle);
    if ("result" in rechecked) return rechecked;
    const latestLabs = await labsGate(latestTitle);
    if (latestLabs) return latestLabs;
    // Claim before sending so a crash mid-send, or a tick and Resume now at once, never delivers
    // a second continue. The current row decides: the job may have been turned off while the
    // agent was being checked, which only stops the tick.
    const finalValid = observation.against(latestAgent)();
    const claim = await rows.claim(
      job,
      mode,
      { identity: check.identity, launch: verifiedLaunch(check, session.launch) },
      () => finalValid && observation.current(),
    );
    if (claim.result !== "claimed") return { result: claim.result };
    const { ticket } = claim;
    const note = ticket.prior.note;
    // Read once claimed, so a prompt saved while the agent was being checked is the one sent. A
    // failure here must not leave the claim behind, so it falls back to the built-in prompt.
    const custom = (await readResumeSettings())?.continuePrompt ?? null;
    if (!observation.current()) {
      // The session was replaced while the prompt settings were read: restore the exact pending
      // row only while it is still this claim, never a newer or replaced row.
      await rows.finish(ticket, { kind: "restore" });
      return staleDelivery();
    }
    try {
      // A turn that starts after the last check is steered, not replaced, where the provider can.
      await api.agents.ref(job.agentId).send(continuePrompt({ custom, note, kind: job.kind }), { activeTurnBehavior: "steer" });
    } catch (error) {
      // A send cut by the daemon closing may already have gone, and its claim is what the next
      // start's recover() drops as interrupted. Only a real send failure is reported as one.
      if (isConnectionClosed(error)) throw error;
      await rows.finish(ticket, { kind: "failed", title: latestTitle, trigger, cause: error });
      return { result: "send_failed" };
    }
    await rows.finish(ticket, { kind: "sent", title: latestTitle, trigger });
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
      await rows.retire(job.agentId, { kind: "providerOff", settings }, providerOff(job.provider));
    }
    // Pass 2: the background switch, only once an agent can be read and it is off.
    if (settings.resumeBackground || !paseo) return;
    for (const job of jobs) {
      if (job.state !== "pending" || !isProviderOn(job.provider, settings) || job.background !== true) continue;
      let agent: PaseoAgent | null;
      try {
        agent = agentOrThrow(await paseoResumeReads(paseo).agent(job.agentId));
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
      await rows.retire(job.agentId, { kind: "backgroundOff", settings: latest, id: job.id }, backgroundOff());
    }
  }

  /** Labs off retires pending capacity retries; enabling never restores them, and unreadable settings keep them. */
  async function reconcileOverload(): Promise<void> {
    if ((await overloadRetry()) !== false) return;
    for (const job of await store.list()) {
      if (job.kind !== "overload" || job.state !== "pending") continue;
      await rows.retire(job.agentId, { kind: "overloadOff" }, canceled("overload_off", "overload retry turned off"));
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
      await rows.retire(job.agentId, { kind: "interrupted" }, { outcome: "interrupted" });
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
    setEnabled: rows.setEnabled,
    setAllEnabled: rows.setAllEnabled,
    reschedule: rows.reschedule,
    setNote: rows.setNote,
    resumeNow,
    reconcileProviders,
    reconcileOverload,
  };
}
