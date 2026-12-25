import type { TrustedGatewayCli } from "../../shared/settings";
import { identityOf, type NativeRequest } from "./native-check";
import { unknownCheck, type SubscriptionCheck } from "./quota";

/** Two model providers of Codex can share a base URL, so `provider` counts too. */
export const trustedGatewayIdentity = (cli: TrustedGatewayCli, url: string | null, model: string, provider?: string) =>
  identityOf("trusted-gateway", cli, url, model, provider ?? null);

/**
 * Only this proves a gateway's identity and permits the one read made with its key, codex-lb's usage. `agrees`: the
 * session's opening does not contradict the route. A stop not observed in its session cannot tell which gateway it
 * happened on, so it verifies none. `readsUsage` holds only until the caller next awaits anything.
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
