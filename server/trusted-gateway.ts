import { normalizeGatewayUrl, type TrustedGatewayCli, type TrustedGateways } from "../shared/settings";
import { identityOf, resetIso, rolling, string } from "./native-check";
import type { QuotaWindow, SubscriptionCheck } from "./quota";
import { finiteNumber, record } from "./usage-read";

/** A configured base URL only counts when it exactly matches one URL trusted for this CLI. */
export function trustedGatewayUrl(
  trusted: TrustedGateways | undefined,
  cli: TrustedGatewayCli,
  raw: string | undefined,
): string | null {
  const url = raw ? normalizeGatewayUrl(raw) : null;
  return url && trusted?.[cli]?.includes(url) ? url : null;
}

/** The route identity excludes rotating tokens but changes with the CLI, gateway base URL and model. */
export const trustedGatewayIdentity = (cli: TrustedGatewayCli, url: string, model: string) =>
  identityOf("trusted-gateway", cli, url, model);

/** Claude's cloud switches take precedence over a base URL and stay on their API-billing route. */
export function claudeSwitchedOn(env: NodeJS.ProcessEnv): boolean {
  return ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]
    .some((key) => !!env[key] && env[key] !== "0" && env[key]!.toLowerCase() !== "false");
}

/** codex-lb's OpenAI-compatible base exposes aggregated credit windows at /v1/usage. */
export function codexLbUsageUrl(baseUrl: string): string | null {
  const url = new URL(baseUrl);
  if (!/\/backend-api\/codex$/.test(url.pathname)) return null;
  url.pathname = url.pathname.replace(/\/backend-api\/codex$/, "/v1/usage");
  return url.toString();
}

/** Pooled five-hour and weekly credit windows from codex-lb's /v1/usage response. */
export function codexLbUsage(usage: Record<string, unknown>, identity: string, model: string): SubscriptionCheck {
  const limits = Array.isArray(usage.limits) ? usage.limits : [];
  const windows: QuotaWindow[] = [];
  for (const entry of limits) {
    const limit = record(entry);
    const filter = string(limit.model_filter);
    if (filter && filter.toLowerCase() !== model.toLowerCase()) continue;
    const max = finiteNumber(limit.max_value), current = finiteNumber(limit.current_value);
    const label = string(limit.limit_window) ?? string(limit.limit_type);
    if (max === undefined || max <= 0 || current === undefined || !label) continue;
    const window = {
      id: `codex_lb:${label}`,
      usedPct: Math.max(0, Math.min(100, (current / max) * 100)),
      resetAt: resetIso(limit.reset_at),
    };
    const index = windows.findIndex((candidate) => candidate.id === window.id);
    if (index >= 0) windows[index] = window; else windows.push(window);
  }
  return rolling(windows, identity);
}
