import type { TrustedGatewayCli } from "../../shared/settings";
import { identityOf, type NativeRequest } from "./native-check";
import { unknownCheck, type SubscriptionCheck } from "./quota";

/**
 * The route identity excludes rotating tokens but changes with the CLI, gateway base URL and
 * model, and with the model provider Codex selects, since two of them can share a base URL.
 */
export const trustedGatewayIdentity = (cli: TrustedGatewayCli, url: string | null, model: string, provider?: string) =>
  identityOf("trusted-gateway", cli, url, model, provider ?? null);

/**
 * What a check answers for the trusted gateway `identity` names, and whether it may read that
 * gateway's usage, which is asked with the gateway's key. Every gateway check goes through it first.
 * `agrees` says the session's opening does not contradict the route. A stop not observed in its
 * session cannot tell which gateway it happened on, so it verifies none; a reservation bound to
 * another route, or to none, still gets this one's identity, which decides what becomes of it. So
 * does a check whose trust or session changed while it ran; the permission holds only until the
 * caller next awaits anything.
 */
export function gatewayCheck(
  identity: string, agrees: boolean, { mode, uncertain, gatewayContext: context }: Pick<NativeRequest, "mode" | "uncertain" | "gatewayContext">,
): { check: SubscriptionCheck; readsUsage: boolean } {
  if (!agrees || uncertain || (context?.for === "planning" && !context.observed)) {
    return { check: { ...unknownCheck(), gateway: identity }, readsUsage: false };
  }
  const readsUsage = mode === "usage" && (!context || context.holds()) && (context?.for !== "delivery" || context.identity === identity);
  return { check: { auth: "subscription", status: readsUsage ? "ready" : "unknown", identity, gateway: identity }, readsUsage };
}
