import { trustedUrls, type ProviderSettings, type TrustedGateways, type UsageSource } from "../../shared/settings";
import { onGateway, type SubscriptionCheck } from "./quota";
import { routeFingerprint } from "../session/session-launch";

type BoundGateway = { cli?: UsageSource; gatewayUrl?: string };
type ProviderGateway = BoundGateway & { provider: string };

/**
 * Whether these settings no longer trust the gateway a reservation is bound to. Its other URLs do
 * not matter, and a row saved without its URL never counts.
 */
const trustRemoved = ({ provider, cli, gatewayUrl }: ProviderGateway, settings: Pick<ProviderSettings, "trustedGateways">): boolean =>
  !!cli && !!gatewayUrl && !trustedUrls(settings.trustedGateways, provider, cli).some((url) => routeFingerprint(url) === gatewayUrl);

export interface ProviderTrust {
  readonly settings: ProviderSettings;
  /**
   * Whether nothing else observed since the read began has changed the provider's trust, not even a change that was
   * undone. What the read itself found new does not count. It holds for any check, with a gateway or without.
   */
  unchanged(): boolean;
  removedAtRead(bound: BoundGateway): boolean;
  /**
   * Of trust alone, not of the session or the row. `bound-only`: trust changed since, so nothing the check read counts,
   * its usage least of all, and only the bound gateway is left, which is not known to be removed.
   */
  use(check: SubscriptionCheck, bound?: BoundGateway): "current" | "bound-only" | "none";
}

export interface GatewayTrust {
  /** Takes the settings as they are now; null while they cannot be read. */
  observe(settings: ProviderSettings | null): void;
  /**
   * Reads and observes the settings in one step, so they are never paired with trust observed later. A read that
   * disagrees with a change observed while it ran cannot tell which is newer. Null when that happens twice, or while
   * the settings cannot be read.
   */
  read(): Promise<ProviderSettings | null>;
  read(provider: string): Promise<ProviderTrust | null>;
  /** `removedAtRead` by the settings last observed, without a read; false while they cannot be read. */
  removedNow(bound: ProviderGateway): boolean;
}

const changedProviders = (left: TrustedGateways, right: TrustedGateways): string[] =>
  [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .filter((provider) => JSON.stringify(left[provider]) !== JSON.stringify(right[provider]));

interface Revisions {
  /** Advanced for every provider at once when the settings become unreadable or readable again. */
  readonly shared: number;
  readonly own: ReadonlyMap<string, number>;
}

const sameRevision = (left: Revisions, right: Revisions, provider: string): boolean =>
  left.shared === right.shared && left.own.get(provider) === right.own.get(provider);

export function createGatewayTrust(source: () => Promise<ProviderSettings | null>): GatewayTrust {
  /** Undefined before the first settings, which advance no revision. */
  let last: TrustedGateways | null | undefined;
  /** Replaced whenever `last` changes, by the first settings too, so another object means another observation. */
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
