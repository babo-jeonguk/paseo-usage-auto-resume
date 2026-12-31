import type { Waiting } from "../../shared/rpc";
import {
  GRACE_MS,
  MAX_ATTEMPTS,
  MIN_DELAY_MS,
  resumeNowOnly,
  RETRY_DELAYS_MS,
} from "../../shared/schedule";
import {
  ACCOUNT_CHANGED,
  API_ROUTE,
  backgroundOff,
  canceled,
  CLI_CHANGED,
  isLater,
  laterTime,
  NEW_MESSAGE,
  OVERLOAD_OFF,
  providerOff,
  type Cancellation,
  type Outcome,
} from "./decisions";
import { onGateway, usageHold, type SubscriptionCheck } from "../accounts/quota";
import {
  compareSelections,
  isUnavailableSelection,
  routeUrl,
  sameRoute,
  withRoute,
  type LaunchContext,
} from "../session/session-launch";
import type { AtWrite } from "../session/session-freshness";
import type { ResumeJob, StoredRow } from "./reservation-row";
import { isProviderOn, type ProviderChoice, type ProviderSettings } from "../../shared/settings";

export interface Pin {
  id: string;
  dueAt?: string;
}

export function pinned(current: ResumeJob | null, pin: Pin): "pending" | "sending" | "changed" {
  if (!current || current.id !== pin.id || (pin.dueAt !== undefined && current.dueAt !== pin.dueAt))
    return "changed";
  return current.state === "sent" ? "changed" : current.state;
}

/**
 * A claim or a cancellation decided for `right` must fail when the stored reservation was replaced or a field compared
 * here changed since. `enabled`, `waitingForYou` and `note` are left out on purpose: they do not outdate the checks, and
 * `claimEligible` and `checkedSkip` look at the switch themselves.
 */
export const isSameJob = (left: ResumeJob | null, right: ResumeJob) =>
  left !== null &&
  left.id === right.id &&
  left.state === right.state &&
  left.dueAt === right.dueAt &&
  left.resetAt === right.resetAt &&
  left.identity === right.identity &&
  left.stopSelection === right.stopSelection &&
  left.model === right.model &&
  left.kind === right.kind &&
  left.overloadStep === right.overloadStep &&
  left.retries === right.retries &&
  left.waiting === right.waiting &&
  left.baseline === right.baseline &&
  left.stoppedAt === right.stoppedAt;

const UNKNOWN_RECHECK_MS = 15 * 60_000;

function dueFor(resetAt: Date | null, now: Date): string {
  if (!resetAt) return new Date(now.getTime() + UNKNOWN_RECHECK_MS).toISOString();
  return new Date(
    Math.max(resetAt.getTime() + GRACE_MS, now.getTime() + MIN_DELAY_MS),
  ).toISOString();
}

export type Plan =
  { kind: "reset"; resetAt: Date } | { kind: "retry" } | { kind: "check"; waiting: Waiting };

export function planFor(check: SubscriptionCheck, at: Date): Plan {
  const hold = usageHold(check, at);
  switch (hold.kind) {
    case "unverified":
      return { kind: "check", waiting: hold.waiting };
    case "used_up":
      return hold.renews
        ? { kind: "reset", resetAt: hold.renews }
        : { kind: "check", waiting: "usage" };
    case "ready":
      return { kind: "retry" };
  }
}

type SavedEvidence = Pick<
  ResumeJob,
  "identity" | "stopSelection" | "gatewayUrl" | "model" | "launch"
>;
interface StopEvidence {
  readonly fresh: Readonly<SavedEvidence>;
  /** `null` when this stop ran on another account than the one the pending reservation is bound to. */
  forPending(kept: Readonly<SavedEvidence>): SavedEvidence | null;
}

export function evidenceAtStop(
  check: SubscriptionCheck,
  origin: { readonly observed: boolean },
  launch: ResumeJob["launch"],
  model: ResumeJob["model"],
): StopEvidence {
  const gateway = onGateway(check);
  const identity = !gateway || origin.observed ? check.identity : undefined;
  // A gateway only gets a `check.identity` while it does not contradict the route the session opened on, so the URL has
  // to come from that route.
  const gatewayUrl = gateway && identity ? routeUrl(launch?.route) : undefined;
  const selection = check.stopSelection;
  // A gateway or a slot verified at this stop may not be the one an earlier stop ran on.
  const ownLogin = !gateway && !check.noticeSlot ? identity : undefined;

  const saved = (proof: Omit<SavedEvidence, "launch">): SavedEvidence => ({
    identity: proof.identity,
    ...(proof.stopSelection ? { stopSelection: proof.stopSelection } : {}),
    ...(proof.gatewayUrl ? { gatewayUrl: proof.gatewayUrl } : {}),
    model: proof.model,
    launch,
  });
  return {
    fresh: saved({ identity, stopSelection: selection, gatewayUrl, model }),
    forPending(kept) {
      if (
        compareSelections(kept.stopSelection, selection) === "different" ||
        (kept.identity && identity && kept.identity !== identity)
      )
        return null;
      // A later opening cannot supply a selection for an identity that predates it.
      const pin = kept.stopSelection ?? (kept.identity === undefined ? selection : undefined);
      const id = kept.identity ?? (isUnavailableSelection(pin) ? undefined : ownLogin);
      // The URL may be taken only together with the identity: removing the trust in a gateway the reservation does not
      // use would otherwise cancel it.
      const url = kept.gatewayUrl ?? (id === identity ? gatewayUrl : undefined);
      return saved({
        identity: id,
        stopSelection: pin,
        gatewayUrl: url,
        model: kept.model ?? model,
      });
    },
  };
}

export interface Stop {
  id: string;
  agentId: string;
  provider: string;
  plan: Plan;
  at: Date;
  baseline: string | null;
  stoppedAt: string;
  cli?: ResumeJob["cli"];
  evidence: StopEvidence;
  background?: boolean;
  /** The provider's choice is Manual, which decides how a new reservation starts. */
  manual?: boolean;
  choice?: Exclude<ProviderChoice, "off">;
}

export type PlannedStop = Omit<Stop, "plan"> & { plan: Plan | (() => Plan | null) };

export type Replan = null | { write: ResumeJob; end?: Cancellation } | { end: Outcome };

/** Replanning a pending reservation must not count an attempt: nothing was sent. */
export function replan(current: ResumeJob | null, stop: Stop): Replan {
  const { plan, at } = stop;
  const retry = plan.kind === "retry";
  const { kept, previous, end } = priorOf(current, stop);
  const evidence = kept ? stop.evidence.forPending(kept) : stop.evidence.fresh;
  if (!evidence) return { end: ACCOUNT_CHANGED };
  let attempts: number, retries: number;
  if (kept) {
    attempts = kept.attempts;
    retries = retry ? Math.max(kept.retries, 1) : 0;
  } else {
    const through = laterTime(stop.baseline, stop.stoppedAt);
    attempts = previous ? previous.attempts + 1 : 0;
    if (attempts >= MAX_ATTEMPTS)
      return {
        end: {
          outcome: "gave_up",
          reason: "attempts",
          detail: `${attempts} automatic continues stopped again`,
          through,
        },
      };
    const done = retry ? (previous?.retries ?? 0) : 0;
    if (done >= RETRY_DELAYS_MS.length)
      return {
        end: {
          outcome: "gave_up",
          reason: "retries",
          detail: `${done} continues stopped again while its usage windows were not used up`,
          through,
        },
      };
    retries = retry ? done + 1 : 0;
  }
  const planned = retry
    ? new Date(at.getTime() + RETRY_DELAYS_MS[retries - 1]!).toISOString()
    : dueFor(plan.kind === "reset" ? plan.resetAt : null, at);
  const keepTime = !!kept?.userChosenTime && Date.parse(kept.dueAt) > Date.parse(planned);
  const job: ResumeJob = {
    id: kept?.id ?? stop.id,
    agentId: stop.agentId,
    provider: stop.provider,
    resetAt: plan.kind === "reset" ? plan.resetAt.toISOString() : null,
    dueAt: keepTime ? kept!.dueAt : planned,
    baseline: stop.baseline,
    // A pending reservation that is planned again must keep its first `stoppedAt`: delivery cancels for a prompt
    // recorded after that time, and a prompt sent between the two stops could otherwise be missed.
    stoppedAt: kept?.stoppedAt ?? stop.stoppedAt,
    attempts,
    retries,
    state: "pending",
    ...(kept
      ? {
          enabled: kept.enabled,
          waitingForYou: kept.waitingForYou,
          underManual: kept.underManual,
        }
      : {
          enabled: !stop.manual,
          waitingForYou: stop.manual || undefined,
          underManual: stop.manual || undefined,
        }),
    waiting: plan.kind === "check" ? plan.waiting : undefined,
    ...(stop.cli ? { cli: stop.cli } : {}),
    ...evidence,
    note: kept?.note,
    background: stop.background || undefined,
    userChosenTime: keepTime || undefined,
  };
  if (kept && !kept.kind && unchanged(kept, job)) return null;
  return end ? { write: job, end } : { write: job };
}

/**
 * The new message must be checked here as well as at the turn event: another stop may have stored this reservation
 * after that event read the agent.
 */
function priorOf(
  current: ResumeJob | null,
  stop: Pick<Stop, "provider" | "cli" | "baseline">,
): { kept: ResumeJob | null; previous: ResumeJob | null; end?: Cancellation } {
  if (current && current.provider !== stop.provider) {
    return {
      kept: null,
      previous: null,
      end:
        current.state === "pending"
          ? canceled("provider_changed", `provider changed to ${stop.provider}`)
          : undefined,
    };
  }
  if (current?.cli && stop.cli && current.cli !== stop.cli) {
    return {
      kept: null,
      previous: null,
      end: current.state === "pending" ? CLI_CHANGED : undefined,
    };
  }
  const pending = current?.state === "pending" ? current : null;
  if (pending && isLater(stop.baseline, pending.baseline))
    return { kept: null, previous: null, end: NEW_MESSAGE };
  return { kept: pending, previous: current };
}

const unchanged = (stored: ResumeJob, job: ResumeJob) =>
  (Object.keys(job) as Array<keyof ResumeJob>).every(
    (field) => JSON.stringify(stored[field]) === JSON.stringify(job[field]),
  );

export function postponed(
  current: ResumeJob,
  hold: {
    renewsAt: Date | null;
    waiting?: Waiting;
    identity?: string;
    at: Date;
    usedUp?: boolean;
    launch?: ResumeJob["launch"];
  },
): ResumeJob {
  return {
    ...current,
    ...(hold.usedUp && current.kind === "overload"
      ? { kind: undefined, overloadStep: undefined }
      : {}),
    resetAt: hold.renewsAt ? hold.renewsAt.toISOString() : current.resetAt,
    dueAt: dueFor(hold.renewsAt, hold.at),
    waiting: hold.renewsAt ? undefined : hold.waiting,
    identity: current.identity ?? hold.identity,
    launch: hold.launch ?? current.launch,
    retries: hold.renewsAt || (hold.usedUp && current.kind === "overload") ? 0 : current.retries,
    userChosenTime: undefined,
  };
}

export function verified(
  current: ResumeJob,
  update: { identity?: string; launch?: ResumeJob["launch"] },
): ResumeJob | undefined {
  const identity = current.identity ?? update.identity;
  const launch = update.launch ?? current.launch;
  if (identity === current.identity && launch === current.launch) return undefined;
  return { ...current, identity, launch };
}

/**
 * When the agent's session was really opened again, the saved route must be replaced: after a restart the new session
 * would otherwise be judged by the old session's route.
 */
export const rerouted = (
  current: ResumeJob,
  provider: string,
  opening: LaunchContext,
): ResumeJob | undefined =>
  current.provider !== provider || sameRoute(current.launch, opening)
    ? undefined
    : { ...current, launch: withRoute(current.launch ?? { env: {}, authEnv: {} }, opening) };

export const rescheduled = (current: ResumeJob, dueAt: string): ResumeJob => ({
  ...switched(current, true),
  dueAt,
  userChosenTime: true,
});

/** The user's own choice, on or off, ends the waiting. */
export const switched = (current: ResumeJob, enabled: boolean): ResumeJob => ({
  ...current,
  enabled,
  waitingForYou: undefined,
});

export const canSwitch = (current: ResumeJob, enabled: boolean, now: Date): boolean =>
  !enabled || !resumeNowOnly(current, now.getTime());

/**
 * Applies a change of the provider's choice to a pending reservation, once: `underManual` records that Manual was
 * applied, so a resume turned on since stays on. Overload retries stay automatic. Back on Automatic a listed resume stays
 * as it is, except one that was still being planned, which follows the choice there is now.
 */
export function underChoice(
  current: ResumeJob,
  choice: ProviderChoice,
  planning = false,
): ResumeJob | undefined {
  if (current.state !== "pending" || choice === "off") return undefined;
  if (choice === "automatic") {
    if (planning && current.waitingForYou)
      return { ...switched(current, true), underManual: undefined };
    return current.underManual ? { ...current, underManual: undefined } : undefined;
  }
  if (current.underManual) return undefined;
  const held = current.enabled && current.kind !== "overload";
  return {
    ...current,
    underManual: true,
    ...(held ? { enabled: false, waitingForYou: true } : {}),
  };
}

export const noted = (current: ResumeJob, note: string): ResumeJob => ({
  ...current,
  note: note || undefined,
});

/**
 * A row saved as `sending` is dropped at the next start, not sent: after a crash nothing shows whether the continue
 * went out, and a second one must not be sent.
 */
export const claimed = (
  current: ResumeJob,
  identity?: string,
  launch?: ResumeJob["launch"],
  claimId?: string,
): ResumeJob => ({
  ...current,
  ...(claimId ? { claimId } : {}),
  identity,
  launch: launch ?? current.launch,
  waiting: undefined,
  state: "sending",
});

export const sent = (current: ResumeJob): ResumeJob => {
  const { claimId: _claimId, ...rest } = current;
  return { ...rest, state: "sent", note: undefined, userChosenTime: undefined };
};

export interface TurnSeen {
  row: ResumeJob | null;
  initialMarker: string | null | undefined;
}

export type Retire =
  | { kind: "turnPending"; seen: ResumeJob | null }
  | { kind: "turnSent"; seen: ResumeJob | null }
  | { kind: "newer"; seen: ResumeJob | null; marker: string }
  | { kind: "api"; provider: string; seen?: TurnSeen; title: string | null; current: AtWrite }
  | { kind: "checked"; checked: ResumeJob; cancellation: Cancellation; current?: AtWrite }
  | { kind: "checkedSkip"; checked: ResumeJob; startedAt: string }
  | { kind: "archived" }
  | { kind: "interrupted"; id: string; claimId: string | undefined }
  | {
      kind: "providerOff";
      provider: string;
      settings: ProviderSettings;
      id?: string;
      current: AtWrite;
    }
  | { kind: "backgroundOff"; settings?: ProviderSettings; id: string; current: AtWrite }
  | { kind: "overloadOff"; id?: string };

const sawRow = (
  current: ResumeJob,
  seen: ResumeJob | null,
  stateName: ResumeJob["state"],
): boolean =>
  !!seen &&
  current.id === seen.id &&
  current.state === stateName &&
  current.baseline === seen.baseline;

const apiPinned = (current: ResumeJob, provider: string, seen: TurnSeen | undefined): boolean =>
  current.provider === provider &&
  (!seen ||
    (!!seen.row && current.id === seen.row.id && !isLater(current.baseline, seen.row.baseline)));

export function retirement(current: ResumeJob, request: Retire): Outcome | "clearSent" | null {
  switch (request.kind) {
    case "turnPending":
      return sawRow(current, request.seen, "pending")
        ? canceled("turn_finished", "a turn finished before the scheduled continue")
        : null;
    case "turnSent":
      return sawRow(current, request.seen, "sent") ? "clearSent" : null;
    case "newer":
      return request.seen &&
        current.id === request.seen.id &&
        current.state === "pending" &&
        isLater(request.marker, current.baseline)
        ? NEW_MESSAGE
        : null;
    case "api":
      if (!apiPinned(current, request.provider, request.seen)) return null;
      if (current.state === "sent") return "clearSent";
      return current.state === "pending" ? { ...API_ROUTE, title: request.title } : null;
    case "checked":
      return isSameJob(current, request.checked) ? request.cancellation : null;
    case "checkedSkip":
      return isSameJob(current, request.checked) && !current.enabled && !current.waitingForYou
        ? {
            outcome: "skipped",
            detail: "turned off in Auto Resume",
            through: laterTime(current.baseline, request.startedAt),
          }
        : null;
    case "archived":
      if (current.state === "sent") return "clearSent";
      return current.state === "pending" ? canceled("archived", "agent was archived") : null;
    case "interrupted":
      return current.state === "sending" &&
        current.id === request.id &&
        current.claimId === request.claimId
        ? { outcome: "interrupted" }
        : null;
    case "providerOff":
      return current.state === "pending" &&
        !isProviderOn(current.provider, request.settings) &&
        (request.id === undefined || current.id === request.id)
        ? providerOff(request.provider)
        : null;
    case "backgroundOff":
      return current.state === "pending" &&
        current.id === request.id &&
        current.background === true &&
        (!request.settings || !request.settings.resumeBackground)
        ? backgroundOff()
        : null;
    case "overloadOff":
      return current.state === "pending" &&
        current.kind === "overload" &&
        (request.id === undefined || current.id === request.id)
        ? OVERLOAD_OFF
        : null;
  }
}

export function turnOwns(current: ResumeJob | null, seen: TurnSeen): boolean {
  if (!seen.row) return current === null;
  // The reservation this turn saw was removed since. Only a turn whose message is later than a pending reservation may
  // plan a new one: any other turn could bring back what was removed.
  if (!current) {
    return (
      seen.row.state === "pending" &&
      seen.initialMarker !== null &&
      seen.initialMarker !== undefined &&
      isLater(seen.initialMarker, seen.row.baseline)
    );
  }
  return current.id === seen.row.id && !isLater(current.baseline, seen.row.baseline);
}

/**
 * A settled stop can be told from a later one only by the agent's last prompt: Paseo keeps the stop's error on the agent
 * and moves `updatedAt` for a rename too. A prompt time that is missing must not count as later, because the user turned
 * this stop off or its retries ran out.
 */
export function scanWaits(
  row: StoredRow | null,
  stop: Pick<Stop, "provider" | "baseline">,
): boolean {
  switch (row?.state) {
    case "sending":
      return true;
    case "pending":
      return row.provider === stop.provider;
    case "settled":
      return row.provider === stop.provider && !isLater(stop.baseline, row.through);
    default:
      return false;
  }
}

export function claimEligible(
  current: ResumeJob | null,
  checked: ResumeJob,
  mode: "auto" | "manual",
): current is ResumeJob {
  return current !== null && isSameJob(current, checked) && (mode === "manual" || current.enabled);
}

export interface ClaimTicket {
  prior: ResumeJob;
  checked: ResumeJob;
  claimId: string;
  launch?: LaunchContext;
}

/**
 * When the route in `launch` is no longer the one the claim wrote, the session was really opened again since. Restoring
 * `prior` alone would lose the new route, so the restored reservation must take that route.
 */
export function finishClaim(
  current: ResumeJob | null,
  ticket: Pick<ClaimTicket, "prior" | "claimId" | "launch">,
  action: "restore" | "failed" | "sent",
): ResumeJob | null | undefined {
  // `claimId` must match as well as the reservation's ID: a later claim of the same reservation is another send, which
  // a late result of this one must not restore, remove or mark as sent.
  if (
    !current ||
    current.state !== "sending" ||
    current.id !== ticket.prior.id ||
    current.claimId !== ticket.claimId
  )
    return undefined;
  if (action === "restore") {
    const { launch } = current;
    if (!launch || sameRoute(ticket.launch, launch)) return ticket.prior;
    return rerouted(ticket.prior, current.provider, launch) ?? ticket.prior;
  }
  return action === "failed" ? null : sent(current);
}

const OVERLOAD_DELAYS_MS = [3, 10, 25].map((minutes) => minutes * 60_000);
const OVERLOAD_JITTER = 0.2;
type OverloadStep = NonNullable<ResumeJob["overloadStep"]>;

function overloadDue(at: Date, step: OverloadStep, random: () => number): string {
  return new Date(
    at.getTime() + OVERLOAD_DELAYS_MS[step - 1]! * (1 + (random() * 2 - 1) * OVERLOAD_JITTER),
  ).toISOString();
}

export function replanOverload(
  current: ResumeJob | null,
  stop: Omit<Stop, "plan">,
  random: () => number,
): Replan {
  const { kept, previous, end } = priorOf(current, stop);
  if (kept) return null;
  const through = laterTime(stop.baseline, stop.stoppedAt);
  const attempts = previous ? previous.attempts + 1 : 0;
  if (attempts >= MAX_ATTEMPTS)
    return {
      end: {
        outcome: "gave_up",
        reason: "attempts",
        detail: "automatic continue bound reached",
        through,
      },
    };
  const done = previous?.kind === "overload" ? (previous.overloadStep ?? 3) : 0;
  if (done >= 3)
    return {
      end: {
        outcome: "gave_up",
        reason: "overload_retries",
        detail: "three retries ended in another capacity failure",
        through,
      },
    };
  const overloadStep = (done + 1) as OverloadStep;
  const write: ResumeJob = {
    id: stop.id,
    agentId: stop.agentId,
    provider: stop.provider,
    kind: "overload",
    overloadStep,
    attempts,
    retries: previous?.retries ?? 0,
    dueAt: overloadDue(stop.at, overloadStep, random),
    resetAt: null,
    baseline: stop.baseline,
    stoppedAt: stop.stoppedAt,
    ...stop.evidence.fresh,
    ...(stop.cli ? { cli: stop.cli } : {}),
    state: "pending",
    enabled: true,
    underManual: stop.manual || undefined,
    background: stop.background || undefined,
  };
  return end ? { write, end } : { write };
}
