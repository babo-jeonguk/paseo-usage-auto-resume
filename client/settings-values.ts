import type { DiscoveredProvider } from "../shared/rpc";
import { DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import { GATEWAY_URL_MAX_CHARS, MAX_TRUSTED_GATEWAYS, normalizeGatewayUrl } from "../shared/settings";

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

export const gatewayLimitReached = (trusted: readonly string[]): boolean => trusted.length >= MAX_TRUSTED_GATEWAYS;

/**
 * The base URL a typed gateway would be saved as, or why it cannot be added; empty text is neither.
 * `suggested` is the address already offered above the field, and `editing` the one an edit started
 * from, which left as it is offers nothing and is no mistake. Only a saved address being edited can
 * become the suggested one: that replaces it, where a new entry would repeat the row above.
 */
export function gatewayDraft(
  text: string, trusted: readonly string[], suggested: string | null = null, editing: string | null = null,
): { url: string | null; problem: string | null } {
  if (!text.trim()) return { url: null, problem: null };
  const url = normalizeGatewayUrl(text);
  if (url === null) return { url: null, problem: "Enter an http(s) base URL without credentials, query or fragment." };
  if (url === editing) return { url: null, problem: null };
  if (url.length > GATEWAY_URL_MAX_CHARS) return { url: null, problem: `Enter an address of at most ${GATEWAY_URL_MAX_CHARS} characters.` };
  if (trusted.includes(url)) return { url: null, problem: "This gateway is already trusted." };
  const replacing = editing !== null && trusted.includes(editing);
  return url === suggested && !replacing ? { url: null, problem: "This gateway is already listed above." } : { url, problem: null };
}

/** What Settings stores for the typed prompt: null, the built-in one, when it is empty or the same text. */
export function promptToSave(text: string): string | null {
  const trimmed = text.trim();
  return trimmed && trimmed !== DEFAULT_CONTINUE_PROMPT ? trimmed : null;
}
