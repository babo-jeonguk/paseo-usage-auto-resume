import type { Waiting } from "../../shared/rpc";
import type { UsageSource } from "../../shared/settings";

export interface QuotaWindow { id: string; usedPct: number; resetAt: string | null }

export const isExhausted = (window: QuotaWindow): boolean => window.usedPct >= 100;

export interface SubscriptionCheck {
  auth: "subscription" | "api" | "unknown";
  status: "ready" | "limited" | "unknown";
  identity?: string;
  windows?: QuotaWindow[];
  gateway?: string | null;
  cliChanged?: { to: UsageSource | null };
  noticeSlot?: true;
  selectionChanged?: true;
  stopSelection?: string;
  /** A successful added-account usage check must compare this selection again before a claim. */
  recheckSelection?: string;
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
