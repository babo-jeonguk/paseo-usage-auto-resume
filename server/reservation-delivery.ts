import type { ResumeNowResult, Waiting } from "../shared/rpc";
import { isProviderOn, type ProviderSettings, type ResumeSettings, type TrustedGateways, type UsageSource } from "../shared/settings";
import { ACCOUNT_CHANGED, agentGate, API_ROUTE, backgroundOff, canceled, CLI_CHANGED, NEW_MESSAGE, providerOff, subagentCanceled, type Cancellation } from "./decisions";
import { isConnectionClosed } from "./connection";
import { continuePrompt } from "./continue-prompt";
import type { GatewayTrust, ProviderTrust } from "./gateway-trust";
import type { GatewayContext } from "./native-check";
import { titleOf, type AgentTimelineEntry, type PaseoAgent, type ResumerApi } from "./paseo-types";
import { cliFor } from "./provider-config";
import { autoDelay, onGateway, unknownCheck, usageHold, type SubscriptionCheck } from "./quota";
import { agentOrThrow, paseoResumeReads } from "./resume-reads";
import type { AssessedRoute, AtWrite, SessionFreshness, SessionRoute } from "./session-freshness";
import type { StoredReservations } from "./stored-reservations";
import type { ResumeJob } from "./reservation-row";
import { isSubagent } from "./subagent";

type Mode = "auto" | "manual";

type AutoResult = ResumeNowResult | { result: "skipped" } | { result: "postponed" };

type InspectSubscription = (
  api: ResumerApi,
  agent: PaseoAgent,
  source: UsageSource,
  at: Date,
  route: SessionRoute,
  mode?: "identity" | "usage",
  trustedGateways?: TrustedGateways,
  gatewayContext?: GatewayContext,
) => Promise<SubscriptionCheck>;

type UsageDecision =
  | { kind: "go" }
  | { kind: "cancel"; outcome: Cancellation }
  | { kind: "keep"; answer: { result: "used_up"; until: string | null } | { result: "unverified"; waiting: Waiting } }
  | { kind: "postpone"; renewsAt: Date | null; waiting: Waiting; usedUp: boolean };

interface ReservationDelivery {
  attempt(job: ResumeJob, api: ResumerApi, at: Date, mode: "auto"): Promise<AutoResult>;
  attempt(job: ResumeJob, api: ResumerApi, at: Date, mode: "manual"): Promise<ResumeNowResult>;
}

// The account and usage decision, kept separate from the reads that feed it.

/**
 * A changed CLI or API billing cancels, and so does a route or account other than the one the
 * reservation is bound to. Trust removed from its gateway is API billing, wherever the route is now.
 */
function routeCancellation(job: ResumeJob, check: SubscriptionCheck, trust: ProviderTrust): Cancellation | null {
  if (check.cliChanged) return CLI_CHANGED;
  if (check.auth === "api" || trust.removedAtRead(job)) return API_ROUTE;
  const route = check.gateway ?? check.identity;
  return job.identity && route && job.identity !== route ? ACCOUNT_CHANGED : null;
}

/**
 * Whether a gateway check does not show the route the reservation's stop was bound to: the session
 * does not prove it, or the stop itself never verified one. Such a check holds the reservation and
 * is not saved on it, so a gateway seen later is never taken for the original route.
 */
const unprovenGateway = (job: ResumeJob, check: SubscriptionCheck): boolean =>
  onGateway(check) && (!job.identity || check.identity !== job.identity);

/**
 * The account and usage check: a changed CLI or API billing cancels ahead of a changed account, which cancels
 * ahead of any usage hold. Resume now keeps a held reservation and reports why; the tick
 * postpones it to when it renews or can be checked again.
 */
function decideUsage(job: ResumeJob, mode: Mode, at: Date, check: SubscriptionCheck, trust: ProviderTrust): UsageDecision {
  const outcome = routeCancellation(job, check, trust);
  if (outcome) return { kind: "cancel", outcome };
  // A pinned identity that the check cannot confirm cannot authorize a ready continue.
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
 * Whether the user sent a prompt after `since`, by the rows Paseo recorded as prompts were
 * submitted. Paseo 0.19.0 and 0.19.1 save that row before the agent record, so a crash can leave
 * `lastUserMessageAt` at the previous prompt. Only rows that carry the client's message ID count:
 * a row Paseo rebuilt from the provider's history after a restart has none, and is stamped with
 * the time of the rebuild. `since` is when the plugin saw a stop, on the daemon host's clock like
 * the rows. Paseo sets `lastUserMessageAt` and stamps the row separately (0.18 sets the message
 * time first, 0.19 stamps the row first), so the two are never compared with each other.
 */
function promptRecordedAfter(timeline: readonly AgentTimelineEntry[], since: string): boolean {
  const after = Date.parse(since);
  return timeline.some(({ item, timestamp }) => item.type === "user_message" && !!item.clientMessageId && Date.parse(timestamp) > after);
}

export function createReservationDelivery(deps: {
  rows: StoredReservations;
  sessions: SessionFreshness;
  trust: GatewayTrust;
  readResumeSettings: () => Promise<ResumeSettings | null>;
  inspect: InspectSubscription;
  isBackground: (api: ResumerApi, agent: PaseoAgent) => Promise<boolean>;
}): ReservationDelivery {
  const { rows, sessions, trust, readResumeSettings, inspect, isBackground } = deps;
  /** The settings where a failed read must not end the attempt: it counts as unreadable, which allows nothing. */
  const readSettingsOrUnreadable = async (): Promise<ProviderSettings | null> => {
    try { return await trust.read(); }
    catch { trust.observe(null); return null; }
  };
  /** The Labs overload switch; null while it cannot be read. */
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  /**
   * The session a check verified the reservation's account with. A token rotated for the same
   * account is saved with it, so a restart that only has the new token still recognizes it. A
   * route that came into doubt since verifies nothing.
   */
  const verifiedFacts = (job: ResumeJob, check: SubscriptionCheck, session: AssessedRoute) =>
    check.identity && !unprovenGateway(job, check) && session.holds() ? { identity: check.identity, launch: session.launch } : {};

  /**
   * One delivery attempt: the due-time checks of the table in docs/behavior.md, then the claim
   * and the send. Resume now differs where the table says. Only the tick skips or postpones, so
   * each mode gets its own result type.
   */
  function attempt(job: ResumeJob, api: ResumerApi, at: Date, mode: "auto"): Promise<AutoResult>;
  function attempt(job: ResumeJob, api: ResumerApi, at: Date, mode: "manual"): Promise<ResumeNowResult>;
  async function attempt(job: ResumeJob, api: ResumerApi, at: Date, mode: Mode): Promise<AutoResult> {
    const manual = mode === "manual";
    // Its results say Resume now caused them; the tick's carry no trigger.
    const trigger = manual ? "manual" : undefined;
    const stale = (): AutoResult => ({ result: "changed" });
    const cancel = async (outcome: Cancellation, guard?: AtWrite): Promise<AutoResult> => {
      const removed = await rows.retire(job.agentId, { kind: "checked", checked: job }, { ...outcome, trigger }, guard);
      return removed ? { result: "canceled", reason: outcome.reason } : stale();
    };
    // Only an overload reservation reads Labs: it waits while the switch is unreadable, cancels
    // while it is off, and goes otherwise.
    const labsGate = async (title: string | null): Promise<AutoResult | null> => {
      if (job.kind !== "overload") return null;
      const on = await overloadRetry();
      if (on === null) return { result: "unavailable" };
      if (on === false) return cancel({ ...canceled("overload_off", "overload retry turned off"), title });
      return null;
    };
    // Unreadable settings wait, a provider turned off cancels, and otherwise the settings go on
    // for the checks that need them.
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
      // A subagent is the parent's to resume: a reservation made before this check ends here, ahead
      // of the background switch and every other check, like an agent that is gone. Step 2 precedes
      // the agent's state: the stored flag decides on its own, even when the agent is gone; a live
      // background read happens only when the switch is off and the agent exists, and a row written
      // before the switch existed reads the agent when it still exists.
      if (agent && isSubagent(agent)) return cancel({ ...subagentCanceled(), title });
      if (!settings.resumeBackground) {
        if (job.background === true) return cancel({ ...backgroundOff(), title });
        if (agent && (await isBackground(api, agent))) return cancel({ ...backgroundOff(), title });
      }
      const gate = agentGate(job, agent, mode, source);
      if (gate && typeof gate === "object") return cancel({ ...gate, title });
      // A turn holds the continue without reading usage; the tick tries again after it.
      if (gate === "wait") return { result: "busy" };
      if (gate === "skip") {
        // Switching it back on just now keeps it; the next tick sends it.
        const removed = await rows.retire(job.agentId, { kind: "checkedSkip", checked: job }, { outcome: "skipped", detail: "turned off in Auto Resume" });
        return removed ? { result: "skipped" } : stale();
      }
      // agentGate returned null, which it only does for an agent it found.
      return agent!;
    };

    // First pass: the switches before the agent, then the live agent before any account read.
    const labs = await labsGate(null);
    if (labs) return labs;
    const first = await providerGate(null);
    if ("result" in first) return first;
    const { settings } = first;
    // The CLI behind the job's provider: a provider whose CLI no longer resumes its agents cancels.
    const source = cliFor((await api.config.get()).config, job.provider);
    if (!source) return cancel(canceled("unsupported_cli", `${job.provider} no longer runs Claude, Codex, Antigravity, or OpenCode`));
    if (job.cli && job.cli !== source) return cancel(CLI_CHANGED);
    const observation = sessions.begin(job.agentId);
    const preAgent = agentOrThrow(await paseoResumeReads(api).agent(job.agentId));
    observation.bindFirst(preAgent);
    const title = preAgent && titleOf(preAgent);
    const agent = await liveCheck(preAgent, settings, source, title);
    if ("result" in agent) return agent;
    if (!observation.current()) return stale();
    // Early inspection-derived results must not outlive a runtime session replacement either.
    const earlySessionValid = () => observation.beforeEarlyResult(job.provider, () => paseoResumeReads(api).agent(job.agentId));
    const session = await observation.settledRoute(job.provider, job, source);
    if (!observation.current()) return stale();
    const check = await inspect(api, agent, source, at, session, undefined, settings.trustedGateways,
      { for: "delivery", identity: job.identity, holds: () => first.unchanged() && session.holds() });
    if (!observation.current()) return stale();
    // An attempt that may no longer send: its unchanged pending row is canceled when its gateway's
    // trust is gone, and otherwise, or while the settings cannot be read, left as it is.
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
      // Blocked, it keeps its time and switch, but the account and the session that verified it are still saved.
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
    // Once usage lets the continue go, and before the second reading below, so a provider switched
    // during this read is still seen: the prompts the timeline recorded stand in for a message time
    // the agent record lost. On Paseo 0.18 and earlier, reading the timeline loads a closed agent,
    // which the continue would reopen anyway. One that cannot be read leaves the agent's message
    // time to decide.
    if (job.stoppedAt && promptRecordedAfter(await paseoResumeReads(api).tail(job.agentId), job.stoppedAt)) {
      return cancel({ ...NEW_MESSAGE, title });
    }
    // The usage lookup takes seconds, and Paseo's send unarchives an agent, clears its permission
    // requests and replaces a running turn, so the agent and the switches are read once more just
    // before the claim. The agent is read first, then the provider settings and the workspace's
    // background flag, and Labs last, so a switch turned off during any of them is seen.
    const latestAgent = agentOrThrow(await paseoResumeReads(api).agent(job.agentId));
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
      const latest = await inspect(api, rechecked, source, at, session, "identity", latestRead.settings.trustedGateways);
      if (!observation.current()) return stale();
      // That check takes seconds too, so whatever it found is decided with the trust there is now.
      // Trust that changed without losing this gateway, even back again, leaves the reservation for
      // the next attempt.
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
    // The one permission to send, read in the claim's write and again right before the send: the
    // session, the evidence its route rests on, and its gateway's trust are all as they were checked.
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
      // The session was replaced, its route came into doubt, or a gateway's trust changed or could not
      // be read, since the claim: restore the exact pending row only while it is still this claim, never a newer or
      // replaced row.
      await rows.finish(ticket, { kind: "restore" });
      return withdraw(latestTitle);
    }
    try {
      // A turn that starts after the last check is steered, not replaced, where the provider can.
      await api.agents.ref(job.agentId).send(continuePrompt({ custom, note, kind: job.kind }), { activeTurnBehavior: "steer" });
    } catch (error) {
      // A send cut by the daemon closing may already have gone, and its claim is what the next
      // start's recover() drops as interrupted. Only a real send failure is reported as one.
      if (isConnectionClosed(error)) throw error;
      await rows.finish(ticket, { kind: "failed", title: latestTitle, trigger, cause: error });
      return { result: "send_failed" };
    }
    await rows.finish(ticket, { kind: "sent", title: latestTitle, trigger });
    return { result: "sent" };
  }

  return { attempt };
}
