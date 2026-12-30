import type { DiscoveredProvider } from "../../shared/rpc";
import { DEFAULT_CONTINUE_PROMPT } from "../../shared/prompt";
import type { ProviderChoice } from "../../shared/settings";

export const PROVIDER_CHOICE_LABELS: Record<ProviderChoice, string> = {
  automatic: "Automatic",
  manual: "Manual",
  off: "Off",
};

export function sortProviders(providers: readonly DiscoveredProvider[]): DiscoveredProvider[] {
  const rank = (provider: DiscoveredProvider) => (provider.id === provider.cli ? 0 : 1);
  return [...providers].sort(
    (left, right) => rank(left) - rank(right) || left.label.localeCompare(right.label),
  );
}

export function providerHint(provider: DiscoveredProvider, pending: number): string {
  return [
    provider.id,
    provider.account,
    pending ? `${pending} pending reservation${pending === 1 ? "" : "s"}` : null,
    provider.paseoEnabled ? null : "off in Paseo",
  ]
    .filter(Boolean)
    .join(" · ");
}

export const trustedGatewaysLabel = (count: number): string =>
  count ? `Trusted gateways (${count})` : "Trusted gateways";

export function promptToSave(text: string): string | null {
  const trimmed = text.trim();
  return trimmed && trimmed !== DEFAULT_CONTINUE_PROMPT ? trimmed : null;
}
