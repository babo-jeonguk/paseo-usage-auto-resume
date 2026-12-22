import type { HistoryEntry, HistoryOutcome, HistoryReason } from "../shared/rpc";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { subscriptionModel, type AgentTimelineEntry, type PaseoAgent } from "./paseo-types";
import type { ResumeJob } from "./store";
import type { UsageSource } from "../shared/settings";
import { detectLimitStop } from "./limit";
import { detectOverloadStop } from "./overload";
import { isNotificationOnlyTurn, type LiveTurnView } from "./timeline";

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

/** Automatic resume is turned off for this provider. */
export const providerOff = (provider: string) => canceled("provider_off", `automatic resume is turned off for ${provider}`);
/** Automatic resume is turned off for background agents. */
export const backgroundOff = () => canceled("background_off", "automatic resume is turned off for background agents");
/** A subagent is the parent agent's to resume. */
export const subagentCanceled = () => canceled("subagent", "subagents are managed by their parent agent");

/** Statuses a continue can be sent in when no turn is running. */
const RESUMABLE = new Set<PaseoAgent["status"]>(["idle", "error", "closed"]);

/** A turn is in progress. */
export const inTurn = (agent: PaseoAgent) => !!agent.activeTurn || agent.status === "running";

/**
 * A message the user sent after the reservation was made. Only a later message counts: a snapshot
 * read before a message was recorded must not cancel the reservation that message's stop made.
 */
export const hasNewMessage = (agent: PaseoAgent, job: ResumeJob) => isLater(agent.lastUserMessageAt, job.baseline);

export const isLater = (message: string | null | undefined, baseline: string | null) =>
  message != null && (baseline === null || Date.parse(message) > Date.parse(baseline));

export type ProvisionalStopKind = "limit" | "overload";

export interface LiveSettlementInput {
  outcome: PluginTurnOutcome;
  observedAt: Date;
  entries: readonly AgentTimelineEntry[];
  view: LiveTurnView;
  turnId: string | null;
  provisional: ProvisionalStopKind;
  /** The CLI to evaluate overload evidence with, or null when Labs or the CLI does not allow it. */
  overloadSource: UsageSource | null;
}

export type LiveSettlementDecision =
  | { kind: "ignore"; reason: "stale" | "unattributed" | "conflicting" | "insufficient" }
  | { kind: "ordinary"; outcome: "finished" | "failed" | "notification-only" }
  | { kind: "confirmedLimit"; resetAt: Date | null }
  | { kind: "confirmedOverload" };

/**
 * Resolves final live evidence for a provisional stop that was initially untagged and gained turn
 * IDs. Pure: the caller supplies the final tail, applicable CLI/Labs facts and observation time.
 */
export function resolveLiveSettlement(input: LiveSettlementInput): LiveSettlementDecision {
  const { view, outcome } = input;
  if (view.stale) return { kind: "ignore", reason: "stale" };
  if (!view.identified || !view.present) return { kind: "ignore", reason: "unattributed" };
  if (outcome.kind === "completed" && isNotificationOnlyTurn(input.entries, input.turnId)) {
    return { kind: "ordinary", outcome: "notification-only" };
  }
  const items = input.entries.map(({ item }) => item);
  const limit = detectLimitStop(outcome, items, input.observedAt, view);
  if (limit) {
    return input.provisional === "limit"
      ? { kind: "confirmedLimit", resetAt: limit.resetAt }
      : { kind: "ignore", reason: "conflicting" };
  }
  const overload = input.overloadSource
    ? detectOverloadStop(outcome, items, input.overloadSource, view.closing)
    : false;
  if (overload) {
    return input.provisional === "overload"
      ? { kind: "confirmedOverload" }
      : { kind: "ignore", reason: "conflicting" };
  }
  if (outcome.kind === "completed") {
    if (view.preceded && view.closing.trim()) return { kind: "ordinary", outcome: "finished" };
    return { kind: "ignore", reason: "insufficient" };
  }
  if (outcome.kind === "failed") return { kind: "ordinary", outcome: "failed" };
  return { kind: "ignore", reason: "insufficient" };
}

/** How a turn event reads in the table: a stop is `limit` only when a limit notice ended it. */
export type TurnEvent = "started" | "finished" | "failed" | "stopped" | "limit" | "overload" | "notification-only";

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

/**
 * The table's turn events, for a turn of `provider`. Only a new message or a finished turn ends a
 * pending reservation; a turn start, failure, interruption or notification-only end leaves it to
 * the due time. Both concern the conversation, whichever provider runs it: Paseo 0.19 switches a
 * conversation's provider under the same agent, and a turn finished on either provider ends the
 * chain of continues. Only a stop is per provider: a pending reservation outranks an overload of
 * its own provider, while a stop on another replaces the row the agent left (`replan`).
 */
export function turnAction(row: ResumeJob | null, agent: PaseoAgent | null, event: TurnEvent, provider: string): TurnAction {
  const schedules = event === "limit" || event === "overload";
  if (row?.state === "pending") {
    if (agent && hasNewMessage(agent, row)) return { cancel: NEW_MESSAGE, schedules };
    if (event === "finished") return { cancel: TURN_FINISHED };
    return { schedules: event === "overload" && row.provider === provider ? false : schedules };
  }
  // A continue still being sent keeps its claim, which guards against sending it twice.
  if (row?.state === "sent" && event === "finished") return { clearSent: true };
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
export function agentGate(job: ResumeJob, agent: PaseoAgent | null, mode: "auto" | "manual", source: UsageSource): Gate {
  if (!agent) return canceled("agent_missing", "agent no longer exists");
  if (agent.archivedAt) return canceled("archived", "agent is archived");
  if (agent.provider !== job.provider) return canceled("provider_changed", `provider changed to ${agent.provider}`);
  if (job.model !== undefined && !runsModel(agent, job.model, source)) return canceled("model_changed", "model changed");
  if (hasNewMessage(agent, job)) return NEW_MESSAGE;
  // Closed only means the runtime was released, after an idle hour or a daemon shutdown: the
  // send reopens the saved session. Archiving, checked above, is how the user ends an agent.
  if (!inTurn(agent) && !RESUMABLE.has(agent.status)) {
    return canceled("agent_busy", `agent is ${agent.status}`);
  }
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return canceled("permission", "agent is waiting for permission or input");
  }
  if (inTurn(agent)) return "wait";
  if (!job.enabled && mode === "auto") return "skip";
  return null;
}
