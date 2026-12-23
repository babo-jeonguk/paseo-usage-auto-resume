import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cliHome, talkToCli } from "./cli-launch";
import { unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { gatewayRoute, PLACEHOLDER } from "./session-launch";
import {
  afterBinding, apiCheck, identityOf, nativeHttp, resetIso, rolling, string,
  type NativeCheck,
} from "./native-check";
import { READ_TIMEOUT_MS, finiteNumber, record } from "./usage-read";
import {
  codexLbUsage, codexLbUsageUrl, codexRoute, selectedCodexProvider, trustedGatewayIdentity, trustedMatch, type CodexConfigReader,
} from "./trusted-gateway";

/** Codex auth methods that name an access token rather than a saved ChatGPT login. */
const ACCESS_TOKEN_METHODS = ["personalAccessToken", "agentIdentity"];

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

const INITIALIZE = { id: 1, method: "initialize", params: { clientInfo: { name: "usage_auto_resume_status", version: "1.0" } } };

/** How long reading the configuration of a session being opened may take. */
const CONFIG_TIMEOUT_MS = 10_000;

/** Reads only the configuration in effect, in an app-server session of its own; no account, login or usage is asked for. */
export const readCodexConfig: CodexConfigReader = (command, args, options) =>
  talkToCli<Record<string, unknown>>(command, [...args, "app-server", "--stdio"],
    { ...options, timeoutMs: CONFIG_TIMEOUT_MS, maxBytes: 2_000_000 }, INITIALIZE,
    (frame, send) => {
      if (frame.id !== 1 && frame.id !== 2) return undefined;
      if (frame.error) throw new Error("Unsupported status");
      if (frame.id === 2) return record(frame.result);
      send({ method: "initialized" });
      send({ id: 2, method: "config/read", params: { cwd: options.cwd, includeLayers: false } });
      return undefined;
    });

interface CodexSnapshot {
  account: unknown;
  config: unknown;
  /** `codexHome` from the initialize response, where this Codex keeps its login. */
  home?: unknown;
  /** `getAuthStatus` without tokens; undefined when Codex refused it. */
  authStatus?: unknown;
  /** `account/rateLimits/read`, asked only of an access token; undefined when refused. */
  rateLimits?: unknown;
}

/**
 * Read configuration, account and auth method without creating a thread or refreshing the login,
 * all in one app-server session; an access token also gets its rate limits there. Loading a
 * legacy agent-identity token registers an agent task, as the agent's own runs do.
 */
function codexSnapshot(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }): Promise<CodexSnapshot> {
  const responses = new Map<number, unknown>();
  // Requests a Codex may refuse: their answer is read as missing, never as a failed probe.
  const optional = new Set([4, 5]);
  let wanted = [2, 3, 4];
  return talkToCli<CodexSnapshot>(command, [...args, "app-server", "--stdio"],
    { ...options, timeoutMs: READ_TIMEOUT_MS, maxBytes: 2_000_000 },
    INITIALIZE,
    (frame, send) => {
      if (typeof frame.id !== "number") return undefined;
      if (frame.error && !optional.has(frame.id)) throw new Error("Unsupported status");
      responses.set(frame.id, frame.error ? undefined : frame.result);
      if (frame.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "account/read", params: { refreshToken: false } });
        send({ id: 3, method: "config/read", params: { cwd: options.cwd, includeLayers: false } });
        send({ id: 4, method: "getAuthStatus", params: { includeToken: false, refreshToken: false } });
      }
      if (frame.id === 4 && ACCESS_TOKEN_METHODS.includes(record(frame.result).authMethod as string)) {
        wanted = [...wanted, 5];
        send({ id: 5, method: "account/rateLimits/read" });
      }
      if (!wanted.every((id) => responses.has(id))) return undefined;
      return {
        account: responses.get(2), config: responses.get(3), home: record(responses.get(1)).codexHome,
        authStatus: responses.get(4), rateLimits: responses.get(5),
      };
    });
}

export function createCodexCheck(deps: CodexDeps): NativeCheck {
  const codex = deps.codex ?? codexSnapshot;
  const { json } = nativeHttp(deps.fetch ?? fetch);

  const checkCodex: NativeCheck = async (request) => {
    const { binary, options, model, mode, trusted, openedRoute, uncertain, binding } = request;
    const env = options.env;
    // Codex's app-server reports the credential it uses; only the base URL is invisible to it.
    if (env.OPENAI_BASE_URL) return apiCheck();
    if (env.CODEX_ACCESS_TOKEN === PLACEHOLDER) return unknownCheck();
    const snapshot = await codex(binary, [], options);
    const resolved = record(record(snapshot.config).config);
    const { name: providerName, configured } = selectedCodexProvider(resolved);
    // Codex sends its built-in provider's requests to `openai_base_url` and ignores a `base_url`
    // configured for it. Either one is excluded like OPENAI_BASE_URL, trusted or not.
    if (providerName === "openai" && (string(resolved.openai_base_url) || string(configured.base_url))) return apiCheck();
    const gateway = trustedMatch(trusted, string(configured.base_url));
    if (gateway) {
      if (!model) return unknownCheck();
      const identity = trustedGatewayIdentity("codex", gateway, model, providerName);
      // A launch without a route, such as one saved before it was read, leaves the stop's own reading to decide.
      if (uncertain || (openedRoute && openedRoute !== codexRoute(resolved))) return { ...unknownCheck(), gateway: identity };
      // Usage is asked with the gateway's key, so never of one the reservation being delivered is not bound to.
      const elsewhere = binding !== undefined && binding.identity !== identity;
      if (mode === "identity" || elsewhere) return { auth: "subscription", status: "unknown", identity, gateway: identity };
      const usageUrl = codexLbUsageUrl(gateway);
      const envKey = string(configured.env_key);
      const key = envKey ? string(env[envKey]) : undefined;
      if (usageUrl && key && key !== PLACEHOLDER) {
        try {
          const usage = await json(usageUrl, { Authorization: `Bearer ${key}`, Accept: "application/json" });
          const check = codexLbUsage(usage, identity, model);
          if (check.windows?.length) return { ...check, gateway: identity };
        } catch {
          // A gateway without readable usage still follows its limit notice below.
        }
      }
      return { auth: "subscription", status: "ready", identity, gateway: identity };
    }
    // A base URL Codex names decides on its own, so removing its trust ends the route whatever login is reported.
    if (string(configured.base_url)) return apiCheck();
    const method = record(snapshot.authStatus).authMethod;
    if (method === "apikey") return apiCheck();
    if (method !== "chatgpt" && !ACCESS_TOKEN_METHODS.includes(method as string)) return unknownCheck();
    const accountRead = record(snapshot.account), account = record(accountRead.account);
    if (account.type !== "chatgpt") return account.type ? apiCheck() : unknownCheck();
    if ((resolved.model_provider ?? "openai") !== "openai") return apiCheck();
    const provider = record(record(resolved.model_providers).openai);
    if (provider.env_key || provider.experimental_bearer_token || provider.auth || provider.base_url ||
      provider.requires_openai_auth === false) return apiCheck();
    // The login configured now is not what a session opened on a gateway runs on, and may not be when that is unknown.
    if (gatewayRoute(openedRoute)) return { ...unknownCheck(), ...(model ? { gateway: trustedGatewayIdentity("codex", null, model) } : {}) };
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
