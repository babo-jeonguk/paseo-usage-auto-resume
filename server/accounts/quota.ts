import type { Waiting } from "../../shared/rpc";
import type { UsageSource } from "../../shared/settings";

export interface QuotaWindow { id: string; usedPct: number; resetAt: string | null }

/** Every provider's readiness and renewal use this one rule. */
export const isExhausted = (window: QuotaWindow): boolean => window.usedPct >= 100;

export interface SubscriptionCheck {
  auth: "subscription" | "api" | "unknown";
  status: "ready" | "limited" | "unknown";
  /** Account/organization and model scope, hashed; independent of rotating access tokens. */
  identity?: string;
  windows?: QuotaWindow[];
  /**
   * The identity of the trusted gateway route this check sees, null when its model is not known. `identity` equals it
   * only when nothing leaves the session's route in doubt: a Claude session has to have opened on it, and a Codex one
   * too when its opening was read.
   */
  gateway?: string | null;
  /** The provider now runs `to`, null for no supported CLI, so nothing else was read. */
  cliChanged?: { to: UsageSource | null };
}

export const onGateway = (check: SubscriptionCheck): boolean => check.gateway !== undefined;

export const unknownCheck = (): SubscriptionCheck => ({ auth: "unknown", status: "unknown" });

function exhaustedReset(check: SubscriptionCheck, at: Date): Date | null {
  const times = (check.windows ?? []).filter(isExhausted).map((w) => w.resetAt ? Date.parse(w.resetAt) : NaN);
  return times.length && times.every((time) => Number.isFinite(time) && time > at.getTime()) ? new Date(Math.max(...times)) : null;
}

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
 * For a used-up window its own renewal, never the notice's. Otherwise the reset the notice stated, once the account is
 * verified, even while its usage is not. For a held continue, null leaves only a check.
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
