import type { ProviderSettings, TrustedGateways, UsageSource } from "../../shared/settings";
import type { Paseo } from "../paseo/paseo";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { ProviderTrust } from "./gateway-trust";
import { onGateway, type SubscriptionCheck } from "./quota";
import type { AssessedRoute, SessionRoute } from "../session/session-freshness";

export type CheckMode = "identity" | "usage";
interface UsageSelection {
  /** The added account that a usage answer describes. The identity reading before the claim must find the same one. */
  selection?: string;
}
export type AccountReading = SubscriptionCheck & UsageSelection;

type DeliveryPurpose = {
  for: "delivery";
  identity: string | undefined;
  stopSelection?: string;
} & UsageSelection;
type GatewayPurpose = { for: "planning"; observed: boolean } | DeliveryPurpose;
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
export type SubscriptionReader = (request: AccountRequest) => Promise<AccountReading>;

export function forGatewayCheck(
  read: ProviderTrust,
  session: AssessedRoute,
  purpose: GatewayPurpose,
): {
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

type DeliveryBinding = {
  cli?: UsageSource;
  identity?: string;
  stopSelection?: string;
  gatewayUrl?: string;
};

type Change = "cli_changed" | "api_route" | "account_changed";
type FinalVerdict = Change | "same" | "unverified";

export function accountChange(
  saved: DeliveryBinding,
  reading: SubscriptionCheck,
  trust: ProviderTrust,
): Change | null {
  if (reading.cliChanged) return "cli_changed";
  if (reading.auth === "api" || trust.removedAtRead(saved)) return "api_route";
  if (reading.selectionChanged) return "account_changed";
  const route = reading.gateway ?? reading.identity;
  return saved.identity && route && saved.identity !== route ? "account_changed" : null;
}

interface DeliveryUsage {
  check: SubscriptionCheck;
  final?: (
    agent: PaseoAgent,
    trust: ProviderTrust,
  ) => Promise<(confirmed: ProviderTrust) => FinalVerdict>;
}

export async function readDeliveryUsage(
  read: SubscriptionReader,
  request: Pick<AccountRequest, "paseo" | "agent" | "source" | "at">,
  saved: DeliveryBinding,
  first: ProviderTrust,
  session: AssessedRoute,
): Promise<DeliveryUsage> {
  const purpose: DeliveryPurpose = {
    for: "delivery",
    identity: saved.identity,
    stopSelection: saved.stopSelection,
  };
  const check = await read({ ...request, ...forGatewayCheck(first, session, purpose) });
  // A gateway's trust and an added account's selection may change without a session event.
  if (!onGateway(check) && check.selection === undefined) return { check };

  const compare =
    check.selection === undefined ? purpose : { ...purpose, selection: check.selection };
  return {
    check,
    final: async (agent, trust) => {
      const latest = await read({
        ...request,
        agent,
        mode: "identity",
        ...forGatewayCheck(trust, session, compare),
      });
      return (confirmed) =>
        accountChange(saved, latest, confirmed) ??
        (latest.identity && latest.identity === (saved.identity ?? check.identity)
          ? "same"
          : "unverified");
    },
  };
}
