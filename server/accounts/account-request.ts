import type { TrustedGateways, UsageSource } from "../../shared/settings";
import type { Paseo } from "../paseo/paseo";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { SubscriptionCheck } from "./quota";
import type { SessionRoute } from "../session/session-freshness";

export type CheckMode = "identity" | "usage";
export type GatewayContext = {
  holds: () => boolean;
} & (
  | { for: "planning"; observed: boolean }
  | { for: "delivery"; identity: string | undefined }
);

export interface AccountRequest {
  paseo: Pick<Paseo, "configuration">;
  agent: PaseoAgent;
  source: UsageSource;
  at: Date;
  session?: SessionRoute;
  mode?: CheckMode;
  trustedGateways?: TrustedGateways;
  gatewayContext?: GatewayContext;
}
export type SubscriptionReader = (request: AccountRequest) => Promise<SubscriptionCheck>;
