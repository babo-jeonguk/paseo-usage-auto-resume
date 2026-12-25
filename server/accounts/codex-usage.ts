import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cliHome } from "./cli-launch";
import { ACCESS_TOKEN_METHODS, codexSnapshot, type CodexSnapshot } from "./codex-app-server";
import { unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { gatewayRoute, PLACEHOLDER } from "../session/session-launch";
import {
  afterBinding, apiCheck, identityOf, nativeHttp, resetIso, rolling, string,
  type NativeCheck,
} from "./native-check";
import { finiteNumber, record } from "./usage-read";
import { codexLbUsage, codexLbUsageUrl } from "./codex-lb-usage";
import { codexRoute } from "./codex-route";
import { gatewayCheck, trustedGatewayIdentity } from "./trusted-gateway";
import { normalizeGatewayUrl } from "../../shared/settings";

export type CodexDeps = {
  codex?: (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<CodexSnapshot>;
  fetch?: typeof fetch;
};

async function readJson(path: string): Promise<unknown> { return JSON.parse(await readFile(path, "utf8")); }
function jwt(value: unknown): Record<string, unknown> {
  try { return record(JSON.parse(Buffer.from(String(value).split(".")[1]!, "base64url").toString("utf8"))); }
  catch { return {}; }
}

/**
 * Credits, spending controls and the reached-limit type only say whether usage could run past a
 * window. The exact model's availability, else the 5-hour and weekly windows, decide.
 */
function codexUsage(usage: Record<string, unknown>, identity: string, model: string): SubscriptionCheck {
  const specific = record(record(usage.model_usage)[model]);
  if (specific.available === true) return { auth: "subscription", status: "ready", identity, windows: [] };
  if (specific.available === false) return {
    auth: "subscription", status: "limited", identity, windows: [{ id: `model:${model}`, usedPct: 100, resetAt: resetIso(specific.available_at) }],
  };
  const limit = record(usage.rate_limit);
  const windows = ["primary_window", "secondary_window"].flatMap((id) => {
    const value = record(limit[id]), used = finiteNumber(value.used_percent);
    return used === undefined ? [] : [{ id, usedPct: used, resetAt: resetIso(value.reset_at) }];
  });
  return rolling(windows, identity);
}

/**
 * An access token's quota as Codex's app-server reads it. The backend's own usage permission
 * decides when given; otherwise the stopped model's bucket, else the `codex` bucket, decides as
 * rolling windows do. The workspace and user name the seat; the token does not, so rotating it
 * keeps the reservation.
 */
function codexRateLimits(response: unknown, accountRead: Record<string, unknown>, model: string): SubscriptionCheck {
  const limits = record(response);
  const accountId = string(limits.accountId), userId = string(accountRead.userId);
  const routed = string(record(accountRead.workspaceRouting).chatgptAccountId);
  if (!accountId || !userId || (routed && routed !== accountId)) return { auth: "subscription", status: "unknown" };
  const identity = identityOf("codex", accountId, userId, model);
  const windowsOf = (bucket: Record<string, unknown>): QuotaWindow[] => ["primary", "secondary"].flatMap((id) => {
    const value = record(bucket[id]), used = finiteNumber(value.usedPercent);
    return used === undefined ? [] : [{ id: `${string(bucket.limitId) ?? "codex"}:${id}`, usedPct: used, resetAt: resetIso(value.resetsAt) }];
  });
  const shared = windowsOf(record(limits.rateLimits));
  const specific = Object.values(record(limits.rateLimitsByLimitId)).map(record).find((entry) => entry.normalModelSlug === model);
  const windows = specific ? windowsOf(specific) : shared;
  if (limits.ordinaryUsageAllowed === true) return { auth: "subscription", status: "ready", identity, windows };
  // The refusal does not say which bucket is used up, so either one's renewal counts.
  if (limits.ordinaryUsageAllowed === false) return { auth: "subscription", status: "limited", identity, windows: specific ? [...windows, ...shared] : windows };
  return rolling(windows, identity);
}

/** The trusted URL a configured base URL exactly matches once normalized. */
function trustedMatch(trusted: readonly string[], raw: string | undefined): string | undefined {
  const url = raw ? normalizeGatewayUrl(raw) : null;
  return url === null ? undefined : trusted.find((entry) => entry === url);
}

export function createCodexCheck(deps: CodexDeps): NativeCheck {
  const codex = deps.codex ?? codexSnapshot;
  const { json } = nativeHttp(deps.fetch ?? fetch);

  const checkCodex: NativeCheck = async (request) => {
    const { binary, options, model, mode, trusted, openedRoute, uncertain } = request;
    const env = options.env;
    // Codex's app-server reports the credential it uses; only the base URL is invisible to it.
    if (env.OPENAI_BASE_URL) return apiCheck();
    if (env.CODEX_ACCESS_TOKEN === PLACEHOLDER) return unknownCheck();
    const snapshot = await codex(binary, [], options);
    const route = codexRoute(record(record(snapshot.config).config));
    // A base URL for the built-in provider is excluded like OPENAI_BASE_URL, trusted or not.
    if (route.kind === "builtin" && route.baseUrl) return apiCheck();
    const gateway = trustedMatch(trusted, route.baseUrl);
    if (gateway && route.kind === "custom") {
      if (!model) return { ...unknownCheck(), gateway: null };
      const identity = trustedGatewayIdentity("codex", gateway, model, route.name);
      // A launch without a route, such as one saved before it was read, leaves the stop's own reading to decide.
      const { check, readsUsage } = gatewayCheck(identity, !openedRoute || openedRoute === route.opening, request);
      if (!readsUsage) return check;
      const usageUrl = codexLbUsageUrl(gateway);
      const key = route.envKey ? string(env[route.envKey]) : undefined;
      if (usageUrl && key && key !== PLACEHOLDER) {
        try {
          const usage = codexLbUsage(await json(usageUrl, { Authorization: `Bearer ${key}`, Accept: "application/json" }), identity, model);
          if (usage.windows?.length) return { ...usage, gateway: identity };
        } catch {
          // A gateway without readable usage still follows its limit notice below.
        }
      }
      return check;
    }
    // A base URL Codex names decides on its own, so removing its trust ends the route whatever login is reported.
    if (route.baseUrl) return apiCheck();
    const method = record(snapshot.authStatus).authMethod;
    if (method === "apikey") return apiCheck();
    if (method !== "chatgpt" && !ACCESS_TOKEN_METHODS.includes(method as string)) return unknownCheck();
    const accountRead = record(snapshot.account), account = record(accountRead.account);
    if (account.type !== "chatgpt") return account.type ? apiCheck() : unknownCheck();
    if (route.kind === "custom" || route.excludesLogin) return apiCheck();
    // The login configured now is not what a session opened on a gateway runs on, and may not be when that is unknown.
    if (gatewayRoute(openedRoute)) return { ...unknownCheck(), gateway: model ? trustedGatewayIdentity("codex", null, model) : null };
    if (uncertain) return unknownCheck();
    if (method !== "chatgpt") {
      // An access token's quota is read by Codex itself, which attaches the credential.
      if (!account.planType || !model) return unknownCheck();
      return codexRateLimits(snapshot.rateLimits, accountRead, model);
    }
    // The home Codex reports is the one it read; older versions leave it to the same defaults.
    const home = string(snapshot.home) ?? (env.CODEX_HOME || join(cliHome(env), ".codex"));
    const auth = record(await readJson(join(home, "auth.json")));
    if (auth.auth_mode !== "chatgpt") return unknownCheck();
    const tokens = record(auth.tokens);
    const token = string(tokens.access_token), accountId = string(tokens.account_id);
    if (!token || !accountId || !model) return unknownCheck();
    // account/read must describe the same saved login used for this read-only fetch.
    const claims = jwt(record(tokens).id_token);
    if (string(claims.email) && string(account.email) && claims.email !== account.email) return unknownCheck();
    const identity = identityOf("codex", accountId, model);
    return afterBinding(identity, mode, async () => {
      const usage = await json("https://chatgpt.com/backend-api/wham/usage", {
        Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId, Accept: "application/json",
      });
      if (usage.account_id !== accountId) return unknownCheck();
      return codexUsage(usage, identity, model);
    });
  };

  return checkCodex;
}
