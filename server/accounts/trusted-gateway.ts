import type { TrustedGatewayCli } from "../../shared/settings";
import { identityOf, type NativeRequest } from "./native-check";
import { unknownCheck, type SubscriptionCheck } from "./quota";

/**
 * `provider` must be part of the identity: two model providers of Codex can share a base URL, and a reservation made on
 * one would otherwise be sent on the other.
 */
export const trustedGatewayIdentity = (cli: TrustedGatewayCli, url: string | null, model: string, provider?: string) =>
  identityOf("trusted-gateway", cli, url, model, provider ?? null);

/**
 * While planning, a gateway may only be verified when `context.observed` is true: for a stop that was not seen in its
 * own session, nothing shows which gateway the stop happened on.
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
