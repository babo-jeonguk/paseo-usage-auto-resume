import type { PluginHookEvents, PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { UsageSource } from "../../shared/settings";
import { isConnectionClosed, throwIfConnectionClosed } from "../paseo/connection";
import {
  isLater,
  NEW_MESSAGE,
  turnAction,
  type TurnAction,
  type TurnEvent,
} from "../reservations/decisions";
import { detectLimitStop } from "./limit";
import { detectOverloadStop } from "./overload";
import type { AgentRead, Paseo } from "../paseo/paseo";
import type { AgentTimelineEntry, PaseoAgent } from "../paseo/paseo-types";
import { cliFor } from "../accounts/provider-config";
import type { TurnSeen } from "../reservations/reservation";
import type { AtWrite, Observation, SessionFreshness } from "../session/session-freshness";
import type { StoredReservations } from "../reservations/stored-reservations";
import type { ResumeJob } from "../reservations/reservation-row";
import { isSubagent } from "../paseo/subagent";
import { liveTurnView, type LiveTurnView } from "./timeline";

type TurnEnded = PluginHookEvents["agent.turn.after"];

type StopSeen = Readonly<{
  provider: string;
  resetAt: Date | null;
  at: Date;
  overload: boolean;
}>;

export interface LivePermit {
  readonly guard: AtWrite;
  readonly seen: TurnSeen;
  readonly baseline: string | null;
}

export interface LiveStopOpportunity {
  readonly agent: PaseoAgent;
  readonly stop: StopSeen;
  readonly session: Observation;
  /**
   * `admit` may be called once at most, right before the reservation is written or removed: it reads the timeline and
   * the agent again and can itself cancel a pending reservation for a newer message.
   */
  admit(): Promise<LivePermit | null>;
}

export interface LiveTurns {
  ended(event: TurnEnded, paseo: Paseo): Promise<void>;
}

type StopVerdict =
  { kind: "limit"; resetAt: Date | null } | { kind: "overload"; source: UsageSource };

type EndVerdict = { kind: LiveTurnView["ordinaryEnd"] } | StopVerdict;

interface TailEvidence {
  identified: boolean;
  stale: boolean;
  judge(): EndVerdict | ((source: UsageSource | null) => EndVerdict);
}

interface FinalEvidence {
  read: AgentRead;
  stale: boolean;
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
  readonly paseo: Paseo;
  readonly agentId: string;
  readonly turnId: string | null;
  readonly outcome: TurnEnded["outcome"];
  readonly seenRow: ResumeJob | null;
  readonly identified: boolean;
  readonly markers: Markers;
  readonly observation: Observation;
}

/**
 * Must be called before anything more is awaited: a continue being sent at this moment must see a stop that contradicts
 * its route, even when the stop itself gets no reservation.
 */
type NoteStop = (source: UsageSource | null) => void;

const activeTurnId = (agent: PaseoAgent | null): string | null => {
  const turnId = agent?.activeTurn?.turnId;
  return turnId?.trim() ? turnId : null;
};

const activeTurnConflicts = (agent: PaseoAgent | null, turnId: string | null): boolean => {
  const active = activeTurnId(agent);
  if (!active) return false;
  return !turnId?.trim() || active !== turnId;
};

function log(message: string): void {
  console.log(`[usage-auto-resume] ${message}`);
}

function createMarkers(
  start: {
    seenRow: ResumeJob | null;
    initialMarker: string | null | undefined;
    latestMarker: string | null | undefined;
  },
  retire: (row: ResumeJob, marker: string) => Promise<boolean>,
): Markers {
  const { seenRow } = start;
  let initialMarker = start.initialMarker;
  let latestMarker = start.latestMarker;
  let retiredMarker: string | null | undefined = undefined;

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
    newer(): boolean {
      return (
        !!seenRow &&
        seenRow.state === "pending" &&
        typeof latestMarker === "string" &&
        isLater(latestMarker, seenRow.baseline)
      );
    },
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

function tailEvidence(
  outcome: PluginTurnOutcome,
  entries: readonly AgentTimelineEntry[],
  turnId: string | null,
  observedAt: Date,
): TailEvidence {
  const view = liveTurnView(entries, turnId, outcome);
  return {
    identified: view.identified,
    stale: view.stale,
    judge() {
      if (view.ordinaryEnd === "unconfirmed-completion") return { kind: view.ordinaryEnd };
      const limit = detectLimitStop(view, observedAt);
      if (limit) return { kind: "limit", resetAt: limit.resetAt };
      // The overload verdict must stay a function of the CLI, which is read only when the overload check runs.
      return (source: UsageSource | null): EndVerdict => {
        if (source && detectOverloadStop(view, source)) return { kind: "overload", source };
        return { kind: view.ordinaryEnd };
      };
    },
  };
}

async function overloadCheck(
  paseo: Paseo,
  event: TurnEnded,
  judge: (source: UsageSource | null) => EndVerdict,
  overloadRetry: () => Promise<boolean | null>,
  noteStop: NoteStop,
): Promise<EndVerdict> {
  try {
    if (!(await overloadRetry())) return judge(null);
    const source = cliFor((await paseo.configuration()).config, event.agent.provider) ?? null;
    const verdict = judge(source);
    if (verdict.kind === "overload") noteStop(verdict.source);
    return verdict;
  } catch (error) {
    // When the Labs switch or the CLI cannot be read, the turn must be judged as with Labs off, so that a finished turn
    // still cancels its reservation. A closed connection must be rethrown instead, because nothing about the turn is
    // known.
    throwIfConnectionClosed(error);
    console.error(
      `[usage-auto-resume] could not check ${event.agent.id} for an overload`,
      String(error),
    );
    return judge(null);
  }
}

async function finalEvidence(context: TurnContext): Promise<FinalEvidence> {
  const entries = await context.paseo.tail(context.agentId);
  const view = liveTurnView(entries, context.turnId, context.outcome);
  const lostIds = context.identified && !view.identified;
  const read = await context.paseo.agent(context.agentId);
  const latest = read.agent;
  if (read.kind !== "unreadable")
    context.markers.observe(latest ? (latest.lastUserMessageAt ?? null) : null);
  await context.markers.retireNewer();
  const stale =
    view.stale ||
    lostIds ||
    activeTurnConflicts(latest, context.turnId) ||
    context.markers.advanced();
  return { read, stale };
}

export function createLiveTurns(deps: {
  rows: StoredReservations;
  sessions: SessionFreshness;
  now: () => Date;
  overloadRetry: () => Promise<boolean | null>;
  consider: (paseo: Paseo, stop: LiveStopOpportunity) => Promise<void>;
}): LiveTurns {
  const { rows, sessions, now, overloadRetry, consider } = deps;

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

  const admitLive = async (context: TurnContext, stop: StopSeen): Promise<LivePermit | null> => {
    const final = await finalEvidence(context);
    if (final.stale) return null;
    const guard = context.observation.admit(
      stop.provider,
      final.read,
      context.identified ? "deny" : "allow",
    );
    if (!guard) return null;
    return {
      guard,
      seen: { row: context.seenRow, initialMarker: context.markers.initial() },
      baseline: context.markers.baseline(),
    };
  };

  async function firstPass(
    event: TurnEnded,
    paseo: Paseo,
    observation: Observation,
  ): Promise<void> {
    const agentId = event.agent.id;
    const subagentHook = isSubagent(event.agent);
    // The reservation and the agent's message time must be read before the timeline. A prompt sent during the timeline
    // read could otherwise become this stop's baseline and not count as newer than it, and a reservation stored
    // meanwhile would be taken for the one this turn saw and could be changed or removed.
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
      let observed = await paseo.agent(agentId);
      if (observed.kind === "unreadable") observed = await paseo.agent(agentId);
      if (observed.kind === "unreadable") {
        initialMarker = undefined;
        latestMarker = undefined;
      } else {
        initialAgent = observed.agent;
        observation.bindFirst(initialAgent);
        initialMarker = initialAgent?.lastUserMessageAt ?? null;
        latestMarker = initialMarker;
      }
    }
    const { provider } = event.agent;
    let agent = initialAgent;
    // A stop must not be noted for an agent known to be a subagent, to run another provider than the turn ended on or
    // to have another turn running: such a stop says nothing about this session and could put it in conflict.
    const noteStop: NoteStop = (source) => {
      if (subagentHook || activeTurnConflicts(agent, turnId)) return;
      if (agent && (agent.provider !== provider || isSubagent(agent))) return;
      void observation.stopped(provider, source);
    };
    let verdict: EndVerdict;
    let evidence: TailEvidence | null = null;
    if (outcome.kind === "canceled") {
      verdict = { kind: "stopped" };
    } else {
      // Paseo's turn-end event carries an empty timeline, so the rows must be read from the agent.
      const entries = await paseo.tail(agentId);
      evidence = tailEvidence(outcome, entries, turnId, observedAt);
      const judged = evidence.judge();
      verdict =
        typeof judged === "function"
          ? await overloadCheck(
              paseo,
              event,
              judged,
              overloadRetry,
              evidence.stale ? () => {} : noteStop,
            )
          : judged;
    }
    const stopVerdict = verdict.kind === "limit" || verdict.kind === "overload" ? verdict : null;
    const kind: TurnEvent = verdict.kind;
    const stopSeen: StopSeen | undefined = stopVerdict
      ? {
          provider,
          resetAt: stopVerdict.kind === "limit" ? stopVerdict.resetAt : null,
          at: observedAt,
          overload: stopVerdict.kind === "overload",
        }
      : undefined;
    const markers = createMarkers({ seenRow, initialMarker, latestMarker }, (row, marker) =>
      rows.retire(agentId, { kind: "newer", seen: row, marker }, NEW_MESSAGE),
    );
    const context: TurnContext = {
      paseo,
      agentId,
      turnId,
      outcome,
      seenRow,
      identified: evidence?.identified ?? false,
      markers,
      observation,
    };
    // The agent must be read again after the timeline: a new message or another running turn that appeared meanwhile
    // makes this turn end outdated.
    if (evidence) {
      const refreshed = await paseo.agent(agentId);
      agent = refreshed.agent;
      if (refreshed.kind !== "unreadable") {
        markers.observe(agent ? (agent.lastUserMessageAt ?? null) : null);
        observation.bindFirst(agent);
      }
    }
    if (evidence && agent) markers.repairInitial(agent.lastUserMessageAt ?? null);
    await markers.retireNewer();
    const newer = markers.newer();
    const activeConflict =
      activeTurnConflicts(initialAgent, turnId) || activeTurnConflicts(agent, turnId);
    const markerAdvanced = markers.advanced();
    const stale = !!evidence?.stale || activeConflict || markerAdvanced;
    if (stale) return;
    const action = await applyOrdinaryAction(
      agentId,
      newer ? null : seenRow,
      agent,
      kind,
      provider,
    );
    // A subagent must never get a reservation, because its parent agent decides about it. `subagentHook` is needed as
    // well: the agent read again may lack the labels that mark a subagent.
    if (subagentHook || (agent && isSubagent(agent))) return;
    if (!action.schedules || !agent || !stopSeen) return;
    const offer: LiveStopOpportunity = {
      agent,
      stop: stopSeen,
      session: observation,
      admit: () => admitLive(context, stopSeen),
    };
    await consider(paseo, offer);
  }

  async function ended(event: TurnEnded, paseo: Paseo): Promise<void> {
    // `sessions.begin` must run before any read, so that everything read about the stop is tied to the session the stop
    // happened in.
    const observation = sessions.begin(event.agent.id);
    try {
      await firstPass(event, paseo, observation);
    } catch (error) {
      // A closed connection decides nothing about the turn, so its reservation must not be changed here. A scan after
      // the restart can still find a limit stop.
      if (isConnectionClosed(error)) return log("turn end stopped: the daemon connection closed");
      throw error;
    } finally {
      await observation.noted();
    }
  }

  return { ended };
}
