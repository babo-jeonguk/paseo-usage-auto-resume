import type { ResumeNowResult, Waiting } from "../../shared/rpc";
import {
  isProviderOn,
  providerChoice,
  type ProviderSettings,
  type ResumeSettings,
  type UsageSource,
} from "../../shared/settings";
import {
  accountChange,
  readDeliveryUsage,
  type AccountRequest,
  type SubscriptionReader,
} from "../accounts/account-request";
import {
  ACCOUNT_CHANGED,
  agentGate,
  API_ROUTE,
  backgroundOff,
  canceled,
  CLI_CHANGED,
  laterTime,
  NEW_MESSAGE,
  providerOff,
  subagentCanceled,
  type Cancellation,
} from "./decisions";
import { continuePrompt } from "./continue-prompt";
import type { GatewayTrust, ProviderTrust } from "../accounts/gateway-trust";
import { AccountDenied } from "../paseo/access";
import type { AgentRead, Paseo } from "../paseo/paseo";
import { titleOf, type AgentTimelineEntry, type PaseoAgent } from "../paseo/paseo-types";
import { cliFor } from "../accounts/provider-config";
import {
  autoDelay,
  onGateway,
  unknownCheck,
  usageHold,
  type SubscriptionCheck,
} from "../accounts/quota";
import type { AssessedRoute, AtWrite, SessionFreshness } from "../session/session-freshness";
import type { StoredReservations } from "./stored-reservations";
import { underChoice } from "./reservation";
import type { ResumeJob } from "./reservation-row";
import { isSubagent } from "../paseo/subagent";

type Mode = "auto" | "manual";

type AutoResult =
  ResumeNowResult | { result: "skipped" } | { result: "postponed" } | { result: "held" };

type UsageDecision =
  | { kind: "go" }
  | { kind: "cancel"; outcome: Cancellation }
  | {
      kind: "keep";
      answer:
        { result: "used_up"; until: string | null } | { result: "unverified"; waiting: Waiting };
    }
  | { kind: "postpone"; renewsAt: Date | null; waiting: Waiting; usedUp: boolean };

interface ReservationDelivery {
  attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: "auto"): Promise<AutoResult>;
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 require verification for manual attempts.
  attempt(
    job: ResumeJob,
    paseo: Paseo,
    at: Date,
    mode: "manual",
    verification?: AccountRequest["paseo"],
  ): Promise<ResumeNowResult>;
}

const ACCOUNT_CANCELLATION = {
  cli_changed: CLI_CHANGED,
  api_route: API_ROUTE,
  account_changed: ACCOUNT_CHANGED,
};

/**
 * A gateway that the stop did not verify, or that the session does not prove, may not be the one the conversation
 * started on, so it must not let the continue go and must never be saved on the reservation.
 */
const unprovenGateway = (job: ResumeJob, check: SubscriptionCheck): boolean =>
  onGateway(check) && (!job.identity || check.identity !== job.identity);

function decideUsage(
  job: ResumeJob,
  mode: Mode,
  at: Date,
  check: SubscriptionCheck,
  trust: ProviderTrust,
): UsageDecision {
  const change = accountChange(job, check, trust);
  if (change) return { kind: "cancel", outcome: ACCOUNT_CANCELLATION[change] };
  const effective: SubscriptionCheck = unprovenGateway(job, check)
    ? unknownCheck()
    : job.identity && check.auth === "subscription" && check.status === "ready" && !check.identity
      ? { ...check, status: "unknown" }
      : check;
  if (mode === "manual") {
    // `job.resetAt` must not hold a continue the user asked for: the reset time in the limit notice may be outdated.
    // What the check shows now decides.
    const hold = usageHold(effective, at);
    if (hold.kind === "used_up")
      return {
        kind: "keep",
        answer: { result: "used_up", until: hold.renews?.toISOString() ?? null },
      };
    if (hold.kind === "unverified")
      return { kind: "keep", answer: { result: "unverified", waiting: hold.waiting } };
    return { kind: "go" };
  }
  const delay = autoDelay(effective, at, job.resetAt);
  if (delay.kind === "continue") return { kind: "go" };
  return {
    kind: "postpone",
    renewsAt: delay.renewsAt,
    waiting: delay.waiting,
    usedUp: delay.usedUp,
  };
}

/**
 * After a crash of Paseo 0.19.0 or 0.19.1, `lastUserMessageAt` can be older than the last prompt's row, so the rows
 * must be checked too. `since` must be the stop's saved time, which is on the daemon host's clock like the rows, not
 * `lastUserMessageAt`: Paseo sets that at another moment than the row's time.
 */
function promptRecordedAfter(timeline: readonly AgentTimelineEntry[], since: string): boolean {
  const after = Date.parse(since);
  // Rows without `clientMessageId` must not count: Paseo rebuilt them from the provider's history and stamped them with
  // the time of the rebuild, so an old prompt could look new.
  return timeline.some(
    ({ item, timestamp }) =>
      item.type === "user_message" && !!item.clientMessageId && Date.parse(timestamp) > after,
  );
}

function agentOrThrow(read: AgentRead): PaseoAgent | null {
  if (read.kind === "unreadable") throw read.cause;
  return read.agent;
}

export function createReservationDelivery(deps: {
  rows: StoredReservations;
  sessions: SessionFreshness;
  trust: GatewayTrust;
  settingsGuard: () => AtWrite;
  readResumeSettings: () => Promise<ResumeSettings | null>;
  readSubscription: SubscriptionReader;
}): ReservationDelivery {
  const { rows, sessions, trust, settingsGuard, readResumeSettings, readSubscription } = deps;
  /**
   * Must not throw: after a claim, an error would leave the reservation `sending`, which is never sent again and is
   * dropped at the next start. Settings that cannot be read authorize nothing instead.
   */
  const readSettingsOrUnreadable = async (): Promise<ProviderSettings | null> => {
    try {
      return await trust.read();
    } catch {
      trust.observe(null);
      return null;
    }
  };
  const overloadRetry = async () => (await readResumeSettings())?.overloadRetry ?? null;
  /**
   * The session's launch must be saved together with the identity: after a token rotation and a restart only the new
   * token is available, and a row with the old token's fingerprint could not be verified. Neither may be saved once
   * `session.holds()` is false: the session may run on another route.
   */
  const verifiedFacts = (job: ResumeJob, check: SubscriptionCheck, session: AssessedRoute) =>
    check.identity && !unprovenGateway(job, check) && session.holds()
      ? { identity: check.identity, launch: session.launch }
      : {};

  function attempt(job: ResumeJob, paseo: Paseo, at: Date, mode: "auto"): Promise<AutoResult>;
  // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 require verification for manual attempts.
  function attempt(
    job: ResumeJob,
    paseo: Paseo,
    at: Date,
    mode: "manual",
    verification?: AccountRequest["paseo"],
  ): Promise<ResumeNowResult>;
  async function attempt(
    job: ResumeJob,
    paseo: Paseo,
    at: Date,
    mode: Mode,
    verification: AccountRequest["paseo"] = paseo,
  ): Promise<AutoResult> {
    return deliver(job, paseo, at, mode, "first", verification);
  }

  async function deliver(
    job: ResumeJob,
    paseo: Paseo,
    at: Date,
    mode: Mode,
    pass: "first" | "reopened",
    verification: AccountRequest["paseo"],
  ): Promise<AutoResult> {
    const manual = mode === "manual";
    const trigger = manual ? "manual" : undefined;
    const stale = (): AutoResult => ({ result: "changed" });
    const cancel = async (outcome: Cancellation, guard?: AtWrite): Promise<AutoResult> => {
      const removed = await rows.retire(
        job.agentId,
        { kind: "checked", checked: job },
        { ...outcome, trigger },
        guard,
      );
      return removed ? { result: "canceled", reason: outcome.reason } : stale();
    };
    const labsGate = async (title: string | null): Promise<AutoResult | null> => {
      if (job.kind !== "overload") return null;
      const on = await overloadRetry();
      if (on === null) return { result: "unavailable" };
      if (on === false)
        return cancel({ ...canceled("overload_off", "overload retry turned off"), title });
      return null;
    };
    const providerGate = async (
      title: string | null,
    ): Promise<(ProviderTrust & { current: AtWrite }) | AutoResult> => {
      const current = settingsGuard();
      const read = await trust.read(job.provider);
      if (!read) return { result: "unavailable" };
      if (!isProviderOn(job.provider, read.settings))
        return cancel({ ...providerOff(job.provider), title }, current);
      // The clean-up after a change to Manual may not have reached this reservation yet.
      const choice = providerChoice(job.provider, read.settings);
      if (!manual && job.enabled && underChoice(job, choice)?.waitingForYou) {
        await rows.follow(job.agentId, job.id, read.settings, current);
        return { result: "held" };
      }
      return { ...read, current };
    };
    const liveCheck = async (
      agent: PaseoAgent | null,
      { settings, current }: { settings: ProviderSettings; current: AtWrite },
      source: UsageSource,
      title: string | null,
    ): Promise<AutoResult | PaseoAgent> => {
      if (agent && isSubagent(agent)) return cancel({ ...subagentCanceled(), title });
      if (!settings.resumeBackground) {
        if (job.background === true) return cancel({ ...backgroundOff(), title }, current);
        if (agent && (await paseo.isBackground(agent)))
          return cancel({ ...backgroundOff(), title }, current);
      }
      const gate = agentGate(job, agent, mode, source);
      if (gate && typeof gate === "object") return cancel({ ...gate, title });
      if (gate === "wait") return { result: "busy" };
      // The cancellations above apply to a waiting resume too; the usage check and the send are left to the user.
      if (gate === "hold") return { result: "held" };
      if (gate === "skip") {
        const removed = await rows.retire(
          job.agentId,
          { kind: "checkedSkip", checked: job },
          {
            outcome: "skipped",
            detail: "turned off in Auto Resume",
            through: laterTime(job.baseline, at.toISOString()),
          },
        );
        return removed ? { result: "skipped" } : stale();
      }
      return agent!;
    };

    const labs = await labsGate(null);
    if (labs) return labs;
    const first = await providerGate(null);
    if ("result" in first) return first;
    const source = cliFor((await paseo.configuration()).config, job.provider);
    if (!source)
      return cancel(
        canceled(
          "unsupported_cli",
          `${job.provider} no longer runs Claude, Codex, Antigravity, or OpenCode`,
        ),
      );
    if (job.cli && job.cli !== source) return cancel(CLI_CHANGED);
    const observation = sessions.begin(job.agentId);
    const preAgent = agentOrThrow(await paseo.agent(job.agentId));
    observation.bindFirst(preAgent);
    const title = preAgent && titleOf(preAgent);
    const agent = await liveCheck(preAgent, first, source, title);
    if ("result" in agent) return agent;
    if (!observation.current()) return stale();
    // A cancellation or a hold must be dropped when the agent's session was replaced during the usage check, because
    // the check then described the old session.
    const earlySessionValid = () =>
      observation.beforeEarlyResult(job.provider, () => paseo.agent(job.agentId));
    const session = await observation.settledRoute(job.provider, job, source);
    if (!observation.current()) return stale();
    const account = await readDeliveryUsage(
      readSubscription,
      { paseo: verification, agent, source, at },
      job,
      first,
      session,
    );
    const { check } = account;
    if (!observation.current()) return stale();
    const withdraw = async (title: string | null): Promise<AutoResult> => {
      if (!job.gatewayUrl || !(await readSettingsOrUnreadable())) return stale();
      // `trust.removedNow` must be asked again inside the write: the user may have trusted the gateway again by then,
      // and the reservation would still be canceled.
      const removed = () => trust.removedNow(job);
      return removed()
        ? cancel({ ...API_ROUTE, title }, () => observation.current() && removed())
        : stale();
    };
    const cancelChecked = async (
      outcome: Cancellation,
      trustHolds: AtWrite,
    ): Promise<AutoResult> => {
      const answer = await cancel(outcome, () => observation.current() && trustHolds());
      return answer.result === "changed" ? withdraw(outcome.title ?? null) : answer;
    };
    const postponeChecked = async (
      hold: Parameters<StoredReservations["postpone"]>[1],
      holds: AtWrite,
      title: string | null,
    ): Promise<AutoResult> => {
      const result = await rows.postpone(job, hold, holds);
      return result === "stale" ? withdraw(title) : { result: "postponed" };
    };
    // What the usage check found about a gateway counts only while the trust read before the check is unchanged;
    // otherwise a reservation could be canceled, postponed or sent on outdated trust. A changed CLI does not depend on
    // trust.
    const checkHolds = () => !!check.cliChanged || first.useForRow(check, job) === "current";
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
      return postponeChecked(
        {
          renewsAt: usage.renewsAt,
          waiting: usage.waiting,
          at,
          usedUp: usage.usedUp,
          ...verifiedFacts(job, check, session),
        },
        holdable,
        title,
      );
    }
    // `paseo.tail` must be read before the second `paseo.agent`, so that a provider switched meanwhile is still seen,
    // and only after usage lets the continue go: reading the timeline of a closed agent can open its session, always on
    // Paseo 0.18 and earlier, and later when Paseo has no saved rows for the agent.
    if (job.stoppedAt && promptRecordedAfter(await paseo.tail(job.agentId), job.stoppedAt)) {
      return cancel({ ...NEW_MESSAGE, title });
    }
    // The checks above describe the session before that opening, so all of them must run again. Only once: an agent
    // whose session keeps changing must not hold this attempt.
    if (pass === "first" && agent.status === "closed" && !observation.current())
      return deliver(job, paseo, at, mode, "reopened", verification);
    // The agent and the switches must be read again: the usage check took seconds, and Paseo's send unarchives an
    // agent, clears its permission requests and can replace a running turn. The agent comes first and the Labs switch
    // last, so that a switch turned off during the reads before it is still seen.
    const latestAgent = agentOrThrow(await paseo.agent(job.agentId));
    const latestTitle = (latestAgent && titleOf(latestAgent)) ?? title;
    const latestRead = await providerGate(latestTitle);
    if ("result" in latestRead) return latestRead;
    const rechecked = await liveCheck(latestAgent, latestRead, source, latestTitle);
    if ("result" in rechecked) return rechecked;
    const latestLabs = await labsGate(latestTitle);
    if (latestLabs) return latestLabs;
    if (account.final) {
      const judge = await account.final(rechecked, latestRead);
      if (!observation.current()) return stale();
      // The settings must be read once more after this identity check, which takes seconds: the provider may have been
      // turned off or the trust changed meanwhile.
      const confirmed = await providerGate(latestTitle);
      if ("result" in confirmed) return confirmed;
      if (!latestRead.unchanged() && !confirmed.removedAtRead(job)) return withdraw(latestTitle);
      const verdict = judge(confirmed);
      if (verdict !== "same" && verdict !== "unverified") {
        if (!(await earlySessionValid())) return stale();
        // `earlySessionValid` reads the agent, and the trust can change during that read. A cancellation decided with
        // the older trust must then not be applied.
        if (!confirmed.unchanged()) return withdraw(latestTitle);
        return cancelChecked(
          { ...ACCOUNT_CANCELLATION[verdict], title: latestTitle },
          confirmed.unchanged,
        );
      }
      if (verdict === "unverified") {
        if (!(await earlySessionValid())) return stale();
        const holds = () =>
          observation.current() &&
          session.holds() &&
          latestRead.unchanged() &&
          confirmed.unchanged();
        if (!holds()) return withdraw(latestTitle);
        if (manual) return { result: "unverified", waiting: "auth" };
        // Do not save the first reading's identity or launch: they were not confirmed by the last check.
        return postponeChecked(
          { at, renewsAt: null, waiting: "auth", usedUp: false },
          holds,
          latestTitle,
        );
      }
    }
    const sameSession = observation.against(latestAgent);
    const authorized = () => sameSession() && session.holds() && latestRead.checkIsCurrent(check);
    // The claim must be saved before the send. A crash during the send, or a tick and Resume now at the same moment,
    // could otherwise send a second continue. `rows.claim` decides on the stored row: turning the reservation off
    // during the checks blocks the claim of a tick, but not the claim of Resume now.
    const claim = await rows.claim(job, mode, verifiedFacts(job, check, session), authorized);
    if (claim.result === "changed") return withdraw(latestTitle);
    if (claim.result !== "claimed") return { result: claim.result };
    const { ticket } = claim;
    const note = ticket.prior.note;
    // The prompt must be read after the claim, so that a custom prompt saved during the checks is used, except for an
    // overload, which has its own prompt. A failed read must count as no custom prompt: an error here would leave the
    // reservation `sending`.
    const custom = (await readResumeSettings())?.continuePrompt ?? null;
    // The trust must be read after the claim and the prompt, so that trust removed during either is still seen.
    // Settings that cannot be read must stop the send even if no change was observed.
    const trustSettled = !onGateway(check) || !!(await readSettingsOrUnreadable());
    if (!trustSettled || !authorized()) {
      await rows.finish(ticket, { kind: "restore" });
      return withdraw(latestTitle);
    }
    // When the connection closes during the send, `sendContinue` rejects and the claim must stay: the continue may
    // already have gone, so `recover` drops the reservation at the next start instead of sending it again.
    let send;
    try {
      send = await paseo.sendContinue(
        job.agentId,
        continuePrompt({ custom, note, kind: job.kind }),
      );
    } catch (error) {
      // Only Paseo's refusal proves nothing was sent, so only then can the claim be given back.
      if (error instanceof AccountDenied) await rows.finish(ticket, { kind: "restore" });
      throw error;
    }
    if (!send.sent) {
      await rows.finish(ticket, { kind: "failed", title: latestTitle, trigger, cause: send.cause });
      return { result: "send_failed" };
    }
    await rows.finish(ticket, { kind: "sent", title: latestTitle, trigger });
    return { result: "sent" };
  }

  return { attempt };
}
