import type { Waiting } from "../shared/rpc";
import type { UsageSource } from "../shared/settings";
import type { Plan } from "./reservation";

/** One usage window of an account or model, as a subscription check reads it. */
export interface QuotaWindow { id: string; usedPct: number; resetAt: string | null }

/** Whether a window is used up. Every provider's readiness and renewal use this one rule. */
export const isExhausted = (window: QuotaWindow): boolean => window.usedPct >= 100;

export interface SubscriptionCheck {
  auth: "subscription" | "api" | "unknown";
  status: "ready" | "limited" | "unknown";
  /** Account/organization and model scope, hashed; independent of rotating access tokens. */
  identity?: string;
  windows?: QuotaWindow[];
  /**
   * Set for an opted-in gateway: the identity of the configured route this check sees. `identity`
   * equals it only when nothing leaves the session's route in doubt. A Claude session must have
   * opened on that route. A Codex one must too when its opening was read, which is done only for a
   * provider that trusts a Codex gateway; without that reading it is the route read at the stop.
   * Null for a gateway whose model is not known, which has no identity but is still no login.
   */
  gateway?: string | null;
  /** The provider now runs `to`, or null for no supported CLI, rather than the one asked about, so nothing else was read. */
  cliChanged?: { to: UsageSource | null };
}

/** Whether the check found the session's route to be a gateway, identified or not. */
export const onGateway = (check: SubscriptionCheck): boolean => check.gateway !== undefined;

export const unknownCheck = (): SubscriptionCheck => ({ auth: "unknown", status: "unknown" });

function exhaustedReset(check: SubscriptionCheck, at: Date): Date | null {
  const times = (check.windows ?? []).filter(isExhausted).map((w) => w.resetAt ? Date.parse(w.resetAt) : NaN);
  // Every applicable exhausted window must have a known future reset.
  return times.length && times.every((time) => Number.isFinite(time) && time > at.getTime()) ? new Date(Math.max(...times)) : null;
}

/** What the account says about sending now, before the notice's stated reset is considered. */
export type UsageHold =
  | { kind: "ready" }
  | { kind: "used_up"; renews: Date | null }
  | { kind: "unverified"; waiting: Waiting };

export function usageHold(check: SubscriptionCheck, at: Date): UsageHold {
  if (check.auth !== "subscription") return { kind: "unverified", waiting: "auth" };
  if (check.status === "limited") return { kind: "used_up", renews: exhaustedReset(check, at) };
  if (check.status !== "ready") return { kind: "unverified", waiting: "usage" };
  return { kind: "ready" };
}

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

/**
 * When a held continue can go: the used-up window's renewal, or a reset the notice stated, which
 * counts once the account is verified even while its usage is not. Null leaves only a check.
 */
function renewalFor(hold: UsageHold, stated: Date | null): Date | null {
  switch (hold.kind) {
    case "used_up":
      return hold.renews;
    case "unverified":
      return hold.waiting === "auth" ? null : stated;
    case "ready":
      return stated;
  }
}

/** What an automatic delivery attempt does at its due time, with the notice's stated reset. */
export type AutoDelay =
  | { kind: "continue" }
  | { kind: "postpone"; renewsAt: Date | null; waiting: Waiting; usedUp: boolean };

export function autoDelay(check: SubscriptionCheck, at: Date, storedReset: string | null | undefined): AutoDelay {
  const hold = usageHold(check, at);
  const stated = storedReset && Date.parse(storedReset) > at.getTime() ? new Date(storedReset) : null;
  const renewsAt = renewalFor(hold, stated);
  if (hold.kind === "ready" && !renewsAt) return { kind: "continue" };
  return {
    kind: "postpone",
    renewsAt,
    waiting: hold.kind === "unverified" ? hold.waiting : "usage",
    usedUp: hold.kind === "used_up",
  };
}
