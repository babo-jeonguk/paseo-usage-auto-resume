import type { HistoryEntry, HistoryOutcome, HistoryReason } from "../shared/rpc";
import type { PaseoAgent } from "./paseo-types";
import type { AgentObservation } from "./observation";
import type { ResumeJob } from "./store";
import type { UsageSource } from "../shared/settings";
import { subscriptionModel } from "./subscription";

// What happens to a reservation, as the table in docs/behavior.md states it. These functions only
// decide; the resumer reads the agent and the store, and writes what they return.

/** Why a reservation ended. The history keeps the codes; `detail` is only the log's wording. */
export interface Outcome {
  outcome: HistoryOutcome;
  reason?: HistoryReason;
  detail?: string;
  /** The conversation title when it is at hand, kept so a deleted agent still has a name. */
  title?: string | null;
  /** Set when Resume now started the attempt. */
  trigger?: HistoryEntry["trigger"];
}

export type Cancellation = Outcome & { outcome: "canceled"; reason: HistoryReason };

export const canceled = (reason: HistoryReason, detail: string): Cancellation => ({ outcome: "canceled", reason, detail });
export const NEW_MESSAGE = canceled("new_message", "a newer message reached the agent");
export const ACCOUNT_CHANGED = canceled("account_changed", "account or model changed");
export const API_ROUTE = canceled("api_route", "authentication uses API billing");
const TURN_FINISHED = canceled("turn_finished", "a turn finished before the scheduled continue");

/** Statuses a continue can be sent in when no turn is running. */
const RESUMABLE = new Set<PaseoAgent["status"]>(["idle", "error", "closed"]);

/** A turn is in progress. */
export const inTurn = (agent: PaseoAgent) => !!agent.activeTurn || agent.status === "running";

/** Only a later message counts: an older snapshot must not cancel the reservation a message's stop made. */
export const isLater = (message: string | null | undefined, baseline: string | null) =>
  message != null && (baseline === null || Date.parse(message) > Date.parse(baseline));

/** How a turn event reads in the table: a stop is `limit` only when a limit notice ended it. */
export type TurnEvent = "started" | "finished" | "failed" | "stopped" | "limit" | "overload";

/** A turn's end, as the table reads it. */
export const turnEventOf = (outcome: "completed" | "failed" | "canceled", limited: boolean, overloaded = false): TurnEvent =>
  outcome === "canceled" ? "stopped" : limited ? "limit" : overloaded ? "overload" : outcome === "completed" ? "finished" : "failed";

export interface TurnAction {
  /** Cancels the pending reservation with this reason. */
  cancel?: Cancellation;
  /** Removes a sent record without a report. */
  clearSent?: boolean;
  /** Plans a reservation for the stop just seen. */
  schedules?: boolean;
}

/** What a turn event saw: the agent, the user message the timeline confirms, and its provider. */
export interface TurnObservation {
  agent: PaseoAgent | null;
  lastUserMessageAt?: string | null;
  eventProvider?: string;
}

/**
 * The table's turn events. Only a new message or a finished turn ends a pending reservation;
 * a turn the agent started on its own, failed or was stopped leaves it to the due time. A late
 * event from a provider the agent has since left never plans on or touches the new provider.
 */
export function turnAction(row: ResumeJob | null, observed: TurnObservation, event: TurnEvent): TurnAction {
  const agent = observed.agent;
  const effectiveUserMessageAt = observed.lastUserMessageAt !== undefined
    ? observed.lastUserMessageAt
    : (agent?.lastUserMessageAt ?? null);
  const eventProvider = observed.eventProvider;
  const staleEvent = Boolean(eventProvider && agent && agent.provider !== eventProvider);
  const schedules = !staleEvent && (event === "limit" || event === "overload");
  // A row for a provider the agent has left is retired, and a late event from the provider it
  // left never plans on or touches the new one. Both pending and sent rows share these two checks.
  const pending = row?.state === "pending";
  const sent = row?.state === "sent";
  if (row && (pending || sent)) {
    if (agent && agent.provider !== row.provider) {
      return pending ? { cancel: canceled("provider_changed", `provider changed to ${agent.provider}`), schedules } : { clearSent: true, schedules };
    }
    if (eventProvider && row.provider !== eventProvider) return { schedules: false };
  }
  if (pending) {
    if (isLater(effectiveUserMessageAt, row.baseline)) return { cancel: NEW_MESSAGE, schedules };
    if (event === "finished") return { cancel: TURN_FINISHED };
    return { schedules: event === "overload" ? false : schedules };
  }
  if (sent) {
    if (event === "finished") return { clearSent: true };
  }
  // A continue still being sent keeps its claim, which guards against sending it twice.
  return { schedules };
}

/** Thinking levels Paseo 0.17's Antigravity provider moves out of a 0.16 model ID's suffix. */
const ANTIGRAVITY_THINKING_SUFFIXES = new Set(["xhigh", "high", "medium", "low", "minimal"]);

/**
 * Whether the agent still runs the model a reservation was made for. Paseo 0.16 saved an
 * Antigravity thinking level in the model ID (`gemini-4-carbon-high`); 0.17 reopens the same
 * conversation as that model plus the thinking option, which is the same model.
 */
function runsModel(agent: PaseoAgent, model: string, source: UsageSource): boolean {
  if (subscriptionModel(agent) === model) return true;
  if (source !== "antigravity") return false;
  // Both parts must come from the runtime, not a configured model paired with a runtime thinking level.
  const { model: running, thinkingOptionId: thinking } = agent.runtimeInfo ?? {};
  return !!running && !!thinking && ANTIGRAVITY_THINKING_SUFFIXES.has(thinking) && `${running}-${thinking}` === model;
}

/** What the agent checks at the due time decide: cancel, wait for its turn, skip, or go on. */
export type Gate = Cancellation | "wait" | "skip" | null;

/**
 * Due-time checks 3 to 8, in the table's order. Resume now sends a reservation that is turned
 * off, so it never skips. A reservation turned off still waits for a turn, whose end decides it.
 */
export function agentGate(job: ResumeJob, observed: AgentObservation | null, mode: "auto" | "manual", source: UsageSource): Gate {
  if (!observed) return canceled("agent_missing", "agent no longer exists");
  const { agent } = observed;
  if (agent.archivedAt) return canceled("archived", "agent is archived");
  if (agent.provider !== job.provider) return canceled("provider_changed", `provider changed to ${agent.provider}`);
  if (observed.queue === "provider_switch") return canceled("provider_changed", "a provider switch is queued");
  if (job.model !== undefined && !runsModel(agent, job.model, source)) return canceled("model_changed", "model changed");
  if (isLater(observed.lastUserMessageAt, job.baseline) || observed.queue === "user_message") return NEW_MESSAGE;
  // Closed only means the runtime was released, after an idle hour or a daemon shutdown: the
  // send reopens the saved session. Archiving, checked above, is how the user ends an agent.
  if (!inTurn(agent) && !RESUMABLE.has(agent.status)) {
    return canceled("agent_busy", `agent is ${agent.status}`);
  }
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return canceled("permission", "agent is waiting for permission or input");
  }
  if (inTurn(agent) || observed.turnActive || observed.recovering || observed.queue === "pending" || observed.timelineUnavailable) return "wait";
  if (!job.enabled && mode === "auto") return "skip";
  return null;
}
