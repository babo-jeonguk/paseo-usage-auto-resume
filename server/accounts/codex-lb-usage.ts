import { resetIso, rolling, string } from "./native-check";
import type { QuotaWindow, SubscriptionCheck } from "./quota";
import { finiteNumber, record } from "./usage-read";

export function codexLbUsageUrl(baseUrl: string): string | null {
  const url = new URL(baseUrl);
  if (!/\/backend-api\/codex$/.test(url.pathname)) return null;
  url.pathname = url.pathname.replace(/\/backend-api\/codex$/, "/v1/usage");
  return url.toString();
}

/**
 * codex-lb (seen at 8fed204) reports a key's own limits in `limits` and those of its account pool in `upstream_limits`.
 * Both apply, so neither may replace the other. For a key without limits of its own, `limits` only repeats the pool's.
 */
export function codexLbUsage(
  usage: Record<string, unknown>,
  identity: string,
  model: string,
): SubscriptionCheck {
  const entries = (value: unknown) => (Array.isArray(value) ? value.map(record) : []);
  const fromPool = (limit: Record<string, unknown>) => limit.source === "aggregate";
  const limits = entries(usage.limits),
    upstream = entries(usage.upstream_limits);
  const pool = upstream.length ? upstream : limits.filter(fromPool);
  const others = pool.some((limit) => limit.limit_window !== "monthly");
  const applicable = [
    ...limits.filter((limit) => !fromPool(limit)),
    ...pool.filter((limit) => !others || limit.limit_window !== "monthly"),
  ];
  const windows = applicable.flatMap((limit): QuotaWindow[] => {
    const filter = string(limit.model_filter);
    if (filter && filter.toLowerCase() !== model.toLowerCase()) return [];
    const max = finiteNumber(limit.max_value),
      current = finiteNumber(limit.current_value);
    const type = string(limit.limit_type),
      span = string(limit.limit_window);
    if (max === undefined || max <= 0 || current === undefined || !(type ?? span)) return [];
    return [
      {
        id: ["codex_lb", fromPool(limit) ? "pool" : "key", type, span, filter]
          .filter(Boolean)
          .join(":"),
        usedPct: Math.max(0, Math.min(100, (current / max) * 100)),
        resetAt: resetIso(limit.reset_at),
      },
    ];
  });
  return rolling(windows, identity);
}
