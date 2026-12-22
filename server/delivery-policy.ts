import type { Waiting } from "../shared/rpc";
import { isProviderOn, type ProviderSettings, type UsageSource } from "../shared/settings";
import type { PaseoAgent } from "./paseo-types";
import type { ResumeJob } from "./store";
import { ACCOUNT_CHANGED, agentGate, API_ROUTE, backgroundOff, canceled, providerOff, subagentCanceled, type Cancellation } from "./decisions";
import { autoDelay, usageHold, type SubscriptionCheck } from "./quota";
import { isSubagent } from "./subagent";

// What the checks before a continue decide, from facts the resumer has already read. These
// functions only decide; the resumer reads the switches, the agent and its usage, and acts.

/** The tick's attempt at a due job, or Resume now's on the user's request. */
export type Mode = "auto" | "manual";

/** A canceled delivery with the outcome that explains why. */
export type Cancel = { kind: "cancel"; outcome: Cancellation };

/** Nothing could be read, so the attempt waits without deciding anything. */
export type Unavailable = { kind: "unavailable" };

/**
 * The Labs check for an overload reservation. Only an overload reservation reads Labs; it waits
 * while the switch is unreadable, cancels while it is off, and goes otherwise.
 */
export function checkLabs(job: ResumeJob, on: boolean | null): { kind: "go" } | Cancel | Unavailable {
  if (job.kind !== "overload") return { kind: "go" };
  if (on === null) return { kind: "unavailable" };
  if (on === false) return { kind: "cancel", outcome: canceled("overload_off", "overload retry turned off") };
  return { kind: "go" };
}

/**
 * The provider switch check: unreadable settings wait, a provider turned off cancels, and
 * otherwise the settings go on for the checks that need them.
 */
export function checkProvider(job: ResumeJob, settings: ProviderSettings | null): { kind: "go"; settings: ProviderSettings } | Cancel | Unavailable {
  if (!settings) return { kind: "unavailable" };
  if (!isProviderOn(job.provider, settings)) return { kind: "cancel", outcome: providerOff(job.provider) };
  return { kind: "go", settings };
}

/** The CLI behind the job's provider: a provider whose CLI no longer resumes its agents cancels. */
export function checkCli(job: ResumeJob, source: UsageSource | null): { kind: "go"; source: UsageSource } | Cancel {
  if (!source) {
    return {
      kind: "cancel",
      outcome: canceled("unsupported_cli", `${job.provider} no longer runs Claude, Codex, Antigravity, or OpenCode`),
    };
  }
  return { kind: "go", source };
}

/** What the pre-agent checks have already decided about the agent's scope. */
export type Scope = "ordinary" | "subagent" | "blockedBackground";

/**
 * Plans the scope checks from the stored row and the live agent, or asks for the background read
 * only when it can decide the row: a subagent is decided first, then the stored background flag,
 * and the live background flag is read only when the switch is off and the agent exists.
 */
export function scopePlan(job: ResumeJob, settings: ProviderSettings, agent: PaseoAgent | null): Scope | { readBackgroundFor: PaseoAgent } {
  if (agent && isSubagent(agent)) return "subagent";
  if (!settings.resumeBackground && job.background === true) return "blockedBackground";
  if (!settings.resumeBackground && agent) return { readBackgroundFor: agent };
  return "ordinary";
}

/**
 * The live checks before a continue: a subagent and a blocked background agent cancel ahead of
 * the agent's state, and the agent checks decide the rest in the table's order.
 */
export function decideLive(
  job: ResumeJob,
  mode: Mode,
  facts: { source: UsageSource; agent: PaseoAgent | null; scope: Scope },
): { kind: "proceed"; agent: PaseoAgent } | Cancel | { kind: "busy" } | { kind: "skip" } {
  if (facts.scope === "subagent") return { kind: "cancel", outcome: subagentCanceled() };
  if (facts.scope === "blockedBackground") return { kind: "cancel", outcome: backgroundOff() };
  const gate = agentGate(job, facts.agent, mode, facts.source);
  if (gate && typeof gate === "object") return { kind: "cancel", outcome: gate };
  if (gate === "wait") return { kind: "busy" };
  if (gate === "skip") return { kind: "skip" };
  // agentGate returned null, which it only does for an agent it found.
  return { kind: "proceed", agent: facts.agent! };
}

/** What the account check and its usage decide before a continue is sent. */
export type UsageDecision =
  | { kind: "go" }
  | Cancel
  | { kind: "keep"; answer: { result: "used_up"; until: string | null } | { result: "unverified"; waiting: Waiting } }
  | { kind: "postpone"; renewsAt: Date | null; waiting: Waiting; usedUp: boolean };

/**
 * The account and usage check: API billing cancels ahead of a changed account, which cancels
 * ahead of any usage hold. Resume now keeps a held reservation and reports why; the tick
 * postpones it to when it renews or can be checked again.
 */
export function decideUsage(job: ResumeJob, mode: Mode, at: Date, check: SubscriptionCheck): UsageDecision {
  if (check.auth === "api") return { kind: "cancel", outcome: API_ROUTE };
  if (job.identity && check.identity && job.identity !== check.identity) return { kind: "cancel", outcome: ACCOUNT_CHANGED };
  // A pinned identity that the check cannot confirm cannot authorize a ready continue.
  const effective: SubscriptionCheck = job.identity && check.auth === "subscription" && check.status === "ready" && !check.identity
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
