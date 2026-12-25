import type { TrustedGateways, UsageSource } from "../../shared/settings";
import type { Paseo } from "../paseo/paseo";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { SubscriptionCheck } from "./quota";
import type { SessionRoute } from "../session/session-freshness";

export type CheckMode = "identity" | "usage";
/** What a check is for, which decides how far it may go with a trusted gateway. A check without one stands alone. */
export type GatewayContext = {
  /** Whether the trust and the session the check began with still hold, asked right before a gateway's usage is. */
  holds: () => boolean;
} & (
  /** `observed`: the stop was seen live in a session seen opening on its provider. */
  | { for: "planning"; observed: boolean }
  /** `identity` is undefined when the stop verified no account or route. */
  | { for: "delivery"; identity: string | undefined }
);

export interface AccountRequest {
  paseo: Pick<Paseo, "configuration">;
  agent: PaseoAgent;
  /** The CLI the caller read for the agent's provider. One the provider no longer names by now fails the check. */
  source: UsageSource;
  at: Date;
  /** Without it, the account a session opened now would get is checked. */
  session?: SessionRoute;
  /** `identity` leaves out what is used of the limits; `usage` by default. */
  mode?: CheckMode;
  trustedGateways?: TrustedGateways;
  gatewayContext?: GatewayContext;
}
export type SubscriptionReader = (request: AccountRequest) => Promise<SubscriptionCheck>;
