import type { DiscoveredProvider } from "../shared/rpc";
import { DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { normalizeGatewayUrl } from "../shared/settings";

/** The CLI's own provider first, then the ones built on it by name. */
export function sortProviders(providers: readonly DiscoveredProvider[]): DiscoveredProvider[] {
  const rank = (provider: DiscoveredProvider) => (provider.id === provider.cli ? 0 : 1);
  return [...providers].sort((left, right) => rank(left) - rank(right) || left.label.localeCompare(right.label));
}

/** ID, the account it signs in as, and what is waiting on it, for a provider's switch. */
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

/** The title of a provider's collapsed trusted gateways, with a count only when it has some. */
export const trustedGatewaysLabel = (count: number): string => (count ? `Trusted gateways (${count})` : "Trusted gateways");

/** The base URL a typed gateway would be saved as, or why it cannot be added; empty text is neither. */
export function gatewayDraft(text: string, trusted: readonly string[]): { url: string | null; problem: string | null } {
  if (!text.trim()) return { url: null, problem: null };
  const url = normalizeGatewayUrl(text);
  if (url === null) return { url: null, problem: "Enter an http(s) base URL without credentials, query or fragment." };
  return trusted.includes(url) ? { url: null, problem: "This gateway is already trusted." } : { url, problem: null };
}

/** What Settings stores for the typed prompt: null, the built-in one, when it is empty or the same text. */
export function promptToSave(text: string): string | null {
  const trimmed = text.trim();
  return trimmed && trimmed !== DEFAULT_CONTINUE_PROMPT ? trimmed : null;
}
