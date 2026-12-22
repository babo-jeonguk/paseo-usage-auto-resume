import type { PluginHookEvents } from "@getpaseo/plugin/server";
import type { UsageSource } from "../shared/settings";
import { isConnectionClosed, throwIfConnectionClosed } from "./connection";
import {
  isLater, NEW_MESSAGE, resolveLiveSettlement, turnAction, turnEventOf,
  type LiveSettlementDecision, type TurnAction, type TurnEvent,
} from "./decisions";
import { detectLimitStop, type LimitStop } from "./limit";
import { detectOverloadStop } from "./overload";
import type { AgentTimelineItem, PaseoAgent, ResumerApi } from "./paseo-types";
import { cliFor } from "./providers";
import type { TurnSeen } from "./reservation";
import { agentOrNull, paseoResumeReads, type AgentRead } from "./resume-reads";
import { eligibleFor, type AtWrite, type Observation, type SessionFreshness } from "./session-freshness";
import type { StoredReservations } from "./stored-reservations";
import type { ResumeJob } from "./store";
import { isSubagent } from "./subagent";
import { isNotificationOnlyTurn, liveTurnView, type LiveTurnView } from "./timeline";

type TurnEnded = PluginHookEvents["agent.turn.after"];

/** A stop at a limit or an overload as the turn saw it: on which provider, its stated reset, and when. */
type StopSeen = Readonly<{
  provider: string;
  resetAt: Date | null;
  at: Date;
  overload: boolean;
}>;

/** What the final read permits: the row ownership, planning baseline, and session guard to write through. */
export interface LivePermit {
  readonly guard: AtWrite;
  readonly seen: TurnSeen;
  readonly baseline: string | null;
  /** A limit reset confirmed by late turn IDs; `{ resetAt: null }` removes a previously stated reset. */
  readonly confirmed?: LimitStop;
}

/** A potentially plannable stop offered to the scheduler, with the read that may authorize it. */
export interface LiveStopOpportunity {
  readonly agent: PaseoAgent;
  readonly stop: StopSeen;
  readonly session: Observation;
  /**
   * Runs the final evidence read once, immediately before the proposed plan or API cleanup, and
   * returns the permit to write through or null when no mutation is authorized. It settles an
   * independently proven ordinary finish itself; a caller must not call it speculatively.
   */
  admit(source: UsageSource): Promise<LivePermit | null>;
}

/** One ended turn from hook to settlement. */
export interface LiveTurns {
  /**
   * Pins the session and reservation before any read, observes the turn's own evidence, settles
   * what it proves, and offers at most one potentially plannable stop to `consider`, awaiting it.
   * If `consider` returns without calling `admit`, an eligible attribution-only ordinary finish
   * is settled here. A closed daemon connection ends the turn end quietly; other errors propagate.
   */
  ended(event: TurnEnded, api: ResumerApi): Promise<void>;
}

type ProvisionalStop =
  | { kind: "limit" }
  | { kind: "overload"; source: UsageSource | null };

interface FinalEvidence {
  read: AgentRead;
  stale: boolean;
  decision: LiveSettlementDecision | null;
}

interface Markers {
  observe(marker: string | null): void;
  repairInitial(marker: string | null): void;
  initial(): string | null | undefined;
  baseline(): string | null;
  advanced(): boolean;
  newer(): boolean;
  retireNewer(): Promise<void>;
}

interface TurnContext {
  readonly api: ResumerApi;
  readonly agentId: string;
  readonly provider: string;
  readonly turnId: string | null;
  readonly outcome: TurnEnded["outcome"];
  readonly observedAt: Date;
  readonly seenRow: ResumeJob | null;
  readonly identified: boolean;
  readonly provisional: ProvisionalStop | null;
  readonly markers: Markers;
  readonly overloadRetry: () => Promise<boolean | null>;
  readonly observation: Observation;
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

function log(message: string): void {
  console.log(`[usage-auto-resume] ${message}`);
}

/**
 * The user-message times one ended turn observes across its reads, and the one retirement they can justify.
 */
function createMarkers(
  start: { seenRow: ResumeJob | null; initialMarker: string | null | undefined; latestMarker: string | null | undefined },
  retire: (row: ResumeJob, marker: string) => Promise<boolean>,
): Markers {
  const { seenRow } = start;
  let initialMarker = start.initialMarker;
  /** The latest verified marker by timestamp across all observations; undefined when none was observed. */
  let latestMarker = start.latestMarker;
  /** Undefined before an attempt, the last attempted marker, or null once the pending row was retired. */
  let retiredMarker: string | null | undefined = undefined;

  /** Keeps the latest verified marker by timestamp; an observed null stays distinct from unobserved. */
  const observe = (marker: string | null): void => {
    if (marker === null) {
      if (latestMarker === undefined) latestMarker = null;
      return;
    }
    if (latestMarker === undefined || latestMarker === null || isLater(marker, latestMarker)) {
      latestMarker = marker;
    }
  };

  return {
    observe,
    repairInitial(marker: string | null): void {
      if (initialMarker === undefined) initialMarker = marker;
    },
    initial(): string | null | undefined {
      return initialMarker;
    },
    baseline(): string | null {
      return initialMarker ?? null;
    },
    advanced(): boolean {
      return initialMarker !== undefined && isLater(latestMarker, initialMarker);
    },
    /** Whether a verified marker is newer than the seen pending reservation's baseline. */
    newer(): boolean {
      return !!seenRow && seenRow.state === "pending" && typeof latestMarker === "string" &&
        isLater(latestMarker, seenRow.baseline);
    },
    /** Independently retires the pending row seen for the latest verified newer marker, without rechecking unchanged markers. */
    async retireNewer(): Promise<void> {
      if (retiredMarker === null) return;
      const marker = latestMarker;
      if (!seenRow || seenRow.state !== "pending" || typeof marker !== "string") return;
      if (!isLater(marker, seenRow.baseline) || retiredMarker === marker) return;
      retiredMarker = marker;
      if (await retire(seenRow, marker)) retiredMarker = null;
    },
  };
}

/**
 * Overload is read on top of the turn event Labs off would see, so anything it cannot read
 * leaves that event: a finished turn still cancels and clears as without Labs.
 */
async function overloadCheck(
  api: ResumerApi,
  event: TurnEnded,
  timeline: readonly AgentTimelineItem[],
  view: LiveTurnView | null,
  overloadRetry: () => Promise<boolean | null>,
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

/** Existing CLI/Labs facts for evaluating overload evidence without account or usage reads. */
async function settlementOverloadSource(
  api: ResumerApi,
  provider: string,
  provisional: ProvisionalStop,
  baseSource: UsageSource | null,
  overloadRetry: () => Promise<boolean | null>,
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
async function finalEvidence(context: TurnContext, baseSource: UsageSource | null): Promise<FinalEvidence> {
  const entries = await paseoResumeReads(context.api).tail(context.agentId);
  const view = liveTurnView(entries, context.turnId);
  const lostIds = context.identified && !view.identified;
  const tailStale = view.stale || lostIds;
  const transition = !context.identified && view.identified && !!context.provisional;
  const overloadSource = transition && !tailStale && context.provisional
    ? await settlementOverloadSource(context.api, context.provider, context.provisional, baseSource, context.overloadRetry)
    : null;
  const read = await paseoResumeReads(context.api).agent(context.agentId);
  const latest = agentOrNull(read);
  if (read.kind !== "unreadable") context.markers.observe(latest ? latest.lastUserMessageAt ?? null : null);
  await context.markers.retireNewer();
  const stale = tailStale || activeTurnConflicts(latest, context.turnId) || context.markers.advanced();
  const decision = transition && !stale && context.provisional
    ? resolveLiveSettlement({
        outcome: context.outcome, observedAt: context.observedAt, entries, view,
        turnId: context.turnId, provisional: context.provisional.kind, overloadSource,
      })
    : null;
  return { read, stale, decision };
}

export function createLiveTurns(deps: {
  rows: StoredReservations;
  sessions: SessionFreshness;
  now: () => Date;
  overloadRetry: () => Promise<boolean | null>;
  consider: (api: ResumerApi, stop: LiveStopOpportunity) => Promise<void>;
}): LiveTurns {
  const { rows, sessions, now, overloadRetry, consider } = deps;

  /** Shared settlement of a turn event's cancel or quiet sent clear against its pinned row. */
  const applyOrdinaryAction = async (
    agentId: string,
    row: ResumeJob | null,
    agent: PaseoAgent | null,
    event: TurnEvent,
    provider: string,
  ): Promise<TurnAction> => {
    const action = turnAction(row, agent, event, provider);
    if (action.cancel && action.cancel.reason !== "new_message") {
      await rows.retire(agentId, { kind: "turnPending", seen: row }, action.cancel);
    }
    if (action.clearSent) await rows.clearFinished(agentId, row);
    return action;
  };

  /** Applies a resolved ordinary finish to the pinned row, once the current agent is readable and eligible. */
  const settleFinalFinished = async (context: TurnContext, final: FinalEvidence): Promise<void> => {
    if (final.decision?.kind !== "ordinary" || final.decision.outcome !== "finished") return;
    const latest = agentOrNull(final.read);
    if (final.read.kind === "unreadable" || !eligibleFor(latest, context.provider)) return;
    await applyOrdinaryAction(context.agentId, context.markers.newer() ? null : context.seenRow, latest, "finished", context.provider);
  };

  /**
   * Narrow attribution-only read for an initially untagged completed stop that could settle a
   * pinned pending or sent row, when the path never reached the scheduled admission gate.
   */
  const settleAttributionOnly = async (context: TurnContext): Promise<void> => {
    if (!context.provisional || context.outcome.kind !== "completed" || context.identified) return;
    const row = context.seenRow;
    if (!row || (row.state !== "pending" && row.state !== "sent")) return;
    const final = await finalEvidence(context, null);
    if (!final.stale) await settleFinalFinished(context, final);
  };

  const admitLive = async (context: TurnContext, stop: StopSeen, source: UsageSource): Promise<LivePermit | null> => {
    const final = await finalEvidence(context, source);
    if (final.stale) return null;
    if (final.decision) {
      if (final.decision.kind === "ignore") return null;
      if (final.decision.kind === "ordinary") {
        // An independently proven ordinary finish settles even when the session changed; stale
        // evidence can still never authorize a plan or API cleanup.
        await settleFinalFinished(context, final);
        return null;
      }
    }
    const guard = context.observation.admit(stop.provider, final.read, context.identified ? "deny" : "allow");
    if (!guard) return null;
    const permit: LivePermit = {
      guard,
      seen: { row: context.seenRow, initialMarker: context.markers.initial() },
      baseline: context.markers.baseline(),
    };
    return final.decision?.kind === "confirmedLimit"
      ? { ...permit, confirmed: { resetAt: final.decision.resetAt } }
      : permit;
  };

  async function firstPass(event: TurnEnded, api: ResumerApi): Promise<void> {
    const agentId = event.agent.id;
    const observation = sessions.begin(agentId);
    // A subagent is the parent's to resume, so its turn end is not inspected: with no row, or a
    // claim left sending, nothing is read or planned. A legacy row is still settled below.
    const subagentHook = isSubagent(event.agent);
    // Capture the reservation and agent marker before any async timeline read, so a later
    // prompt cannot become this stop's baseline or replace the reservation read here.
    const seenRow = (await rows.list()).find((job) => job.agentId === agentId) ?? null;
    if (subagentHook && (!seenRow || seenRow.state === "sending")) return;
    const observedAt = now();
    const { outcome } = event;
    const turnId = event.turnId ?? null;
    const needsInitialAgent = outcome.kind !== "canceled" || seenRow?.state === "pending";
    let initialAgent: PaseoAgent | null = null;
    let initialMarker: string | null | undefined = null;
    let latestMarker: string | null | undefined = undefined;
    if (needsInitialAgent) {
      // An ordinary failed read is retried once; an absent agent, a null marker or a closed
      // connection is already an observation and is not retried.
      let observed = await paseoResumeReads(api).agent(agentId);
      if (observed.kind === "unreadable") observed = await paseoResumeReads(api).agent(agentId);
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
    let stop: LimitStop | null = null;
    let overloaded = false;
    let overloadSource: UsageSource | null = null;
    let notificationOnly = false;
    let view: LiveTurnView | null = null;
    if (outcome.kind !== "canceled") {
      // The event carries an empty timeline, so the agent's own tail is read instead.
      const entries = await paseoResumeReads(api).tail(agentId);
      notificationOnly = outcome.kind === "completed" && isNotificationOnlyTurn(entries, event.turnId);
      view = liveTurnView(entries, event.turnId);
      if (!notificationOnly) {
        const timeline = entries.map(({ item }) => item);
        stop = detectLimitStop(outcome, timeline, observedAt, view ?? undefined);
        if (!stop) {
          const overload = await overloadCheck(api, event, timeline, view, overloadRetry);
          overloaded = overload.overloaded;
          overloadSource = overload.source;
        }
      }
    }
    const kind: TurnEvent = notificationOnly ? "notification-only" : turnEventOf(outcome.kind, !!stop, overloaded);
    const { provider } = event.agent;
    const stopSeen: StopSeen | undefined = stop || overloaded
      ? { provider, resetAt: stop?.resetAt ?? null, at: observedAt, overload: overloaded }
      : undefined;
    const provisional: ProvisionalStop | null = stop
      ? { kind: "limit" }
      : overloaded ? { kind: "overload", source: overloadSource } : null;
    const markers = createMarkers({ seenRow, initialMarker, latestMarker }, (row, marker) =>
      rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE));
    const context: TurnContext = {
      api, agentId, provider, turnId, outcome, observedAt, seenRow,
      identified: view?.identified ?? false, provisional, markers, overloadRetry, observation,
    };
    // The timeline read is async; a canceled turn has no tail to read. Read the agent again after
    // a tail read to see a marker or active turn that changed meanwhile.
    let agent = initialAgent;
    if (view) {
      const refreshed = await paseoResumeReads(api).agent(agentId);
      agent = agentOrNull(refreshed);
      if (refreshed.kind !== "unreadable") {
        markers.observe(agent ? agent.lastUserMessageAt ?? null : null);
        observation.bindFirst(agent);
      }
    }
    if (view && agent) markers.repairInitial(agent.lastUserMessageAt ?? null);
    await markers.retireNewer();
    const newer = markers.newer();
    const activeConflict = activeTurnConflicts(initialAgent, turnId) || activeTurnConflicts(agent, turnId);
    const markerAdvanced = markers.advanced();
    const stale = !!view?.stale || activeConflict || markerAdvanced;
    if (stale) return;
    const action = await applyOrdinaryAction(agentId, newer ? null : seenRow, agent, kind, provider);
    const settleFallback = async () => {
      if (newer) return;
      await settleAttributionOnly(context);
    };
    // A subagent is planned by its parent: a legacy row above is settled, but nothing new is made.
    // The hook knows this even when the refreshed snapshot omits the labels.
    if (subagentHook || (agent && isSubagent(agent))) {
      await settleFallback();
      return;
    }
    if (!action.schedules || !agent || !stopSeen) {
      await settleFallback();
      return;
    }
    let admitted = false;
    const offer: LiveStopOpportunity = {
      agent,
      stop: stopSeen,
      session: observation,
      admit: async (source) => {
        admitted = true;
        return admitLive(context, stopSeen, source);
      },
    };
    await consider(api, offer);
    if (!admitted) await settleFallback();
  }

  async function ended(event: TurnEnded, api: ResumerApi): Promise<void> {
    try {
      await firstPass(event, api);
    } catch (error) {
      // A daemon stopping mid-turn decides nothing here; the same turn may be seen after a restart.
      if (isConnectionClosed(error)) return log("turn end stopped: the daemon connection closed");
      throw error;
    }
  }

  return { ended };
}
