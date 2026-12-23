import { trustedUrls, type ProviderSettings, type TrustedGateways } from "../shared/settings";
import type { AtWrite } from "./session-freshness";
import { routeFingerprint } from "./session-launch";
import type { ResumeJob } from "./store";

type BoundGateway = Pick<ResumeJob, "provider" | "cli" | "gatewayUrl">;

/**
 * Whether these settings no longer trust the gateway a reservation is bound to. Its other URLs do
 * not matter, and a row saved without its URL never counts.
 */
export const trustRemoved = ({ provider, cli, gatewayUrl }: BoundGateway, settings: Pick<ProviderSettings, "trustedGateways">): boolean =>
  !!cli && !!gatewayUrl && !trustedUrls(settings.trustedGateways, provider, cli).some((url) => routeFingerprint(url) === gatewayUrl);

/** Notices any change to a provider's trusted gateways, including one that was undone since. */
export interface TrustRevisions {
  /** Takes the settings as they are now; null while they cannot be read. */
  observe(settings: ProviderSettings | null): void;
  /** Whether the provider's trust is still exactly as it was when this was called. */
  pin(provider: string): AtWrite;
  /** `trustRemoved` by the settings last observed, without a read; false while they cannot be read. */
  removed(bound: BoundGateway): boolean;
}

export function createTrustRevisions(): TrustRevisions {
  /** Undefined before the first settings, which change nothing. */
  let last: TrustedGateways | null | undefined;
  /** Advanced for every provider at once when the settings become unreadable or readable again. */
  let shared = 0;
  const own = new Map<string, number>();
  const revision = (provider: string) => `${shared}:${own.get(provider) ?? 0}`;
  return {
    observe(settings) {
      const next = settings && (settings.trustedGateways ?? {});
      if (last && next) {
        for (const provider of new Set([...Object.keys(last), ...Object.keys(next)])) {
          if (JSON.stringify(last[provider]) !== JSON.stringify(next[provider])) own.set(provider, (own.get(provider) ?? 0) + 1);
        }
      } else if (last !== undefined && last !== next) shared += 1;
      last = next;
    },
    pin(provider) {
      const pinned = revision(provider);
      return () => revision(provider) === pinned;
    },
    removed: (bound) => !!last && trustRemoved(bound, { trustedGateways: last }),
  };
}
