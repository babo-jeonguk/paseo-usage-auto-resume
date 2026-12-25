import { trustedUrls, type ProviderSettings, type TrustedGateways, type UsageSource } from "../../shared/settings";
import { onGateway, type SubscriptionCheck } from "./quota";
import { routeFingerprint } from "../session/session-launch";

type BoundGateway = { cli?: UsageSource; gatewayUrl?: string };
type ProviderGateway = BoundGateway & { provider: string };

const trustRemoved = ({ provider, cli, gatewayUrl }: ProviderGateway, settings: Pick<ProviderSettings, "trustedGateways">): boolean =>
  !!cli && !!gatewayUrl && !trustedUrls(settings.trustedGateways, provider, cli).some((url) => routeFingerprint(url) === gatewayUrl);

export interface ProviderTrust {
  readonly settings: ProviderSettings;
  unchanged(): boolean;
  removedAtRead(bound: BoundGateway): boolean;
  use(check: SubscriptionCheck, bound?: BoundGateway): "current" | "bound-only" | "none";
}

export interface GatewayTrust {
  observe(settings: ProviderSettings | null): void;
  /** A read that disagrees with a change observed while it ran cannot tell which is newer. */
  read(): Promise<ProviderSettings | null>;
  read(provider: string): Promise<ProviderTrust | null>;
  removedNow(bound: ProviderGateway): boolean;
}

const changedProviders = (left: TrustedGateways, right: TrustedGateways): string[] =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((provider) => JSON.stringify(left[provider]) !== JSON.stringify(right[provider]));

interface Revisions {
  readonly shared: number;
  readonly own: ReadonlyMap<string, number>;
}

const sameRevision = (left: Revisions, right: Revisions, provider: string): boolean =>
  left.shared === right.shared && left.own.get(provider) === right.own.get(provider);

export function createGatewayTrust(source: () => Promise<ProviderSettings | null>): GatewayTrust {
  let last: TrustedGateways | null | undefined;
  let now: Revisions = { shared: 0, own: new Map() };
  const trustIn = (settings: ProviderSettings | null) => settings && (settings.trustedGateways ?? {});
  const isLast = (next: TrustedGateways | null) => last && next ? !changedProviders(last, next).length : last === next;
  const observe = (settings: ProviderSettings | null): void => {
    const next = trustIn(settings);
    if (isLast(next)) return;
    if (last && next) {
      const own = new Map(now.own);
      for (const provider of changedProviders(last, next)) own.set(provider, (own.get(provider) ?? 0) + 1);
      now = { ...now, own };
    } else now = { ...now, shared: now.shared + (last === undefined ? 0 : 1) };
    last = next;
  };
  const removedNow = (bound: ProviderGateway): boolean =>
    !!last && trustRemoved(bound, { trustedGateways: last });
  function read(): Promise<ProviderSettings | null>;
  function read(provider: string): Promise<ProviderTrust | null>;
  async function read(provider?: string): Promise<ProviderSettings | null | ProviderTrust> {
    const began = now;
    let settings = await source();
    if (now !== began && !isLast(trustIn(settings))) {
      const again = now;
      settings = await source();
      if (now !== again && !isLast(trustIn(settings))) return null;
    }
    // What others observed during the read counts against it; what it now observes itself does not.
    const ended = now;
    observe(settings);
    const found = now;
    if (provider === undefined) return settings;
    if (!settings) return null;
    const unchanged = () => sameRevision(began, ended, provider) && sameRevision(found, now, provider);
    return {
      settings,
      unchanged,
      removedAtRead: (bound) => trustRemoved({ ...bound, provider }, settings),
      use: (check, bound) => {
        if ((!onGateway(check) && !bound?.gatewayUrl) || unchanged()) return "current";
        return bound?.gatewayUrl && !removedNow({ ...bound, provider }) ? "bound-only" : "none";
      },
    };
  }
  return { observe, read, removedNow };
}
