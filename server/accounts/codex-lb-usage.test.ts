import assert from "node:assert/strict";
import { test } from "node:test";
import { codexLbUsage, codexLbUsageUrl } from "./codex-lb-usage";

// The shape of codex-lb's GET /v1/usage (Soju06/codex-lb 8fed204, `v1_usage` in app/modules/proxy/api.py).
const limit = (fields: Record<string, unknown>) => ({
  limit_type: "credits",
  limit_window: "5h",
  max_value: 100,
  current_value: 10,
  remaining_value: 90,
  model_filter: null,
  reset_at: "2026-12-23T05:00:00Z",
  source: "api_key_limit",
  ...fields,
});
const full = { current_value: 100, remaining_value: 0 };

test("every codex-lb limit that applies counts, whatever order the response lists them in", () => {
  const shared = limit({ limit_type: "total_tokens", ...full });
  const own = limit({ limit_type: "total_tokens", model_filter: "gpt-a" });
  const tokens = limit({ limit_type: "total_tokens" }),
    cost = limit({ limit_type: "cost_usd", ...full });
  for (const limits of [
    [shared, own],
    [own, shared],
    [tokens, cost],
    [cost, tokens],
  ]) {
    const check = codexLbUsage({ limits }, "id", "gpt-a");
    assert.equal(check.status, "limited", JSON.stringify(limits));
    assert.equal(check.windows?.length, 2);
    assert.equal(new Set(check.windows?.map((window) => window.id)).size, 2);
  }
  assert.equal(
    codexLbUsage(
      { limits: [tokens, limit({ limit_type: "total_tokens", model_filter: "gpt-b", ...full })] },
      "id",
      "gpt-a",
    ).status,
    "ready",
    "another model's limit does not apply",
  );
});

test("codex-lb's pool counts beside the key's own limits, and once when it is mirrored", () => {
  const pool = limit({ source: "aggregate", ...full });
  const own = limit({});
  assert.equal(
    codexLbUsage({ limits: [own], upstream_limits: [pool] }, "id", "gpt-a").status,
    "limited",
    "the key has room but its pool does not",
  );
  const mirrored = codexLbUsage({ limits: [pool], upstream_limits: [pool] }, "id", "gpt-a");
  assert.deepEqual([mirrored.status, mirrored.windows?.length], ["limited", 1]);
  assert.equal(
    codexLbUsage({ limits: [pool] }, "id", "gpt-a").status,
    "limited",
    "an older response has only the mirror",
  );
});

test("a used-up monthly pool window of other accounts does not hold a pool with weekly capacity", () => {
  const weekly = limit({ source: "aggregate", limit_window: "7d" });
  const monthly = limit({ source: "aggregate", limit_window: "monthly", ...full });
  assert.equal(
    codexLbUsage({ limits: [], upstream_limits: [weekly, monthly] }, "id", "gpt-a").status,
    "ready",
  );
  assert.equal(
    codexLbUsage({ limits: [], upstream_limits: [monthly] }, "id", "gpt-a").status,
    "limited",
  );
  assert.equal(
    codexLbUsage(
      { limits: [limit({ limit_window: "monthly", ...full })], upstream_limits: [weekly] },
      "id",
      "gpt-a",
    ).status,
    "limited",
    "the key's own monthly limit does",
  );
});

test("only codex-lb's Codex path has a usage endpoint, on the same origin", () => {
  assert.equal(
    codexLbUsageUrl("http://codex-lb:2455/backend-api/codex"),
    "http://codex-lb:2455/v1/usage",
  );
  assert.equal(codexLbUsageUrl("https://host/lb/backend-api/codex"), "https://host/lb/v1/usage");
  assert.equal(codexLbUsageUrl("https://gateway.example/v1"), null);
});
