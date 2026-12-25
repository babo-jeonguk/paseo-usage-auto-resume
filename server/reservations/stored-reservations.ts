import { randomUUID } from "node:crypto";
import type { RescheduleResult, SetNoteResult, Waiting } from "../../shared/rpc";
import { RETRY_DELAYS_MS, rescheduleWindow } from "../../shared/schedule";
import type { Outcome } from "./decisions";
import type { HistoryStore } from "./history";
import {
  claimEligible, claimed, finishClaim, isSameJob, noted, pinned, postponed, replan, replanOverload, rerouted, rescheduled,
  retirement, scanWaits, switched, turnOwns, verified,
  type ClaimTicket, type Pin, type PlannedStop, type Retire, type Stop, type TurnSeen,
} from "./reservation";
import type { AtWrite } from "../session/session-freshness";
import type { LaunchContext } from "../session/session-launch";
import type { ResumeJob } from "./reservation-row";
import type { JobStore } from "./store";

type FullPin = Required<Pin>;
type NamedPin = FullPin & { agentId: string };
type Origin = { kind: "scan" } | { kind: "turn"; seen: TurnSeen };
type Remember = { identity?: string; launch?: ResumeJob["launch"] };
type Hold = Remember & { renewsAt: Date | null; waiting: Waiting; usedUp: boolean; at: Date };
type PlanFacts = { ended: { row: ResumeJob; outcome: Outcome } | null; written: ResumeJob | null };

type Claim =
  | { result: "claimed"; ticket: ClaimTicket }
  | { result: "sending" | "changed" };

type SendEnd =
  | { kind: "restore" }
  | { kind: "sent"; title: string | null; trigger?: "manual" }
  | { kind: "failed"; title: string | null; trigger?: "manual"; cause: unknown };

/** Every stored change to a reservation: matching, writing, logging and history belong here. */
export interface StoredReservations {
  list(): Promise<ResumeJob[]>;
  plan(planned: PlannedStop, kind: "limit" | "overload", origin: Origin, guard: AtWrite, title: string | null): Promise<ResumeJob | null>;
  retire(agentId: string, request: Exclude<Retire, { kind: "turnSent" }>, outcome: Outcome, guard?: AtWrite): Promise<boolean>;
  clearFinished(agentId: string, seen: ResumeJob | null): Promise<void>;
  reroute(agentId: string, provider: string, opening: LaunchContext, current: AtWrite): Promise<void>;
  rerouteAgain(): Promise<void>;
  verifyHeld(checked: ResumeJob, facts: Remember, current: AtWrite): Promise<"kept" | "stale">;
  postpone(checked: ResumeJob, hold: Hold, current: AtWrite): Promise<"postponed" | "stale">;
  claim(checked: ResumeJob, mode: "auto" | "manual", facts: Remember, guard: AtWrite): Promise<Claim>;
  finish(ticket: ClaimTicket, end: SendEnd): Promise<void>;
  setEnabled(agentId: string, pin: FullPin, enabled: boolean): Promise<boolean>;
  setAllEnabled(enabled: boolean, jobs: readonly NamedPin[]): Promise<number>;
  setNote(agentId: string, pin: Pick<Pin, "id">, note: string): Promise<SetNoteResult>;
  reschedule(agentId: string, pin: FullPin, dueAt: string): Promise<RescheduleResult>;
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

  /**
   * Adds how a reservation ended to the history, described by that row; a failed write is logged
   * and never stops a resume.
   */
  async function record(row: Pick<ResumeJob, "agentId" | "provider" | "kind">, outcome: Outcome): Promise<void> {
    const { agentId, provider, kind } = row;
    await history.append({ agentId, provider, ...(kind ? { kind } : {}), outcome: outcome.outcome, reason: outcome.reason, title: outcome.title ?? null, trigger: outcome.trigger })
      .catch((error) => console.error("[usage-auto-resume] could not record history", String(error)));
  }

  /** Runs one decision in a single store write and resolves with its result after the write. */
  async function transact<T>(
    agentId: string,
    decide: (current: ResumeJob | null) => { next: ResumeJob | null | undefined; result: T },
  ): Promise<T> {
    let result!: T;
    await store.update(agentId, (current) => {
      const decided = decide(current);
      result = decided.result;
      return decided.next;
    });
    return result;
  }

  async function plan(
    planned: PlannedStop,
    kind: "limit" | "overload",
    origin: Origin,
    guard: AtWrite,
    title: string | null,
  ): Promise<ResumeJob | null> {
    const outcome = await transact<PlanFacts>(planned.agentId, (current) => {
      if (!guard()) return { next: undefined, result: { ended: null, written: null } };
      const owned = origin.kind === "scan" ? !scanWaits(current, planned.provider) : turnOwns(current, origin.seen);
      if (!owned) return { next: undefined, result: { ended: null, written: null } };
      const schedule = typeof planned.plan === "function" ? planned.plan() : planned.plan;
      if (!schedule) return { next: undefined, result: { ended: null, written: null } };
      const stop: Stop = { ...planned, plan: schedule };
      const next = kind === "overload" ? replanOverload(current, stop, random) : replan(current, stop);
      if (!next) return { next: undefined, result: { ended: null, written: null } };
      // A plan only ends the row it found.
      const ended = next.end && current ? { row: current, outcome: next.end } : null;
      if (ended) log(`${ended.outcome.outcome} ${stop.agentId}: ${ended.outcome.detail}`);
      const job = next.write;
      if (!job) return { next: null, result: { ended, written: null } };
      log(`scheduled ${stop.agentId} (${stop.provider}) for ${job.dueAt}; ${job.kind === "overload" ? `overload retry ${job.overloadStep} of 3` : stop.plan.kind === "retry" ? `retry ${job.retries} of ${RETRY_DELAYS_MS.length}` : `reset ${job.resetAt ?? "unknown"}`}`);
      return { next: job, result: { ended, written: job } };
    });
    // Recorded outside the update so the job file is never held waiting on the history file.
    if (outcome.ended) await record(outcome.ended.row, { ...outcome.ended.outcome, title });
    return outcome.written;
  }

  /**
   * Applies a stored reservation change when it matches the current row, then logs and records why.
   * A removal reports its outcome; a quietly cleared sent record is not recorded. A continue still
   * being sent keeps its claim. Returns whether a matching job was removed; one that changed
   * meanwhile is left alone, or only cleared, and nothing is recorded.
   */
  async function retire(
    agentId: string,
    request: Exclude<Retire, { kind: "turnSent" }>,
    outcome: Outcome,
    guard?: AtWrite,
  ): Promise<boolean> {
    const removed = await transact<ResumeJob | null>(agentId, (current) => {
      if (guard && !guard()) return { next: undefined, result: null };
      const r = retirement(current, request);
      if (r === "removed") return { next: null, result: current };
      return { next: r === "cleared" ? null : undefined, result: null };
    });
    if (!removed) return false;
    log(outcome.outcome === "interrupted" ? `dropped interrupted continue for ${agentId}` : `${outcome.outcome} ${agentId}: ${outcome.detail}`);
    await record(removed, outcome);
    return true;
  }

  /** Clears a finished turn's or an archive's sent record quietly. */
  async function clearFinished(agentId: string, seen: ResumeJob | null): Promise<void> {
    await transact(agentId, (current) => ({
      next: retirement(current, { kind: "turnSent", seen }) === "cleared" ? null : undefined,
      result: undefined,
    }));
  }

  /** Each agent's latest opened route until its save succeeds. A route whose session is no longer current changes nothing. */
  const unsavedRoutes = new Map<string, (row: ResumeJob) => ResumeJob | undefined>();
  async function saveRoute(agentId: string, route: (row: ResumeJob) => ResumeJob | undefined): Promise<void> {
    await transact(agentId, (row) => ({ next: row ? route(row) : undefined, result: undefined }));
    if (unsavedRoutes.get(agentId) === route) unsavedRoutes.delete(agentId);
  }

  /**
   * Saves the route of an agent's newly opened session with its reservation, in any state, while
   * that session is current. One that could not be saved is kept for `rerouteAgain` and for a claim
   * given back before it.
   */
  async function reroute(agentId: string, provider: string, opening: LaunchContext, current: AtWrite): Promise<void> {
    const route = (row: ResumeJob) => current() ? rerouted(row, provider, opening) : undefined;
    unsavedRoutes.set(agentId, route);
    await saveRoute(agentId, route);
  }

  let reroutingAgain = false;
  /** Tries once more, never rejecting, to save the routes that failed to be; the first failure was reported. */
  async function rerouteAgain(): Promise<void> {
    if (reroutingAgain) return;
    reroutingAgain = true;
    try {
      for (const [agentId, route] of [...unsavedRoutes]) await saveRoute(agentId, route);
    } catch {
      // They share one file, so the rest would fail too; the next call tries them all.
    } finally { reroutingAgain = false; }
  }

  /**
   * Saves what a held check newly verified while the row is unchanged, keeping its time and
   * switch. Stale when the session was invalidated while the write was queued.
   */
  async function verifyHeld(checked: ResumeJob, facts: Remember, current: AtWrite): Promise<"kept" | "stale"> {
    if (!current()) return "stale";
    if (!verified(checked, facts)) return "kept";
    const applied = await transact<boolean>(checked.agentId, (row) => {
      if (!current() || !row || !isSameJob(row, checked)) return { next: undefined, result: false };
      const next = verified(row, facts);
      if (!next) return { next: undefined, result: false };
      return { next, result: true };
    });
    if (!applied && !current()) return "stale";
    return "kept";
  }

  /**
   * A used-up window, or a stated reset still ahead, moves a due job to when it renews; unverified
   * auth or usage moves it to the next check. Stale when the observed session was invalidated.
   */
  async function postpone(checked: ResumeJob, hold: Hold, current: AtWrite): Promise<"postponed" | "stale"> {
    if (!current()) return "stale";
    return transact<"postponed" | "stale">(checked.agentId, (row) => {
      if (!current()) return { next: undefined, result: "stale" };
      return {
        next: row && isSameJob(row, checked) && row.enabled ? postponed(row, hold) : undefined,
        result: "postponed",
      };
    });
  }

  /**
   * Claims a checked row for one send, or reports why it lost: a row being sent answers `sending`,
   * any other row `changed`. The note comes from the claimed row rather than the checked snapshot:
   * one saved while the agent was being checked must go with it, and `isSameJob` ignores notes so
   * that saving one never fails a claim.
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
      if (!claimEligible(current, checked, mode) || !guard()) return { next: undefined, result: lost };
      const next = claimed(current, facts.identity, facts.launch, claimId);
      return { next, result: { result: "claimed", ticket: { prior: current, checked, claimId, launch: next.launch } } };
    });
  }

  /**
   * Finishes a claim only while the stored row is still its send: `restore` returns the exact
   * prior row but for the route of a session really opened since, saved or not, `failed` removes
   * it, and `sent` marks it sent; any other row is left alone. The sent record stays until the
   * agent's next turn ends, which clears it without a report, and the note went with the continue.
   * A sent or failed attempt still logs and records its own result.
   */
  async function finish(ticket: ClaimTicket, end: SendEnd): Promise<void> {
    const action: "restore" | "failed" | "sent" =
      end.kind === "restore" ? "restore" : end.kind === "failed" ? "failed" : "sent";
    await transact(ticket.prior.agentId, (current) => {
      const next = finishClaim(current, ticket, action);
      const reopened = next && action === "restore" ? unsavedRoutes.get(next.agentId)?.(next) : undefined;
      return { next: reopened ?? next, result: undefined };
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

  /** Turns one pending job on or off, for the reservation and time the screen showed. */
  async function setEnabled(agentId: string, pin: FullPin, enabled: boolean): Promise<boolean> {
    return transact<boolean>(agentId, (current) => {
      if (pinned(current, pin) !== "pending") return { next: undefined, result: false };
      log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
      return { next: switched(current!, enabled), result: true };
    });
  }

  /**
   * Turns the jobs the screen showed on or off and counts the ones that flipped. Jobs scheduled
   * after the screen loaded are not in `jobs`, and one being sent is no longer pending.
   */
  async function setAllEnabled(enabled: boolean, jobs: readonly NamedPin[]): Promise<number> {
    let changed = 0;
    for (const { agentId, ...pin } of jobs) {
      const flipped = await transact<boolean>(agentId, (current) => {
        if (pinned(current, pin) !== "pending" || current!.enabled === enabled) return { next: undefined, result: false };
        log(`${enabled ? "turned on" : "turned off"} ${agentId}`);
        return { next: switched(current!, enabled), result: true };
      });
      if (flipped) changed += 1;
    }
    return changed;
  }

  /**
   * Saves or, when blank, removes the note sent with one pending job's continue. Its time and
   * switch stay as they are. The note is for the reservation, not its time, so the pin is the
   * reservation alone: one moved since the screen showed it still takes it. The log never has the text.
   */
  async function setNote(agentId: string, pin: Pick<Pin, "id">, note: string): Promise<SetNoteResult> {
    const text = note.trim();
    return transact<SetNoteResult>(agentId, (current) => {
      const state = pinned(current, { id: pin.id });
      if (state !== "pending") return { next: undefined, result: { changed: false, reason: state } };
      log(`note ${text ? "updated" : "removed"} for ${agentId}`);
      return { next: noted(current!, text), result: { changed: true } };
    });
  }

  /**
   * Moves one pending job to `dueAt` and turns it on, like changing an alarm's time, for the
   * reservation and time the screen showed.
   */
  async function reschedule(agentId: string, pin: FullPin, dueAt: string): Promise<RescheduleResult> {
    const at = now();
    const target = new Date(dueAt);
    return transact<RescheduleResult>(agentId, (current) => {
      const state = pinned(current, pin);
      if (state !== "pending") return { next: undefined, result: { changed: false, reason: state } };
      if (!current) return { next: undefined, result: { changed: false, reason: "changed" } };
      const { earliest, earliestMinute, latest } = rescheduleWindow(current.resetAt, at.getTime());
      if (target.getTime() < earliest) {
        return { next: undefined, result: { changed: false, reason: "too-early", earliest: new Date(earliestMinute).toISOString() } };
      }
      if (target.getTime() > latest) {
        return { next: undefined, result: { changed: false, reason: "too-late" } };
      }
      const next = target.toISOString();
      log(`rescheduled ${agentId} for ${next} (was ${current.dueAt}${current.enabled ? "" : "; turned on"})`);
      return { next: rescheduled(current, next), result: { changed: true, dueAt: next } };
    });
  }

  return {
    list: () => store.list(),
    plan,
    retire,
    clearFinished,
    reroute,
    rerouteAgain,
    verifyHeld,
    postpone,
    claim,
    finish,
    setEnabled,
    setAllEnabled,
    setNote,
    reschedule,
  };
}
