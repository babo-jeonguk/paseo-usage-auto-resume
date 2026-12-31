import type { HistoryEntry, HistoryOutcome, HistoryReason } from "../../shared/rpc";
import { subscriptionModel, type PaseoAgent } from "../paseo/paseo-types";
import type { ResumeJob } from "./reservation-row";
import type { UsageSource } from "../../shared/settings";

type PlainOutcome = Exclude<HistoryOutcome, "canceled" | "gave_up">;
type GiveUpReason = "attempts" | "retries" | "overload_retries";
type CancelReason = Exclude<HistoryReason, GiveUpReason>;
type Status = "settled" | "open";

/**
 * A scan takes a stop without a row for one the plugin missed, so an ending after which the stop must not be reserved
 * again is `settled` and leaves a row; after an `open` one a scan may reserve it.
 */
const ENDING_STATUS = {
  continued: "open",
  send_failed: "open",
  skipped: "settled",
  interrupted: "open",
  canceled: {
    turn_started: "open",
    new_message: "open",
    turn_finished: "open",
    agent_missing: "open",
    archived: "open",
    provider_changed: "open",
    model_changed: "open",
    agent_busy: "open",
    permission: "open",
    account_changed: "open",
    api_route: "open",
    provider_off: "open",
    background_off: "open",
    unsupported_cli: "open",
    overload_off: "open",
    subagent: "open",
  },
  gave_up: {
    attempts: "settled",
    retries: "settled",
    overload_retries: "settled",
  },
} as const satisfies Record<PlainOutcome, Status> & {
  canceled: Record<CancelReason, Status>;
  gave_up: Record<GiveUpReason, Status>;
};

type Endings = typeof ENDING_STATUS;
type ReasonsWith<S extends Status, Statuses> = {
  [R in keyof Statuses]: Statuses[R] extends S ? R : never;
}[keyof Statuses];

interface EndingBase {
  detail?: string;
  title?: string | null;
  trigger?: HistoryEntry["trigger"];
  dismissed?: HistoryEntry["dismissed"];
}

type PlainEnding = {
  [K in PlainOutcome]: EndingBase & { outcome: K; reason?: never } & (Endings[K] extends "settled"
      ? { through: string }
      : { through?: never });
}[PlainOutcome];

type ReasonedEnding<O extends "canceled" | "gave_up"> =
  | (EndingBase & { outcome: O; reason: ReasonsWith<"settled", Endings[O]>; through: string })
  | (EndingBase & { outcome: O; reason: ReasonsWith<"open", Endings[O]>; through?: never });

export type Cancellation = ReasonedEnding<"canceled">;
export type Outcome = PlainEnding | Cancellation | ReasonedEnding<"gave_up">;

export const canceled = (reason: CancelReason, detail: string): Cancellation => ({
  outcome: "canceled",
  reason,
  detail,
});
export const NEW_MESSAGE = canceled("new_message", "a newer message reached the agent");
export const ACCOUNT_CHANGED = canceled("account_changed", "account or model changed");
export const CLI_CHANGED = canceled("provider_changed", "the provider now runs another CLI");
export const API_ROUTE = canceled("api_route", "authentication uses API billing");
export const OVERLOAD_OFF = canceled("overload_off", "overload retry turned off");

export const providerOff = (provider: string) =>
  canceled("provider_off", `automatic resume is turned off for ${provider}`);
export const backgroundOff = () =>
  canceled("background_off", "automatic resume is turned off for background agents");
export const subagentCanceled = () =>
  canceled("subagent", "subagents are managed by their parent agent");

const RESUMABLE = new Set<PaseoAgent["status"]>(["idle", "error", "closed"]);

const inTurn = (agent: PaseoAgent) => !!agent.activeTurn || agent.status === "running";

/**
 * Only a later message may cancel, not any different one: an agent read before a message was recorded still shows the
 * older message time and must not cancel the reservation made when that message's turn stopped.
 */
const hasNewMessage = (agent: PaseoAgent, job: ResumeJob) =>
  isLater(agent.lastUserMessageAt, job.baseline);

export const isLater = (message: string | null | undefined, baseline: string | null) =>
  message != null && (baseline === null || Date.parse(message) > Date.parse(baseline));

export const laterTime = (prompt: string | null | undefined, time: string): string =>
  prompt != null && isLater(prompt, time) ? prompt : time;

export type TurnEvent =
  "started" | "finished" | "failed" | "stopped" | "limit" | "overload" | "unconfirmed-completion";

export interface TurnAction {
  cancel?: "new_message" | "turn_finished";
  clearSent?: boolean;
  schedules?: boolean;
}

/**
 * A new message or a finished turn must count whichever provider ran it: Paseo 0.19 can switch a conversation's
 * provider under the same agent ID, and the reservation is for the conversation, which has moved on.
 */
export function turnAction(
  row: ResumeJob | null,
  agent: PaseoAgent | null,
  event: TurnEvent,
  provider: string,
): TurnAction {
  const schedules = event === "limit" || event === "overload";
  if (row?.state === "pending") {
    if (agent && hasNewMessage(agent, row)) return { cancel: "new_message", schedules };
    if (event === "finished") return { cancel: "turn_finished" };
    return { schedules: event === "overload" && row.provider === provider ? false : schedules };
  }
  // A finished turn must not clear a `sending` row: that row is the claim that keeps a second continue from being sent.
  if (row?.state === "sent" && event === "finished") return { clearSent: true };
  return { schedules };
}

/**
 * COMPAT(antigravityModelSuffix): added in v0.17.0, remove once floor >= v0.17.0 and no reservation saved on 0.16 remains.
 * A reservation saved on Paseo 0.16 holds its Antigravity model as `<model>-<thinking level>` and can still be pending
 * after an upgrade to a supported Paseo, which reports the model and one of these thinking levels apart.
 */
const ANTIGRAVITY_THINKING_SUFFIXES = new Set(["xhigh", "high", "medium", "low", "minimal"]);

function runsModel(agent: PaseoAgent, model: string, source: UsageSource): boolean {
  if (subscriptionModel(agent) === model) return true;
  // COMPAT(antigravityModelSuffix): remove the rest of this function with the suffixes, but keep the comparison above.
  if (source !== "antigravity") return false;
  // Model and thinking level must both come from `runtimeInfo`: a configured model joined with the running thinking
  // level could match the reservation although the agent runs another model.
  const { model: running, thinkingOptionId: thinking } = agent.runtimeInfo ?? {};
  return (
    !!running &&
    !!thinking &&
    ANTIGRAVITY_THINKING_SUFFIXES.has(thinking) &&
    `${running}-${thinking}` === model
  );
}

export type Gate = Cancellation | "wait" | "hold" | "skip" | null;

export function agentGate(
  job: ResumeJob,
  agent: PaseoAgent | null,
  mode: "auto" | "manual",
  source: UsageSource,
): Gate {
  if (!agent) return canceled("agent_missing", "agent no longer exists");
  if (agent.archivedAt) return canceled("archived", "agent is archived");
  if (agent.provider !== job.provider)
    return canceled("provider_changed", `provider changed to ${agent.provider}`);
  if (job.model !== undefined && !runsModel(agent, job.model, source))
    return canceled("model_changed", "model changed");
  if (hasNewMessage(agent, job)) return NEW_MESSAGE;
  // Paseo sets an agent to `closed` when it releases the runtime, for example after an idle hour or at a daemon
  // shutdown, and a send reopens the saved session, so `closed` must not cancel. The user ends an agent by archiving
  // it.
  if (!inTurn(agent) && !RESUMABLE.has(agent.status)) {
    return canceled("agent_busy", `agent is ${agent.status}`);
  }
  if (agent.pendingPermissions.length > 0 || agent.attentionReason === "permission") {
    return canceled("permission", "agent is waiting for permission or input");
  }
  // `wait` must be checked before `skip`: `skip` deletes the reservation, and a reservation that is turned off during a
  // running turn is only decided once that turn ends.
  if (inTurn(agent)) return "wait";
  if (!job.enabled && mode === "auto") return job.waitingForYou ? "hold" : "skip";
  return null;
}
