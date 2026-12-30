import {
  trustedUrls,
  type ProviderSettings,
  type TrustedGateways,
  type UsageSource,
} from "../../shared/settings";
import { onGateway, type SubscriptionCheck } from "./quota";
import { routeFingerprint } from "../session/session-launch";

type BoundGateway = { cli?: UsageSource; gatewayUrl?: string };
type ProviderGateway = BoundGateway & { provider: string };

const trustRemoved = (
  { provider, cli, gatewayUrl }: ProviderGateway,
  settings: Pick<ProviderSettings, "trustedGateways">,
): boolean =>
  !!cli &&
  !!gatewayUrl &&
  !trustedUrls(settings.trustedGateways, provider, cli).some(
    (url) => routeFingerprint(url) === gatewayUrl,
  );

export interface ProviderTrust {
  readonly settings: ProviderSettings;
  unchanged(): boolean;
  removedAtRead(bound: BoundGateway): boolean;
  useForRow(check: SubscriptionCheck, bound: BoundGateway): "current" | "bound-only" | "none";
  checkIsCurrent(check: SubscriptionCheck): boolean;
}

export interface GatewayTrust {
  observe(settings: ProviderSettings | null): void;
  /**
   * When the trust changes during a read and the result differs from that change, nothing shows which of the two is
   * newer. The settings must then be read again, and when the same happens during the second read, null is given
   * instead of a guess.
   */
  read(): Promise<ProviderSettings | null>;
  read(provider: string): Promise<ProviderTrust | null>;
  removedNow(bound: ProviderGateway): boolean;
}

const changedProviders = (left: TrustedGateways, right: TrustedGateways): string[] =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(
    (provider) => JSON.stringify(left[provider]) !== JSON.stringify(right[provider]),
  );

interface Revisions {
  readonly shared: number;
  readonly own: ReadonlyMap<string, number>;
}

const sameRevision = (left: Revisions, right: Revisions, provider: string): boolean =>
  left.shared === right.shared && left.own.get(provider) === right.own.get(provider);

export function createGatewayTrust(source: () => Promise<ProviderSettings | null>): GatewayTrust {
  let last: TrustedGateways | null | undefined;
  let now: Revisions = { shared: 0, own: new Map() };
  const trustIn = (settings: ProviderSettings | null) =>
    settings && (settings.trustedGateways ?? {});
  const isLast = (next: TrustedGateways | null) =>
    last && next ? !changedProviders(last, next).length : last === next;
  const observe = (settings: ProviderSettings | null): void => {
    const next = trustIn(settings);
    if (isLast(next)) return;
    if (last && next) {
      const own = new Map(now.own);
      for (const provider of changedProviders(last, next))
        own.set(provider, (own.get(provider) ?? 0) + 1);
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
    // `unchanged` must count what others observed during the read (`began` to `ended`), but not what this read observes
    // itself (`ended` to `found`). An `await` between `ended` and `found` could hide a change made by others.
    const ended = now;
    observe(settings);
    const found = now;
    if (provider === undefined) return settings;
    if (!settings) return null;
    const unchanged = () =>
      sameRevision(began, ended, provider) && sameRevision(found, now, provider);
    return {
      settings,
      unchanged,
      removedAtRead: (bound) => trustRemoved({ ...bound, provider }, settings),
      useForRow: (check, bound) => {
        if ((!onGateway(check) && !bound.gatewayUrl) || unchanged()) return "current";
        return bound.gatewayUrl && !removedNow({ ...bound, provider }) ? "bound-only" : "none";
      },
      checkIsCurrent: (check) => !onGateway(check) || unchanged(),
    };
  }
  return { observe, read, removedNow };
}
