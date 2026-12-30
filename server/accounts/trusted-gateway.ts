import type { TrustedGatewayCli } from "../../shared/settings";
import { identityOf, type NativeRequest } from "./native-check";
import { unknownCheck, type SubscriptionCheck } from "./quota";

/**
 * `provider` must be part of the identity: two model providers of Codex can share a base URL, and a reservation made on
 * one could otherwise be sent on the other. Tokens must stay out of it: a rotated one would look like another account
 * and cancel the reservation.
 */
export const trustedGatewayIdentity = (
  cli: TrustedGatewayCli,
  url: string | null,
  model: string,
  provider?: string,
) => identityOf("trusted-gateway", cli, url, model, provider ?? null);

/**
 * While planning, a gateway may only be verified when `context.observed` is true: a stop that was not seen in its own
 * session does not show its gateway. `gateway` must be set even when nothing is verified: delivery uses it to cancel a
 * reservation bound to another route.
 */
export function gatewayCheck(
  identity: string,
  agrees: boolean,
  {
    mode,
    uncertain,
    gatewayContext: context,
  }: Pick<NativeRequest, "mode" | "uncertain" | "gatewayContext">,
): { check: SubscriptionCheck; readsUsage: boolean } {
  if (!agrees || uncertain || (context?.for === "planning" && !context.observed)) {
    return { check: { ...unknownCheck(), gateway: identity }, readsUsage: false };
  }
  const readsUsage =
    mode === "usage" &&
    (!context || context.holds()) &&
    (context?.for !== "delivery" || context.identity === identity);
  return {
    check: {
      auth: "subscription",
      status: readsUsage ? "ready" : "unknown",
      identity,
      gateway: identity,
    },
    readsUsage,
  };
}
