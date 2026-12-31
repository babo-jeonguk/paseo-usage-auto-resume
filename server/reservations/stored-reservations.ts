import { randomUUID } from "node:crypto";
import type { RescheduleResult, SetEnabledResult, SetNoteResult, Waiting } from "../../shared/rpc";
import { resumeNowOnly, RETRY_DELAYS_MS, rescheduleWindow } from "../../shared/schedule";
import { laterTime, providerOff, type Cancellation, type Outcome } from "./decisions";
import type { HistoryStore } from "./history";
import {
  canSwitch,
  claimEligible,
  claimed,
  finishClaim,
  isSameJob,
  noted,
  pinned,
  postponed,
  replan,
  replanOverload,
  rerouted,
  rescheduled,
  retirement,
  scanWaits,
  switched,
  turnOwns,
  underChoice,
  verified,
  type ClaimTicket,
  type Pin,
  type PlannedStop,
  type Retire,
  type Stop,
  type TurnSeen,
} from "./reservation";
import { isProviderOn, providerChoice, type ProviderSettings } from "../../shared/settings";
import { AccountDenied, type Account } from "../paseo/access";
import type { AtWrite } from "../session/session-freshness";
import type { LaunchContext } from "../session/session-launch";
import { reservationOf, type ResumeJob, type StoredRow } from "./reservation-row";
import type { JobStore } from "./store";

type FullPin = Required<Pin>;
type NamedPin = FullPin & { agentId: string };
type Origin = { kind: "scan" } | { kind: "turn"; seen: TurnSeen };
type Remember = { identity?: string; launch?: ResumeJob["launch"] };
type Hold = Remember & { renewsAt: Date | null; waiting: Waiting; usedUp: boolean; at: Date };
type PlanFacts = { ended: { row: ResumeJob; outcome: Outcome } | null; written: ResumeJob | null };

type Decision<T> =
  | { kind: "leave"; result: T }
  | { kind: "save"; job: ResumeJob; result: T }
  | { kind: "end"; ending: Outcome; result: T }
  | { kind: "clearSent"; result: T };

type Claim = { result: "claimed"; ticket: ClaimTicket } | { result: "sending" | "changed" };

type SendEnd =
  | { kind: "restore" }
  | { kind: "sent"; title: string | null; trigger?: "manual" }
  | { kind: "failed"; title: string | null; trigger?: "manual"; cause: unknown };

export interface WrittenPlan {
  readonly row: ResumeJob;
  readonly proposedId: string;
}

interface SettingsAtRead {
  readonly settings: ProviderSettings;
  readonly current: AtWrite;
}

type ChoiceStop =
  | { result: "changed" }
  | { result: "canceled"; reason: Cancellation["reason"] }
  | { result: "held" };

export interface StoredReservations {
  list(): Promise<ResumeJob[]>;
  /** Reads the agent's row once: tells a scan to leave its stop alone, or gives the reservation it has now. */
  beforePlan(
    agentId: string,
    scan?: Pick<Stop, "provider" | "baseline">,
  ): Promise<{ previous: ResumeJob | null } | null>;
  plan(
    planned: PlannedStop,
    kind: "limit" | "overload",
    origin: Origin,
    guard: AtWrite,
    title: string | null,
  ): Promise<WrittenPlan | null>;
  retire(agentId: string, request: Exclude<Retire, { kind: "providerOff" }>): Promise<boolean>;
  applyListedChoices(jobs: readonly ResumeJob[], read: SettingsAtRead): Promise<void>;
  /** Whether a switch that is off ended the reservation, so that no other one has to be read. */
  applyPlannedSettings(plan: WrittenPlan, read: SettingsAtRead): Promise<boolean>;
  /** Gives null, without writing, when the choice lets this attempt go on. */
  stopForChoice(
    checked: ResumeJob,
    read: SettingsAtRead,
    trigger: "manual" | undefined,
    title: string | null,
  ): Promise<ChoiceStop> | null;
  reroute(
    agentId: string,
    provider: string,
    opening: LaunchContext,
    current: AtWrite,
  ): Promise<void>;
  rerouteAgain(): Promise<void>;
  verifyHeld(checked: ResumeJob, facts: Remember, current: AtWrite): Promise<"kept" | "stale">;
  postpone(checked: ResumeJob, hold: Hold, current: AtWrite): Promise<"postponed" | "stale">;
  claim(
    checked: ResumeJob,
    mode: "auto" | "manual",
    facts: Remember,
    guard: AtWrite,
  ): Promise<Claim>;
  finish(ticket: ClaimTicket, end: SendEnd): Promise<void>;
  setEnabled(
    agentId: string,
    pin: FullPin,
    enabled: boolean,
    account?: Account,
  ): Promise<SetEnabledResult>;
  dismiss(agentId: string, pin: FullPin, account?: Account): Promise<boolean>;
  setAllEnabled(enabled: boolean, jobs: readonly NamedPin[], account?: Account): Promise<number>;
  setNote(
    agentId: string,
    pin: Pick<Pin, "id">,
    note: string,
    account?: Account,
  ): Promise<SetNoteResult>;
  reschedule(
    agentId: string,
    pin: FullPin,
    dueAt: string,
    account?: Account,
  ): Promise<RescheduleResult>;
}

export function createStoredReservations(deps: {
  store: JobStore;
  history: HistoryStore;
  random: () => number;
  now: () => Date;
}): StoredReservations {
  const { store, history, random, now } = deps;

  function log(message: string): void {
    console.log(`[usage-auto-resume] ${message}`);
  }

  async function record(
    row: Pick<ResumeJob, "agentId" | "provider" | "kind">,
    outcome: Outcome,
  ): Promise<void> {
    const { agentId, provider, kind } = row;
    await history
      .append({
        agentId,
        provider,
        ...(kind ? { kind } : {}),
        outcome: outcome.outcome,
        reason: outcome.reason,
        title: outcome.title ?? null,
        trigger: outcome.trigger,
        dismissed: outcome.dismissed,
      })
      .catch((error) =>
        console.error("[usage-auto-resume] could not record history", String(error)),
      );
  }

  async function transact<T>(
    agentId: string,
    decide: (current: ResumeJob | null, row: StoredRow | null) => Decision<T>,
  ): Promise<T> {
    let result!: T;
    await store.update(agentId, (row) => {
      const current = reservationOf(row);
      const decision = decide(current, row);
      result = decision.result;
      switch (decision.kind) {
        case "leave":
          return undefined;
        case "save":
          return decision.job;
        case "clearSent":
          return current?.state === "sent" ? null : undefined;
        case "end": {
          if (!current) return undefined;
          const through = decision.ending.through;
          if (through === undefined) return null;
          return { state: "settled", agentId, provider: current.provider, through };
        }
      }
    });
    return result;
  }

  async function transactConfirmed<T>(
    agentId: string,
    account: Account | undefined,
    decide: (current: ResumeJob | null, row: StoredRow | null) => Decision<T>,
  ): Promise<T> {
    // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 require account in the four changes and drop this branch.
    if (!account) return transact(agentId, decide);
    return account.withWrite<T>(agentId, (accept) =>
      transact<void>(agentId, (current, row) => {
        let change: Decision<void> = { kind: "leave", result: undefined };
        accept(() => {
          const next = decide(current, row);
          change = { ...next, result: undefined };
          return next.result;
        });
        return change;
      }),
    );
  }

  async function plan(
    planned: PlannedStop,
    kind: "limit" | "overload",
    origin: Origin,
    guard: AtWrite,
    title: string | null,
  ): Promise<WrittenPlan | null> {
    const outcome = await transact<PlanFacts>(planned.agentId, (current, row) => {
      if (!guard()) return { kind: "leave", result: { ended: null, written: null } };
      const owned =
        origin.kind === "scan" ? !scanWaits(row, planned) : turnOwns(current, origin.seen);
      if (!owned) return { kind: "leave", result: { ended: null, written: null } };
      const schedule = typeof planned.plan === "function" ? planned.plan() : planned.plan;
      if (!schedule) return { kind: "leave", result: { ended: null, written: null } };
      const stop: Stop = { ...planned, plan: schedule };
      const next =
        kind === "overload" ? replanOverload(current, stop, random) : replan(current, stop);
      if (!next) return { kind: "leave", result: { ended: null, written: null } };
      const ended = next.end && current ? { row: current, outcome: next.end } : null;
      if (ended) log(`${ended.outcome.outcome} ${stop.agentId}: ${ended.outcome.detail}`);
      if ("write" in next) {
        const job = next.write;
        log(
          `scheduled ${stop.agentId} (${stop.provider}) for ${job.dueAt}; ${job.kind === "overload" ? `overload retry ${job.overloadStep} of 3` : stop.plan.kind === "retry" ? `retry ${job.retries} of ${RETRY_DELAYS_MS.length}` : `reset ${job.resetAt ?? "unknown"}`}`,
        );
        return { kind: "save", job, result: { ended, written: job } };
      }
      return { kind: "end", ending: next.end, result: { ended, written: null } };
    });
    // The history must be written after `transact`, not inside it: every other change of a reservation would otherwise
    // wait for the history file.
    if (outcome.ended) await record(outcome.ended.row, { ...outcome.ended.outcome, title });
    return outcome.written ? { row: outcome.written, proposedId: planned.id } : null;
  }

  async function retire(agentId: string, request: Retire): Promise<boolean> {
    const removed = await transact<{ row: ResumeJob; ending: Outcome } | null>(agentId, (row) => {
      if ("current" in request && request.current && !request.current())
        return { kind: "leave", result: null };
      if (!row) return { kind: "leave", result: null };
      const ending = retirement(row, request);
      if (ending === "clearSent") return { kind: "clearSent", result: null };
      if (ending === null) return { kind: "leave", result: null };
      return { kind: "end", ending, result: { row, ending } };
    });
    if (!removed) return false;
    const { row, ending } = removed;
    log(
      ending.outcome === "interrupted"
        ? `dropped interrupted continue for ${agentId}`
        : `${ending.outcome} ${agentId}: ${ending.detail}`,
    );
    await record(row, ending);
    return true;
  }

  async function saveChoice(
    observed: ResumeJob,
    read: SettingsAtRead,
    proposedId?: string,
  ): Promise<void> {
    await transact(observed.agentId, (row) => {
      if (!read.current() || row?.id !== observed.id) return { kind: "leave", result: undefined };
      const next = underChoice(row, providerChoice(row.provider, read.settings), proposedId);
      if (!next) return { kind: "leave", result: undefined };
      if (next.enabled !== row.enabled)
        log(`${next.enabled ? "turned on" : "waiting for you"} ${observed.agentId}`);
      return { kind: "save", job: next, result: undefined };
    });
  }

  async function applyListedChoices(
    jobs: readonly ResumeJob[],
    read: SettingsAtRead,
  ): Promise<void> {
    for (const job of jobs) {
      if (job.state !== "pending") continue;
      const choice = providerChoice(job.provider, read.settings);
      if (choice === "off")
        await retire(job.agentId, { kind: "providerOff", provider: job.provider, ...read });
      else if (underChoice(job, choice)) await saveChoice(job, read);
    }
  }

  async function applyPlannedSettings(plan: WrittenPlan, read: SettingsAtRead): Promise<boolean> {
    const { row, proposedId } = plan;
    if (
      !isProviderOn(row.provider, read.settings) &&
      (await retire(row.agentId, {
        kind: "providerOff",
        provider: row.provider,
        id: row.id,
        ...read,
      }))
    )
      return true;
    if (
      !read.settings.resumeBackground &&
      (await retire(row.agentId, { kind: "backgroundOff", id: row.id, current: read.current }))
    )
      return true;
    await saveChoice(row, read, proposedId);
    return false;
  }

  function stopForChoice(
    checked: ResumeJob,
    read: SettingsAtRead,
    trigger: "manual" | undefined,
    title: string | null,
  ): Promise<ChoiceStop> | null {
    const choice = providerChoice(checked.provider, read.settings);
    if (choice === "off") {
      const cancellation = { ...providerOff(checked.provider), title, trigger };
      return retire(checked.agentId, {
        kind: "checked",
        checked,
        cancellation,
        current: read.current,
      }).then((removed): ChoiceStop =>
        removed ? { result: "canceled", reason: cancellation.reason } : { result: "changed" },
      );
    }
    // The clean-up after a change to Manual may not have reached this reservation yet. A tick must stop even when the
    // write loses: only a later check may use the newer choice.
    if (!trigger && checked.enabled && underChoice(checked, choice)?.waitingForYou)
      return saveChoice(checked, read).then((): ChoiceStop => ({ result: "held" }));
    return null;
  }

  const unsavedRoutes = new Map<string, (row: ResumeJob) => ResumeJob | undefined>();
  async function saveRoute(
    agentId: string,
    route: (row: ResumeJob) => ResumeJob | undefined,
  ): Promise<void> {
    await transact(agentId, (current) => {
      if (!current) return { kind: "leave", result: undefined };
      const next = route(current);
      if (!next) return { kind: "leave", result: undefined };
      return { kind: "save", job: next, result: undefined };
    });
    if (unsavedRoutes.get(agentId) === route) unsavedRoutes.delete(agentId);
  }

  async function reroute(
    agentId: string,
    provider: string,
    opening: LaunchContext,
    current: AtWrite,
  ): Promise<void> {
    const route = (row: ResumeJob) => (current() ? rerouted(row, provider, opening) : undefined);
    unsavedRoutes.set(agentId, route);
    await saveRoute(agentId, route);
  }

  let reroutingAgain = false;
  async function rerouteAgain(): Promise<void> {
    if (reroutingAgain) return;
    reroutingAgain = true;
    try {
      for (const [agentId, route] of [...unsavedRoutes]) await saveRoute(agentId, route);
    } catch {
      // All reservations are in one file, so when one save fails the others will most likely fail too. The routes that
      // are still unsaved stay queued for the next call.
    } finally {
      reroutingAgain = false;
    }
  }

  async function verifyHeld(
    checked: ResumeJob,
    facts: Remember,
    current: AtWrite,
  ): Promise<"kept" | "stale"> {
    if (!current()) return "stale";
    if (!verified(checked, facts)) return "kept";
    const applied = await transact<boolean>(checked.agentId, (row) => {
      if (!current() || !row || !isSameJob(row, checked)) return { kind: "leave", result: false };
      const next = verified(row, facts);
      if (!next) return { kind: "leave", result: false };
      return { kind: "save", job: next, result: true };
    });
    if (!applied && !current()) return "stale";
    return "kept";
  }

  async function postpone(
    checked: ResumeJob,
    hold: Hold,
    current: AtWrite,
  ): Promise<"postponed" | "stale"> {
    if (!current()) return "stale";
    return transact<"postponed" | "stale">(checked.agentId, (row) => {
      if (!current()) return { kind: "leave", result: "stale" };
      if (!row || !isSameJob(row, checked) || !row.enabled)
        return { kind: "leave", result: "postponed" };
      return { kind: "save", job: postponed(row, hold), result: "postponed" };
    });
  }

  /**
   * The note must come from the stored row, not from `checked`: a note saved while the agent was being checked would
   * otherwise not be sent.
   */
  async function claim(
    checked: ResumeJob,
    mode: "auto" | "manual",
    facts: Remember,
    guard: AtWrite,
  ): Promise<Claim> {
    const claimId = randomUUID();
    return transact<Claim>(checked.agentId, (current) => {
      const lost: Claim = { result: current?.state === "sending" ? "sending" : "changed" };
      if (!claimEligible(current, checked, mode) || !guard())
        return { kind: "leave", result: lost };
      const next = claimed(current, facts.identity, facts.launch, claimId);
      return {
        kind: "save",
        job: next,
        result: {
          result: "claimed",
          ticket: { prior: current, checked, claimId, launch: next.launch },
        },
      };
    });
  }

  async function finish(ticket: ClaimTicket, end: SendEnd): Promise<void> {
    const action: "restore" | "failed" | "sent" =
      end.kind === "restore" ? "restore" : end.kind === "failed" ? "failed" : "sent";
    await transact(ticket.prior.agentId, (current) => {
      const next = finishClaim(current, ticket, action);
      if (next === undefined) return { kind: "leave", result: undefined };
      if (next === null)
        return { kind: "end", ending: { outcome: "send_failed" }, result: undefined };
      const reopened = action === "restore" ? unsavedRoutes.get(next.agentId)?.(next) : undefined;
      return { kind: "save", job: reopened ?? next, result: undefined };
    });
    const row = ticket.checked;
    if (end.kind === "sent") {
      log(`continued ${row.agentId}${end.trigger === "manual" ? " on request" : ""}`);
      await record(row, { outcome: "continued", title: end.title, trigger: end.trigger });
    } else if (end.kind === "failed") {
      console.error(`[usage-auto-resume] could not continue ${row.agentId}`, String(end.cause));
      await record(row, { outcome: "send_failed", title: end.title, trigger: end.trigger });
    }
  }

  async function setEnabled(
    agentId: string,
    pin: FullPin,
    enabled: boolean,
    account?: Account,
  ): Promise<SetEnabledResult> {
    return transactConfirmed<SetEnabledResult>(agentId, account, (current) => {
      if (pinned(current, pin) !== "pending") return { kind: "leave", result: { changed: false } };
      if (!canSwitch(current!, enabled, now()))
        return { kind: "leave", result: { changed: false, resumeNowOnly: true } };
      log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
      return { kind: "save", job: switched(current!, enabled), result: { changed: true } };
    });
  }

  /** The stop is settled, as after a skip, so that a scan does not reserve it again. */
  async function dismiss(agentId: string, pin: FullPin, account?: Account): Promise<boolean> {
    type Dismissed = { job: ResumeJob; ending: Outcome } | null;
    const dismissed = await transactConfirmed<Dismissed>(agentId, account, (current) => {
      if (pinned(current, pin) !== "pending" || !current!.waitingForYou)
        return { kind: "leave", result: null };
      const ending: Outcome = {
        outcome: "skipped",
        dismissed: true,
        through: laterTime(current!.baseline, now().toISOString()),
      };
      log(`dismissed ${agentId}`);
      return { kind: "end", ending, result: { job: current!, ending } };
    });
    if (!dismissed) return false;
    await record(dismissed.job, dismissed.ending);
    return true;
  }

  async function setAllEnabled(
    enabled: boolean,
    jobs: readonly NamedPin[],
    account?: Account,
  ): Promise<number> {
    let changed = 0;
    for (const { agentId, ...pin } of jobs) {
      try {
        const flipped = await transactConfirmed<boolean>(agentId, account, (current) => {
          if (
            pinned(current, pin) !== "pending" ||
            current!.enabled === enabled ||
            !canSwitch(current!, enabled, now())
          )
            return { kind: "leave", result: false };
          log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
          return { kind: "save", job: switched(current!, enabled), result: true };
        });
        if (flipped) changed += 1;
      } catch (error) {
        if (account && error instanceof AccountDenied) continue;
        throw error;
      }
    }
    return changed;
  }

  async function setNote(
    agentId: string,
    pin: Pick<Pin, "id">,
    note: string,
    account?: Account,
  ): Promise<SetNoteResult> {
    const text = note.trim();
    return transactConfirmed<SetNoteResult>(agentId, account, (current) => {
      const state = pinned(current, { id: pin.id });
      if (state !== "pending") return { kind: "leave", result: { changed: false, reason: state } };
      log(`note ${text ? "updated" : "removed"} for ${agentId}`);
      return { kind: "save", job: noted(current!, text), result: { changed: true } };
    });
  }

  async function reschedule(
    agentId: string,
    pin: FullPin,
    dueAt: string,
    account?: Account,
  ): Promise<RescheduleResult> {
    const target = new Date(dueAt);
    return transactConfirmed<RescheduleResult>(agentId, account, (current) => {
      const state = pinned(current, pin);
      if (state !== "pending") return { kind: "leave", result: { changed: false, reason: state } };
      if (!current) return { kind: "leave", result: { changed: false, reason: "changed" } };
      const at = now();
      if (resumeNowOnly(current, at.getTime()))
        return {
          kind: "leave",
          result: { changed: false, reason: "changed", resumeNowOnly: true },
        };
      const { earliest, earliestMinute, latest } = rescheduleWindow(current.resetAt, at.getTime());
      if (target.getTime() < earliest) {
        return {
          kind: "leave",
          result: {
            changed: false,
            reason: "too-early",
            earliest: new Date(earliestMinute).toISOString(),
          },
        };
      }
      if (target.getTime() > latest) {
        return { kind: "leave", result: { changed: false, reason: "too-late" } };
      }
      const next = target.toISOString();
      log(
        `rescheduled ${agentId} for ${next} (was ${current.dueAt}${current.enabled ? "" : "; turned on"})`,
      );
      return {
        kind: "save",
        job: rescheduled(current, next),
        result: { changed: true, dueAt: next },
      };
    });
  }

  return {
    list: () => store.list(),
    beforePlan: async (agentId, scan) => {
      const row = await store.row(agentId);
      if (scan && scanWaits(row, scan)) return null;
      return { previous: reservationOf(row) };
    },
    plan,
    retire,
    applyListedChoices,
    applyPlannedSettings,
    stopForChoice,
    reroute,
    rerouteAgain,
    verifyHeld,
    postpone,
    claim,
    finish,
    setEnabled,
    dismiss,
    setAllEnabled,
    setNote,
    reschedule,
  };
}
