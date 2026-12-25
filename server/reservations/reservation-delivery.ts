import type { ResumeNowResult, Waiting } from "../../shared/rpc";
import { isProviderOn, type ProviderSettings, type ResumeSettings, type UsageSource } from "../../shared/settings";
import type { SubscriptionReader } from "../accounts/account-request";
import { ACCOUNT_CHANGED, agentGate, API_ROUTE, backgroundOff, canceled, CLI_CHANGED, NEW_MESSAGE, providerOff, subagentCanceled, type Cancellation } from "./decisions";
import { continuePrompt } from "./continue-prompt";
import type { GatewayTrust, ProviderTrust } from "../accounts/gateway-trust";
import type { AgentRead, Paseo } from "../paseo/paseo";
import { titleOf, type AgentTimelineEntry, type PaseoAgent } from "../paseo/paseo-types";
import { cliFor } from "../accounts/provider-config";
import { autoDelay, onGateway, unknownCheck, usageHold, type SubscriptionCheck } from "../accounts/quota";
import type { AssessedRoute, AtWrite, SessionFreshness } from "../session/session-freshness";
import type { StoredReservations } from "./stored-reservations";
import type { ResumeJob } from "./reservation-row";
import { isSubagent } from "../paseo/subagent";

type Mode = "auto" | "manual";

type AutoResult = ResumeNowResult | { result: "skipped" } | { result: "postponed" };

type UsageDecision =
  | { kind: "go" }
  | { kind: "cancel"; outcome: Cancellation }
  | { kind: "keep"; answer: { result: "used_up"; until: string | null } | { result: "unverified"; waiting: Waiting } }
  | { kind: "postpone"; renewsAt: Date | null; waiting: Waiting; usedUp: boolean };

interface ReservationDelivery {
  attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: "auto"): Promise<AutoResult>;
  attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: "manual"): Promise<ResumeNowResult>;
}

function routeCancellation(job: ResumeJob, check: SubscriptionCheck, trust: ProviderTrust): Cancellation | null {
  if (check.cliChanged) return CLI_CHANGED;
  if (check.auth === "api" || trust.removedAtRead(job)) return API_ROUTE;
  const route = check.gateway ?? check.identity;
  return job.identity && route && job.identity !== route ? ACCOUNT_CHANGED : null;
}

/**
 * A gateway the stop never verified, or the session does not prove, only holds the reservation and is not saved on it:
 * it may not be the original route.
 */
const unprovenGateway = (job: ResumeJob, check: SubscriptionCheck): boolean =>
  onGateway(check) && (!job.identity || check.identity !== job.identity);

function decideUsage(job: ResumeJob, mode: Mode, at: Date, check: SubscriptionCheck, trust: ProviderTrust): UsageDecision {
  const outcome = routeCancellation(job, check, trust);
  if (outcome) return { kind: "cancel", outcome };
  const effective: SubscriptionCheck = unprovenGateway(job, check) ? unknownCheck()
    : job.identity && check.auth === "subscription" && check.status === "ready" && !check.identity
    ? { ...check, status: "unknown" }
    : check;
  if (mode === "manual") {
    // Only the account's own usage holds a continue the user asked for; the notice may be outdated.
    const hold = usageHold(effective, at);
    if (hold.kind === "used_up") return { kind: "keep", answer: { result: "used_up", until: hold.renews?.toISOString() ?? null } };
    if (hold.kind === "unverified") return { kind: "keep", answer: { result: "unverified", waiting: hold.waiting } };
    return { kind: "go" };
  }
  const delay = autoDelay(effective, at, job.resetAt);
  if (delay.kind === "continue") return { kind: "go" };
  return { kind: "postpone", renewsAt: delay.renewsAt, waiting: delay.waiting, usedUp: delay.usedUp };
}

/**
 * After a crash of Paseo 0.19.0 or 0.19.1, `lastUserMessageAt` can be older than the last prompt's row. A row rebuilt
 * from the provider's history has no client message ID and is stamped at the rebuild. `since` and the rows share the
 * daemon host's clock; Paseo sets `lastUserMessageAt` apart from the row, so the two are never compared.
 */
function promptRecordedAfter(timeline: readonly AgentTimelineEntry[], since: string): boolean {
  const after = Date.parse(since);
  return timeline.some(({ item, timestamp }) => item.type === "user_message" && !!item.clientMessageId && Date.parse(timestamp) > after);
}

function agentOrThrow(read: AgentRead): PaseoAgent | null {
  if (read.kind === "unreadable") throw read.cause;
  return read.agent;
}

export function createReservationDelivery(deps: {
  rows: StoredReservations;
  sessions: SessionFreshness;
  trust: GatewayTrust;
  readResumeSettings: () => Promise<ResumeSettings | null>;
  readSubscription: SubscriptionReader;
}): ReservationDelivery {
  const { rows, sessions, trust, readResumeSettings, readSubscription } = deps;
  /** The settings where a failed read must not end the attempt: it counts as unreadable, which allows nothing. */
  const readSettingsOrUnreadable = async (): Promise<ProviderSettings | null> => {
    try { return await trust.read(); }
    catch { trust.observe(null); return null; }
  };
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  /**
   * What to save of a check. The session goes with the account: after a token rotation, a restart only has the new
   * token.
   */
  const verifiedFacts = (job: ResumeJob, check: SubscriptionCheck, session: AssessedRoute) =>
    check.identity && !unprovenGateway(job, check) && session.holds() ? { identity: check.identity, launch: session.launch } : {};

  /** The order of the checks is a contract: docs/behavior.md, "At the due time". */
  function attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: "auto"): Promise<AutoResult>;
  function attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: "manual"): Promise<ResumeNowResult>;
  async function attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: Mode): Promise<AutoResult> {
    const manual = mode === "manual";
    const trigger = manual ? "manual" : undefined;
    const stale = (): AutoResult => ({ result: "changed" });
    const cancel = async (outcome: Cancellation, guard?: AtWrite): Promise<AutoResult> => {
      const removed = await rows.retire(job.agentId, { kind: "checked", checked: job }, { ...outcome, trigger }, guard);
      return removed ? { result: "canceled", reason: outcome.reason } : stale();
    };
    const labsGate = async (title: string | null): Promise<AutoResult | null> => {
      if (job.kind !== "overload") return null;
      const on = await overloadRetry();
      if (on === null) return { result: "unavailable" };
      if (on === false) return cancel({ ...canceled("overload_off", "overload retry turned off"), title });
      return null;
    };
    const providerGate = async (title: string | null): Promise<ProviderTrust | AutoResult> => {
      const read = await trust.read(job.provider);
      if (!read) return { result: "unavailable" };
      if (!isProviderOn(job.provider, read.settings)) return cancel({ ...providerOff(job.provider), title });
      return read;
    };
    const liveCheck = async (
      agent: PaseoAgent | null,
      settings: ProviderSettings,
      source: UsageSource,
      title: string | null,
    ): Promise<AutoResult | PaseoAgent> => {
      if (agent && isSubagent(agent)) return cancel({ ...subagentCanceled(), title });
      if (!settings.resumeBackground) {
        if (job.background === true) return cancel({ ...backgroundOff(), title });
        if (agent && (await paseo.isBackground(agent))) return cancel({ ...backgroundOff(), title });
      }
      const gate = agentGate(job, agent, mode, source);
      if (gate && typeof gate === "object") return cancel({ ...gate, title });
      if (gate === "wait") return { result: "busy" };
      if (gate === "skip") {
        const removed = await rows.retire(job.agentId, { kind: "checkedSkip", checked: job }, { outcome: "skipped", detail: "turned off in Auto Resume" });
        return removed ? { result: "skipped" } : stale();
      }
      // agentGate returned null, which it only does for an agent it found.
      return agent!;
    };

    const labs = await labsGate(null);
    if (labs) return labs;
    const first = await providerGate(null);
    if ("result" in first) return first;
    const { settings } = first;
    const source = cliFor((await paseo.configuration()).config, job.provider);
    if (!source) return cancel(canceled("unsupported_cli", `${job.provider} no longer runs Claude, Codex, Antigravity, or OpenCode`));
    if (job.cli && job.cli !== source) return cancel(CLI_CHANGED);
    const observation = sessions.begin(job.agentId);
    const preAgent = agentOrThrow(await paseo.agent(job.agentId));
    observation.bindFirst(preAgent);
    const title = preAgent && titleOf(preAgent);
    const agent = await liveCheck(preAgent, settings, source, title);
    if ("result" in agent) return agent;
    if (!observation.current()) return stale();
    // A cancellation or hold these checks found must not be applied once the session was replaced.
    const earlySessionValid = () => observation.beforeEarlyResult(job.provider, () => paseo.agent(job.agentId));
    const session = await observation.settledRoute(job.provider, job, source);
    if (!observation.current()) return stale();
    const check = await readSubscription({
      paseo, agent, source, at, session, trustedGateways: settings.trustedGateways,
      gatewayContext: { for: "delivery", identity: job.identity, holds: () => first.unchanged() && session.holds() },
    });
    if (!observation.current()) return stale();
    // An attempt that may no longer send leaves its row, unless its gateway's trust is known to be gone and the row
    // unchanged.
    const withdraw = async (title: string | null): Promise<AutoResult> => {
      if (!job.gatewayUrl || !(await readSettingsOrUnreadable())) return stale();
      // Asked of the latest settings again inside the write, so trust given back by then keeps the row.
      const removed = () => trust.removedNow(job);
      return removed() ? cancel({ ...API_ROUTE, title }, () => observation.current() && removed()) : stale();
    };
    // Cancels for what a check found, unless trust changed before the write: only its removal counts then.
    const cancelChecked = async (outcome: Cancellation, trustHolds: AtWrite): Promise<AutoResult> => {
      const answer = await cancel(outcome, () => observation.current() && trustHolds());
      return answer.result === "changed" ? withdraw(outcome.title ?? null) : answer;
    };
    // What the check says of a gateway, or of leaving one, counts only with the trust it began with.
    // A changed CLI is decided without it.
    const checkHolds = () => !!check.cliChanged || first.use(check, job) === "current";
    const usage = decideUsage(job, mode, at, check, first);
    if ((usage.kind !== "go" || !checkHolds()) && !(await earlySessionValid())) return stale();
    if (!checkHolds()) return withdraw(title);
    const holdable = () => observation.current() && checkHolds();
    if (usage.kind === "cancel") {
      return cancelChecked({ ...usage.outcome, title }, first.unchanged);
    }
    if (usage.kind === "keep") {
      const held = await rows.verifyHeld(job, verifiedFacts(job, check, session), holdable);
      if (held === "stale") return withdraw(title);
      return usage.answer;
    }
    if (usage.kind === "postpone") {
      const held = await rows.postpone(job, {
        renewsAt: usage.renewsAt, waiting: usage.waiting, at, usedUp: usage.usedUp, ...verifiedFacts(job, check, session),
      }, holdable);
      if (held === "stale") return withdraw(title);
      return { result: "postponed" };
    }
    // Before the second reading below, so a provider switched during this read is still seen, and only once usage lets
    // the continue go: on Paseo 0.18 and earlier, reading the timeline loads a closed agent, which the continue reopens
    // anyway.
    if (job.stoppedAt && promptRecordedAfter(await paseo.tail(job.agentId), job.stoppedAt)) {
      return cancel({ ...NEW_MESSAGE, title });
    }
    // The usage lookup took seconds, and Paseo's send unarchives an agent, clears its permission requests and can
    // replace a running turn, so the agent and the switches are read again: the agent first, then the provider settings
    // and the background flag, and Labs last, so a switch turned off during any of these reads is seen.
    const latestAgent = agentOrThrow(await paseo.agent(job.agentId));
    const latestTitle = (latestAgent && titleOf(latestAgent)) ?? title;
    const latestRead = await providerGate(latestTitle);
    if ("result" in latestRead) return latestRead;
    const rechecked = await liveCheck(latestAgent, latestRead.settings, source, latestTitle);
    if ("result" in rechecked) return rechecked;
    const latestLabs = await labsGate(latestTitle);
    if (latestLabs) return latestLabs;
    // A gateway's trust and route can change without a session event, so both are checked against the
    // settings just read.
    if (onGateway(check)) {
      const latest = await readSubscription({ paseo, agent: rechecked, source, at, session, mode: "identity", trustedGateways: latestRead.settings.trustedGateways });
      if (!observation.current()) return stale();
      // That check takes seconds too, so what it found is decided with the trust there is now. Trust that changed
      // without losing this gateway, even back again, leaves the reservation for the next attempt.
      const confirmed = await providerGate(latestTitle);
      if ("result" in confirmed) return confirmed;
      if (!latestRead.unchanged() && !confirmed.removedAtRead(job)) return withdraw(latestTitle);
      const outcome = routeCancellation(job, latest, confirmed);
      if (outcome) {
        if (!(await earlySessionValid())) return stale();
        // The agent read takes time as well: an outcome decided with older trust is not applied.
        if (!confirmed.unchanged()) return withdraw(latestTitle);
        return cancelChecked({ ...outcome, title: latestTitle }, confirmed.unchanged);
      }
      if (latest.identity !== job.identity) return manual ? { result: "unverified", waiting: "auth" } : { result: "postponed" };
    }
    // The one permission to send, asked inside the claim's write and again right before the send.
    const sameSession = observation.against(latestAgent);
    const authorized = () => sameSession() && session.holds() && latestRead.use(check) === "current";
    // Claim before sending so a crash mid-send, or a tick and Resume now at once, never delivers
    // a second continue. The current row decides: the job may have been turned off while the
    // agent was being checked, which only stops the tick.
    const claim = await rows.claim(job, mode, verifiedFacts(job, check, session), authorized);
    if (claim.result === "changed") return withdraw(latestTitle);
    if (claim.result !== "claimed") return { result: claim.result };
    const { ticket } = claim;
    const note = ticket.prior.note;
    // Read once claimed, so a prompt saved while the agent was being checked is the one sent. A
    // failure here must not leave the claim behind, so it falls back to the built-in prompt.
    const custom = (await readResumeSettings())?.continuePrompt ?? null;
    // Read last, so trust removed while the claim was written or the prompt read is seen. A read that
    // could not settle what is trusted allows nothing, even if no change to this provider was seen.
    const trustSettled = !onGateway(check) || !!(await readSettingsOrUnreadable());
    if (!trustSettled || !authorized()) {
      // Gives back the exact row, and only while it is still this claim, never a newer or replaced one.
      await rows.finish(ticket, { kind: "restore" });
      return withdraw(latestTitle);
    }
    // A send cut by the daemon closing rejects here and keeps its claim, which the next start's
    // recover() drops as interrupted: the continue may already have gone.
    const send = await paseo.sendContinue(job.agentId, continuePrompt({ custom, note, kind: job.kind }));
    if (!send.sent) {
      await rows.finish(ticket, { kind: "failed", title: latestTitle, trigger, cause: send.cause });
      return { result: "send_failed" };
    }
    await rows.finish(ticket, { kind: "sent", title: latestTitle, trigger });
    return { result: "sent" };
  }

  return { attempt };
}
