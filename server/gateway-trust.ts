import { trustedUrls, type ProviderSettings, type TrustedGateways } from "../shared/settings";
import { routeFingerprint } from "./session-launch";
import type { ResumeJob } from "./store";

type BoundGateway = Pick<ResumeJob, "provider" | "cli" | "gatewayUrl">;

/**
 * Whether these settings no longer trust the gateway a reservation is bound to. Its other URLs do
 * not matter, and a row saved without its URL never counts.
 */
export const trustRemoved = ({ provider, cli, gatewayUrl }: BoundGateway, settings: Pick<ProviderSettings, "trustedGateways">): boolean =>
  !!cli && !!gatewayUrl && !trustedUrls(settings.trustedGateways, provider, cli).some((url) => routeFingerprint(url) === gatewayUrl);

/** Settings as one read found them, with what was observed of trust from its start. */
export interface ObservedSettings {
  readonly settings: ProviderSettings;
  /**
   * Whether nothing else observed since the read began has changed the provider's trust, not even a
   * change that was undone. What the read itself found new does not count.
   */
  trustHolds(provider: string): boolean;
}

/** Notices any change to a provider's trusted gateways, including one that was undone since. */
export interface TrustRevisions {
  /** Takes the settings as they are now; null while they cannot be read. */
  observe(settings: ProviderSettings | null): void;
  /**
   * Reads and observes the settings in one step, so they are never paired with trust observed later.
   * A read that disagrees with a change observed while it ran cannot tell which is newer, so it is
   * made once more rather than bringing older trust back. Null while the settings cannot be read, or
   * when that happens again: a later check decides.
   */
  read(source: () => Promise<ProviderSettings | null>): Promise<ObservedSettings | null>;
  /** `trustRemoved` by the settings last observed, without a read; false while they cannot be read. */
  removed(bound: BoundGateway): boolean;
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

export function createTrustRevisions(): TrustRevisions {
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
  return {
    observe,
    async read(source) {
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
      return settings && {
        settings,
        trustHolds: (provider) => sameRevision(began, ended, provider) && sameRevision(found, now, provider),
      };
    },
    removed: (bound) => !!last && trustRemoved(bound, { trustedGateways: last }),
  };
}
