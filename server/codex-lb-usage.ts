import { resetIso, rolling, string } from "./native-check";
import type { QuotaWindow, SubscriptionCheck } from "./quota";
import { finiteNumber, record } from "./usage-read";

/** codex-lb's OpenAI-compatible base exposes aggregated credit windows at /v1/usage. */
export function codexLbUsageUrl(baseUrl: string): string | null {
  const url = new URL(baseUrl);
  if (!/\/backend-api\/codex$/.test(url.pathname)) return null;
  url.pathname = url.pathname.replace(/\/backend-api\/codex$/, "/v1/usage");
  return url.toString();
}

/**
 * The limits codex-lb's /v1/usage applies to `model`: the key's own in `limits`, and its account
 * pool's in `upstream_limits`, which `limits` only mirrors for a key without its own. Each one
 * applies on its own, so limits that share a window never replace each other.
 */
export function codexLbUsage(usage: Record<string, unknown>, identity: string, model: string): SubscriptionCheck {
  const entries = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
  const fromPool = (limit: Record<string, unknown>) => limit.source === "aggregate";
  const limits = entries(usage.limits), upstream = entries(usage.upstream_limits);
  const pool = upstream.length ? upstream : limits.filter(fromPool);
  // The pool's monthly window covers only its accounts on monthly plans; the others still have capacity.
  const others = pool.some((limit) => limit.limit_window !== "monthly");
  const applicable = [
    ...limits.filter((limit) => !fromPool(limit)),
    ...pool.filter((limit) => !others || limit.limit_window !== "monthly"),
  ];
  const windows = applicable.flatMap((limit): QuotaWindow[] => {
    const filter = string(limit.model_filter);
    if (filter && filter.toLowerCase() !== model.toLowerCase()) return [];
    const max = finiteNumber(limit.max_value), current = finiteNumber(limit.current_value);
    const type = string(limit.limit_type), span = string(limit.limit_window);
    if (max === undefined || max <= 0 || current === undefined || !(type ?? span)) return [];
    return [{
      id: ["codex_lb", fromPool(limit) ? "pool" : "key", type, span, filter].filter(Boolean).join(":"),
      usedPct: Math.max(0, Math.min(100, (current / max) * 100)),
      resetAt: resetIso(limit.reset_at),
    }];
  });
  return rolling(windows, identity);
}
