import type { Waiting } from "../../shared/rpc";
import { GRACE_MS, MAX_ATTEMPTS, MIN_DELAY_MS, RETRY_DELAYS_MS } from "../../shared/schedule";
import { ACCOUNT_CHANGED, canceled, CLI_CHANGED, isLater, NEW_MESSAGE, type Outcome } from "./decisions";
import { usageHold, type SubscriptionCheck } from "../accounts/quota";
import { sameRoute, withRoute, type LaunchContext } from "../session/session-launch";
import type { ResumeJob } from "./reservation-row";
import { isProviderOn, type ProviderSettings } from "../../shared/settings";

// How a reservation's row changes. Each transition states which fields it keeps, sets or drops,
// so no writer builds a row by hand; the resumer decides which one applies and writes it.

/** What a user's change names: the reservation the screen showed, and, for a time-sensitive change, its time. */
export interface Pin {
  id: string;
  dueAt?: string;
}

/**
 * Whether a change pinned to a reservation still applies: it must be the same reservation, at the
 * same time when the pin has one, and not yet being sent.
 */
export function pinned(current: ResumeJob | null, pin: Pin): "pending" | "sending" | "changed" {
  if (!current || current.id !== pin.id || (pin.dueAt !== undefined && current.dueAt !== pin.dueAt)) return "changed";
  return current.state === "sent" ? "changed" : current.state;
}

/**
 * The row a due-time attempt checked, unchanged: a claim or a cancel made after the checks must
 * not act on a reservation moved, planned again or replaced meanwhile. The switch and the note
 * are left out, so turning one or saving the other never fails a claim.
 */
export const isSameJob = (left: ResumeJob | null, right: ResumeJob) =>
  left !== null && left.id === right.id && left.state === right.state && left.dueAt === right.dueAt &&
  left.resetAt === right.resetAt && left.identity === right.identity && left.model === right.model &&
  left.kind === right.kind && left.overloadStep === right.overloadStep && left.retries === right.retries && left.waiting === right.waiting &&
  left.baseline === right.baseline && left.stoppedAt === right.stoppedAt;

const UNKNOWN_RECHECK_MS = 15 * 60_000;

/** When to act on a reset: two minutes after it, never sooner than a minute from now. Without one, check again. */
export function dueFor(resetAt: Date | null, now: Date): string {
  if (!resetAt) return new Date(now.getTime() + UNKNOWN_RECHECK_MS).toISOString();
  return new Date(Math.max(resetAt.getTime() + GRACE_MS, now.getTime() + MIN_DELAY_MS)).toISOString();
}

/**
 * When a stop's continue should go: a known reset, a retry while usage reads ready, or a check
 * when it cannot be verified.
 */
export type Plan =
  | { kind: "reset"; resetAt: Date }
  | { kind: "retry" }
  | { kind: "check"; waiting: Waiting };

/**
 * Without a reset in the notice, the applicable usage windows decide when to continue.
 * Credits and spending notices are limit stops like any other.
 */
export function planFor(check: SubscriptionCheck, at: Date): Plan {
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

/** A limit stop to plan a reservation for, with what was read about the agent and its account. */
export interface Stop {
  /** The id a reservation made for this stop gets; one planned again keeps its own. */
  id: string;
  agentId: string;
  provider: string;
  plan: Plan;
  at: Date;
  baseline: string | null;
  /** When the stop was seen; a reservation planned again keeps the time of the one it keeps. */
  stoppedAt: string;
  /** The CLI it happened on. */
  cli?: ResumeJob["cli"];
  identity?: string;
  /** The identity is a trusted gateway's route rather than an account. */
  gateway?: boolean;
  /** The fingerprint of that gateway's base URL, when it is known. */
  gatewayUrl?: string;
  model?: string;
  launch?: ResumeJob["launch"];
  /** Paseo treats the agent as background; written when the reservation is created. */
  background?: boolean;
}

/**
 * A stop to write. Its plan may be left to the write itself, which asks for it once the row is its
 * own to change, without awaiting anything; null then leaves the row as it is.
 */
export type PlannedStop = Omit<Stop, "plan"> & { plan: Plan | (() => Plan | null) };

/**
 * What a stop does to the stored row: `end` records how the reservation there ended, and `write`
 * is the row to store. With neither, the row is removed; null leaves it as it is.
 */
export type Replan = { write?: ResumeJob; end?: Outcome } | null;

/**
 * The table's "a turn stops at a limit", for the row the stop finds, decided inside the write.
 * - A row of a provider the agent has left is replaced, and none of it is kept or counted; a
 *   pending one ends as `provider_changed` (see `priorOf`). So is one of another CLI.
 * - A message the user sent since a pending reservation was made cancels it, and the stop gets a
 *   reservation of its own. The turn event cancels it first; this covers a pending reservation
 *   another stop wrote after that event read the agent. A stop concerns the agent, so it plans
 *   against whatever row is stored when it writes.
 * - Otherwise a pending reservation is planned again. It keeps its switch, its extra instructions, its
 *   account and model, and a time the user chose that is later than the new plan. A stop under
 *   another account cancels it. Nothing is counted, since no continue was sent: a retry plan stays
 *   on its step of the retry sequence, and any other plan leaves the sequence. One whose own stop
 *   verified no route never takes a gateway's from a later stop.
 * - After a sent continue, or one being sent, the stop counts toward giving up.
 */
export function replan(current: ResumeJob | null, stop: Stop): Replan {
  const { plan, at } = stop;
  const retry = plan.kind === "retry";
  const { kept, previous, end } = priorOf(current, stop);
  let attempts: number, retries: number;
  if (kept) {
    if (kept.identity && stop.identity && kept.identity !== stop.identity) return { end: ACCOUNT_CHANGED };
    attempts = kept.attempts;
    retries = retry ? Math.max(kept.retries, 1) : 0;
  } else {
    attempts = previous ? previous.attempts + 1 : 0;
    if (attempts >= MAX_ATTEMPTS) return { end: { outcome: "gave_up", reason: "attempts", detail: `${attempts} automatic continues stopped again` } };
    const done = retry ? (previous?.retries ?? 0) : 0;
    if (done >= RETRY_DELAYS_MS.length) return { end: { outcome: "gave_up", reason: "retries", detail: `${done} continues stopped again while its usage windows were not used up` } };
    retries = retry ? done + 1 : 0;
  }
  const planned = retry ? new Date(at.getTime() + RETRY_DELAYS_MS[retries - 1]!).toISOString()
    : dueFor(plan.kind === "reset" ? plan.resetAt : null, at);
  const identity = kept ? kept.identity ?? (stop.gateway ? undefined : stop.identity) : stop.identity;
  // It belongs to the identity, so it is taken only with the stop's own.
  const gatewayUrl = kept?.gatewayUrl ?? (identity === stop.identity ? stop.gatewayUrl : undefined);
  const keepTime = !!kept?.userChosenTime && Date.parse(kept.dueAt) > Date.parse(planned);
  const job: ResumeJob = {
    id: kept?.id ?? stop.id,
    agentId: stop.agentId,
    provider: stop.provider,
    resetAt: plan.kind === "reset" ? plan.resetAt.toISOString() : null,
    dueAt: keepTime ? kept!.dueAt : planned,
    baseline: stop.baseline,
    stoppedAt: kept?.stoppedAt ?? stop.stoppedAt,
    attempts,
    retries,
    state: "pending",
    enabled: kept?.enabled ?? true,
    waiting: plan.kind === "check" ? plan.waiting : undefined,
    ...(stop.cli ? { cli: stop.cli } : {}),
    identity,
    ...(gatewayUrl ? { gatewayUrl } : {}),
    model: kept ? kept.model ?? stop.model : stop.model,
    launch: stop.launch,
    note: kept?.note,
    background: stop.background || undefined,
    userChosenTime: keepTime || undefined,
  };
  if (kept && !kept.kind && unchanged(kept, job)) return null;
  return { write: job, end };
}

/**
 * What a stop makes of the row it finds: a pending reservation it plans again (`kept`), the row
 * whose continues it counts (`previous`), and how the row it replaces ends.
 * - A row of another provider is one the agent has left, since a stop is planned only for the
 *   provider the agent runs (Paseo 0.19 switches a conversation's provider under the same agent):
 *   nothing of it is kept or counted, and a pending one ends as the due-time check would end it.
 * - A row of another CLI the same provider ran is replaced the same way.
 * - A pending row with a message sent since it was made is replaced and ends for that message.
 */
function priorOf(current: ResumeJob | null, stop: Pick<Stop, "provider" | "cli" | "baseline">): { kept: ResumeJob | null; previous: ResumeJob | null; end?: Outcome } {
  if (current && current.provider !== stop.provider) {
    return { kept: null, previous: null, end: current.state === "pending" ? canceled("provider_changed", `provider changed to ${stop.provider}`) : undefined };
  }
  if (current?.cli && stop.cli && current.cli !== stop.cli) {
    return { kept: null, previous: null, end: current.state === "pending" ? CLI_CHANGED : undefined };
  }
  const pending = current?.state === "pending" ? current : null;
  if (pending && isLater(stop.baseline, pending.baseline)) return { kept: null, previous: null, end: NEW_MESSAGE };
  return { kept: pending, previous: current };
}

/** Every field the plan sets is what is stored already. */
const unchanged = (stored: ResumeJob, job: ResumeJob) =>
  (Object.keys(job) as Array<keyof ResumeJob>).every((field) => JSON.stringify(stored[field]) === JSON.stringify(job[field]));

/**
 * A due reservation that usage holds, moved to when it renews or can be checked again. The time
 * is no longer the user's; a renewal starts the retry sequence over.
 */
export function postponed(current: ResumeJob, hold: { renewsAt: Date | null; waiting?: Waiting; identity?: string; at: Date; usedUp?: boolean; launch?: ResumeJob["launch"] }): ResumeJob {
  return {
    ...current,
    ...(hold.usedUp && current.kind === "overload" ? { kind: undefined, overloadStep: undefined } : {}),
    resetAt: hold.renewsAt ? hold.renewsAt.toISOString() : current.resetAt,
    dueAt: dueFor(hold.renewsAt, hold.at),
    waiting: hold.renewsAt ? undefined : hold.waiting,
    identity: current.identity ?? hold.identity,
    launch: hold.launch ?? current.launch,
    retries: hold.renewsAt || hold.usedUp && current.kind === "overload" ? 0 : current.retries,
    userChosenTime: undefined,
  };
}

/**
 * A held check's confirmation: the account and the session that verified it, only when one is new.
 * The reservation's time, switch and every other field stay as they are.
 */
export function verified(current: ResumeJob, update: { identity?: string; launch?: ResumeJob["launch"] }): ResumeJob | undefined {
  const identity = current.identity ?? update.identity;
  const launch = update.launch ?? current.launch;
  if (identity === current.identity && launch === current.launch) return undefined;
  return { ...current, identity, launch };
}

/**
 * The agent's session was really opened again: what the row saved of the old session's route gives
 * way to the new one's, so a restart never judges the new session by it. The account and the rest
 * of the launch stay as they were verified.
 */
export const rerouted = (current: ResumeJob, provider: string, opening: LaunchContext): ResumeJob | undefined =>
  current.provider !== provider || sameRoute(current.launch, opening) ? undefined
    : { ...current, launch: withRoute(current.launch ?? { env: {}, authEnv: {} }, opening) };

/** The user's own time, which turns the reservation on and survives a new plan while it is later. */
export const rescheduled = (current: ResumeJob, dueAt: string): ResumeJob => ({ ...current, dueAt, enabled: true, userChosenTime: true });

/** The switch alone. */
export const switched = (current: ResumeJob, enabled: boolean): ResumeJob => ({ ...current, enabled });

/** The extra instructions alone; blank removes them. */
export const noted = (current: ResumeJob, note: string): ResumeJob => ({ ...current, note: note || undefined });

/** Claimed for sending: a crash from here on drops it rather than sending twice. */
export const claimed = (current: ResumeJob, identity?: string, launch?: ResumeJob["launch"], claimId?: string): ResumeJob =>
  ({ ...current, ...(claimId ? { claimId } : {}), identity, launch: launch ?? current.launch, waiting: undefined, state: "sending" });

/** Sent: the record stays until a turn finishes; what the user set for this continue is gone with it. */
export const sent = (current: ResumeJob): ResumeJob => {
  const { claimId: _claimId, ...rest } = current;
  return { ...rest, state: "sent", note: undefined, userChosenTime: undefined };
};

/** What a turn event saw: the row, and the latest user message time its first agent read gave. */
export interface TurnSeen {
  row: ResumeJob | null;
  initialMarker: string | null | undefined;
}

/**
 * The stored reservation change a caller asks for, naming the row it observed:
 * - `turnPending` / `turnSent`: the exact row a turn event saw, by id and literal baseline, pending or sent.
 * - `newer`: the row a turn event saw, still pending and older than a strictly newer message.
 * - `api`: a reservation of the provider an API billing stop ran on, or the one its turn event saw.
 * - `checked` / `checkedSkip`: the row a due-time attempt checked, unchanged, or still turned off.
 * - `archived`: any pending reservation; a sent record is cleared quietly.
 * - `interrupted`: a send left in flight by a crash, while the row and claim are still the same.
 * - `providerOff` / `backgroundOff` / `overloadOff`: pending reservations a switch turned off, all of
 *   them or only the one an id names. `backgroundOff` with settings also needs those settings to keep
 *   the switch off; without them the caller has already seen it off.
 */
export type Retire =
  | { kind: "turnPending"; seen: ResumeJob | null }
  | { kind: "turnSent"; seen: ResumeJob | null }
  | { kind: "newer"; seen: ResumeJob | null; marker: string }
  | { kind: "api"; provider: string; seen?: TurnSeen }
  | { kind: "checked"; checked: ResumeJob }
  | { kind: "checkedSkip"; checked: ResumeJob }
  | { kind: "archived" }
  | { kind: "interrupted"; id: string; claimId: string | undefined }
  | { kind: "providerOff"; settings: ProviderSettings; id?: string }
  | { kind: "backgroundOff"; settings?: ProviderSettings; id: string }
  | { kind: "overloadOff"; id?: string };

/** What a retirement does to the stored row: remove it, clear a sent record quietly, or leave it. */
export type Retirement = "removed" | "cleared" | "kept";

/** A stored row is still the exact row a turn event saw: the same id, literal baseline and state. */
const sawRow = (current: ResumeJob, seen: ResumeJob | null, stateName: ResumeJob["state"]): boolean =>
  !!seen && current.id === seen.id && current.state === stateName && current.baseline === seen.baseline;

/** The row belongs to the provider an API billing stop ran on, and still to the row its turn event saw. */
const apiPinned = (current: ResumeJob, provider: string, seen: TurnSeen | undefined): boolean =>
  current.provider === provider &&
  (!seen || (!!seen.row && current.id === seen.row.id && !isLater(current.baseline, seen.row.baseline)));

/**
 * Whether a stored reservation change removes the current row or quietly clears its sent record.
 * A removal is decided first; a sent record is cleared only by the kinds that clear sent records
 * (a turn's end, an API billing stop, archiving), when its clear rule matches. An empty slot is kept.
 */
export function retirement(current: ResumeJob | null, request: Retire): Retirement {
  if (!current) return "kept";
  const removes = (() => {
    switch (request.kind) {
      case "turnPending":
        return sawRow(current, request.seen, "pending");
      case "turnSent":
        return false;
      case "newer":
        return !!request.seen && current.id === request.seen.id && current.state === "pending" &&
          isLater(request.marker, current.baseline);
      case "api":
        return current.state === "pending" && apiPinned(current, request.provider, request.seen);
      case "checked":
        return isSameJob(current, request.checked);
      case "checkedSkip":
        return isSameJob(current, request.checked) && !current.enabled;
      case "archived":
        return current.state === "pending";
      case "interrupted":
        return current.state === "sending" && current.id === request.id && current.claimId === request.claimId;
      case "providerOff":
        return current.state === "pending" && !isProviderOn(current.provider, request.settings) &&
          (request.id === undefined || current.id === request.id);
      case "backgroundOff":
        return current.state === "pending" && current.id === request.id && current.background === true &&
          (!request.settings || !request.settings.resumeBackground);
      case "overloadOff":
        return current.state === "pending" && current.kind === "overload" &&
          (request.id === undefined || current.id === request.id);
    }
  })();
  if (removes) return "removed";
  if (current.state !== "sent") return "kept";
  switch (request.kind) {
    case "turnSent":
      return sawRow(current, request.seen, "sent") ? "cleared" : "kept";
    case "api":
      return apiPinned(current, request.provider, request.seen) ? "cleared" : "kept";
    case "archived":
      return "cleared";
    default:
      return "kept";
  }
}

/**
 * Whether a live stop owns the slot it writes: the row the turn event saw, unless replaced or planned
 * for a newer message; an empty slot belongs to a turn that saw it empty, or to a strictly newer
 * prompt after its pending row was retired by another hook.
 */
export function turnOwns(current: ResumeJob | null, seen: TurnSeen): boolean {
  if (!seen.row) return current === null;
  if (!current) {
    return seen.row.state === "pending" &&
      seen.initialMarker !== null && seen.initialMarker !== undefined &&
      isLater(seen.initialMarker, seen.row.baseline);
  }
  return current.id === seen.row.id && !isLater(current.baseline, seen.row.baseline);
}

/** Whether a missed stop must wait: a reservation is being sent, or is pending for the stop's provider. */
export const scanWaits = (row: ResumeJob | null | undefined, provider: string): boolean =>
  !!row && (row.state === "sending" || (row.state === "pending" && row.provider === provider));

/** Whether a due-time attempt may claim the checked row; the tick also needs it turned on. */
export function claimEligible(current: ResumeJob | null, checked: ResumeJob, mode: "auto" | "manual"): current is ResumeJob {
  return current !== null && isSameJob(current, checked) && (mode === "manual" || current.enabled);
}

/** The row a winning claim started from, the row it checked, and the claim id and launch it wrote, held to finish that claim. */
export interface ClaimTicket {
  prior: ResumeJob;
  checked: ResumeJob;
  claimId: string;
  launch?: LaunchContext;
}

/**
 * Finishes a claim only while the stored row is still its send: `restore` returns the exact prior
 * row, `failed` removes it, and `sent` marks the current row sent. Any other row is left alone.
 * A route that is no longer the one the claim wrote is from a session really opened since, which
 * undoing the claim does not undo, so the restored row keeps it.
 */
export function finishClaim(current: ResumeJob | null, ticket: Pick<ClaimTicket, "prior" | "claimId" | "launch">, action: "restore" | "failed" | "sent"): ResumeJob | null | undefined {
  if (!current || current.state !== "sending" || current.id !== ticket.prior.id || current.claimId !== ticket.claimId) return undefined;
  if (action === "restore") {
    const { launch } = current;
    if (!launch || sameRoute(ticket.launch, launch)) return ticket.prior;
    return rerouted(ticket.prior, current.provider, launch) ?? ticket.prior;
  }
  return action === "failed" ? null : sent(current);
}

/** Wait after each final capacity failure; each stage is sampled once and persisted. */
const OVERLOAD_DELAYS_MS = [3, 10, 25].map((minutes) => minutes * 60_000);
const OVERLOAD_JITTER = 0.2;
type OverloadStep = NonNullable<ResumeJob["overloadStep"]>;

function overloadDue(at: Date, step: OverloadStep, random: () => number): string {
  return new Date(at.getTime() + OVERLOAD_DELAYS_MS[step - 1]! * (1 + (random() * 2 - 1) * OVERLOAD_JITTER)).toISOString();
}

/** A final capacity failure: pending jobs win, otherwise reserve the next bounded stage, which neither advances nor restarts the limit retry sequence. */
export function replanOverload(current: ResumeJob | null, stop: Omit<Stop, "plan">, random: () => number): Replan {
  const { kept, previous, end } = priorOf(current, stop);
  if (kept) return null;
  const attempts = previous ? previous.attempts + 1 : 0;
  if (attempts >= MAX_ATTEMPTS) return { end: { outcome: "gave_up", reason: "attempts", detail: "automatic continue bound reached" } };
  const done = previous?.kind === "overload" ? previous.overloadStep ?? 3 : 0;
  if (done >= 3) return { end: { outcome: "gave_up", reason: "overload_retries", detail: "three retries ended in another capacity failure" } };
  const overloadStep = (done + 1) as OverloadStep;
  return {
    end,
    write: {
      id: stop.id, agentId: stop.agentId, provider: stop.provider,
      kind: "overload", overloadStep, attempts, retries: previous?.retries ?? 0,
      dueAt: overloadDue(stop.at, overloadStep, random), resetAt: null,
      baseline: stop.baseline, stoppedAt: stop.stoppedAt, identity: stop.identity, model: stop.model, launch: stop.launch,
      ...(stop.cli ? { cli: stop.cli } : {}), ...(stop.gatewayUrl ? { gatewayUrl: stop.gatewayUrl } : {}),
      state: "pending", enabled: true, background: stop.background || undefined,
    },
  };
}
