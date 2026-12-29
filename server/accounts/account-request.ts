import type { ProviderSettings, TrustedGateways, UsageSource } from "../../shared/settings";
import type { Paseo } from "../paseo/paseo";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { ProviderTrust } from "./gateway-trust";
import type { SubscriptionCheck } from "./quota";
import type { AssessedRoute, SessionRoute } from "../session/session-freshness";

export type CheckMode = "identity" | "usage";
type GatewayPurpose =
  | { for: "planning"; observed: boolean }
  | { for: "delivery"; identity: string | undefined; stopSelection?: string; checkedSelection?: string };
export type GatewayContext = GatewayPurpose & { holds: () => boolean };

export interface AccountRequest {
  paseo: Pick<Paseo, "configuration"> & Partial<Pick<Paseo, "providers">>;
  agent: PaseoAgent;
  source: UsageSource;
  at: Date;
  session?: SessionRoute;
  mode?: CheckMode;
  trustedGateways?: TrustedGateways;
  gatewayContext?: GatewayContext;
}
export type SubscriptionReader = (request: AccountRequest) => Promise<SubscriptionCheck>;

export function forGatewayCheck(read: ProviderTrust, session: AssessedRoute, purpose: GatewayPurpose): {
  session: AssessedRoute;
  trustedGateways: ProviderSettings["trustedGateways"];
  gatewayContext: GatewayContext;
} {
  return {
    session,
    trustedGateways: read.settings.trustedGateways,
    gatewayContext: { ...purpose, holds: () => read.unchanged() && session.holds() },
  };
}
