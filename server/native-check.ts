import { createHash } from "node:crypto";
import { isExhausted, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { throwIfConnectionClosed } from "./connection";
import { record, timedRead } from "./usage-read";

export type CheckMode = "identity" | "usage";
/** What a check is for, which decides how far it may go with a trusted gateway. A check without one stands alone. */
export type GatewayContext = {
  /** Whether the trust and the session the check began with still hold, asked right before a gateway's usage is. */
  holds: () => boolean;
} & (
  /** Scheduling a stop: `observed` when it was seen live in a session seen opening on its provider. */
  | { for: "planning"; observed: boolean }
  /** Delivering a reservation bound to `identity`, undefined when its stop verified no account or route. */
  | { for: "delivery"; identity: string | undefined }
);
export type NativeRequest = {
  binary: string;
  options: { cwd: string; env: NodeJS.ProcessEnv };
  model: string | undefined;
  at: Date;
  mode: CheckMode;
  /** Gateway base URLs the user trusts for this agent's provider. */
  trusted: readonly string[];
  /** What the agent's session opened on, as its launch recorded it. */
  openedRoute?: string;
  /** Which route the session runs on is unknown, so only a new session can prove one. */
  uncertain?: boolean;
  /** Fingerprint of the base URL a Claude session brought itself, which `env` may only mark as present. */
  ownUrl?: string;
  gatewayContext?: GatewayContext;
};
export type NativeCheck = (request: NativeRequest) => Promise<SubscriptionCheck>;

export const string = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
export const identityOf = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** A reset instant as normalized ISO; a number is seconds since the epoch. */
export const resetIso = (value: unknown): string | null => {
  const time = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

export const apiCheck = (): SubscriptionCheck => ({ auth: "api", status: "unknown" });

/** A verified binding keeps its identity through a failed usage read; a closed connection still stops the caller. */
export async function afterBinding(identity: string, mode: CheckMode, readUsage: () => Promise<SubscriptionCheck>): Promise<SubscriptionCheck> {
  if (mode === "identity") return { auth: "subscription", status: "unknown", identity };
  try {
    return await readUsage();
  } catch (error) {
    throwIfConnectionClosed(error);
    return { auth: "subscription", status: "unknown", identity };
  }
}

export function rolling(windows: QuotaWindow[], identity: string): SubscriptionCheck {
  if (!windows.length) return { auth: "subscription", status: "unknown", identity };
  return { auth: "subscription", status: windows.some(isExhausted) ? "limited" : "ready", identity, windows };
}

export function nativeHttp(fetchApi: typeof fetch) {
  /** A status and body, for an endpoint whose refusal carries meaning. */
  const answer = (url: string, headers: Record<string, string>) =>
    timedRead(fetchApi, url, headers, async (response) => ({
      ok: response.ok, status: response.status, body: await response.json().catch(() => undefined),
    }));
  const json = async (url: string, headers: Record<string, string>) => {
    const { ok, body } = await answer(url, headers);
    if (!ok || body === undefined) throw new Error("Usage unavailable");
    return record(body);
  };
  return { answer, json };
}
