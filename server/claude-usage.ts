import { createClaudeCredentialReader, type ClaudeCredentialReader } from "./claude-credentials";
import { runCli } from "./cli-launch";
import { unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { fingerprint, gatewayRoute, PLACEHOLDER, routeFingerprint } from "./session-launch";
import {
  afterBinding, apiCheck, identityOf, nativeHttp, resetIso, rolling, string,
  type NativeCheck, type NativeRequest,
} from "./native-check";
import { READ_TIMEOUT_MS, finiteNumber, record } from "./usage-read";
import { claudeBaseUrl, trustedGatewayIdentity } from "./trusted-gateway";

export type ClaudeDeps = {
  run?: typeof runCli;
  fetch?: typeof fetch;
  readClaudeCredentials?: ClaudeCredentialReader;
};

function claudeUsage(usage: Record<string, unknown>, identity: string, model: string): SubscriptionCheck {
  const windows: QuotaWindow[] = [];
  for (const [key, value] of Object.entries(usage)) {
    if (key !== "five_hour" && key !== "seven_day" && !key.startsWith("seven_day_")) continue;
    if (key.startsWith("seven_day_") && !model.toLowerCase().includes(key.slice(10))) continue;
    const window = record(value), used = finiteNumber(window.utilization);
    if (used !== undefined) windows.push({ id: key, usedPct: used, resetAt: resetIso(window.resets_at) });
  }
  if (Array.isArray(usage.limits)) for (const entry of usage.limits) {
    const limit = record(entry), scope = record(limit.scope);
    let id: string;
    if (limit.kind === "session" || limit.kind === "weekly_all") id = limit.kind === "session" ? "five_hour" : "seven_day";
    else if (limit.kind === "weekly_scoped") {
      const selected = record(scope.model), surface = record(scope.surface);
      const name = string(selected.display_name) ?? string(selected.id);
      const surfaceName = string(surface.display_name) ?? string(surface.id);
      if (surfaceName && !/^(claude[ _-]?)?code$/i.test(surfaceName)) continue;
      if (name && !model.toLowerCase().replace(/[^a-z0-9]/g, "").includes(name.toLowerCase().replace(/[^a-z0-9]/g, ""))) continue;
      if (!name && !surfaceName) return { auth: "subscription", status: "unknown", identity };
      id = name ? `seven_day_${name.toLowerCase()}` : "surface:claude-code";
    } else return { auth: "subscription", status: "unknown", identity };
    const usedPct = finiteNumber(limit.percent);
    if (usedPct === undefined) return { auth: "subscription", status: "unknown", identity };
    const index = windows.findIndex((w) => w.id === id);
    const window = { id, usedPct, resetAt: resetIso(limit.resets_at) ?? (index >= 0 ? windows[index]!.resetAt : null) };
    if (index >= 0) windows[index] = window; else windows.push(window);
  }
  return rolling(windows, identity);
}

/**
 * The answer for a session on a base URL; null leaves the ordinary checks. The route a continue
 * would take now and the one the session was opened on must both be trusted, and only when they are
 * the same does the check prove an identity. The current one is resolved from the session's own
 * value and the settings files as they are now, never from the one the session opened on. A check
 * reads those files only for a provider that trusts a gateway.
 */
async function claudeGateway({ options, model, mode, trusted, openedRoute: opened, uncertain, ownUrl }: NativeRequest): Promise<SubscriptionCheck | null> {
  const { env, cwd } = options;
  const openedRoute = gatewayRoute(opened);
  if (!trusted.length) return openedRoute ? apiCheck() : null;
  const url = await claudeBaseUrl(env, cwd);
  // A cloud provider is switched on over the base URL.
  if (!url && env.ANTHROPIC_BASE_URL) return null;
  // The session brought its own URL, which only its fingerprint can name.
  if (url === PLACEHOLDER && !ownUrl) return unknownCheck();
  const route = url === PLACEHOLDER ? ownUrl : url && routeFingerprint(url);
  if (!route && !openedRoute) return null;
  const known = (fingerprint: string | undefined) => trusted.find((entry) => routeFingerprint(entry) === fingerprint);
  if ((route && !known(route)) || (openedRoute && !known(openedRoute))) return apiCheck();
  if (!model) return unknownCheck();
  const gateway = trustedGatewayIdentity("claude", known(route) ?? null, model);
  if (route !== openedRoute || uncertain) return { ...unknownCheck(), gateway };
  return { auth: "subscription", status: mode === "identity" ? "unknown" : "ready", identity: gateway, gateway };
}

export function createClaudeCheck(deps: ClaudeDeps): NativeCheck {
  const run = deps.run ?? runCli;
  const readClaudeCredentials = deps.readClaudeCredentials ?? createClaudeCredentialReader();
  const { answer, json } = nativeHttp(deps.fetch ?? fetch);

  const checkClaude: NativeCheck = async (request) => {
    const { binary, options, model, at, mode } = request;
    const env = options.env;
    const headersFor = (token: string) => ({
      Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", Accept: "application/json",
    });
    const readUsage = (token: string, identity: string, selectedModel: string) => afterBinding(identity, mode, async () =>
      claudeUsage(await json("https://api.anthropic.com/api/oauth/usage", headersFor(token)), identity, selectedModel));
    // auth status cannot tell a gateway token from a setup token, and omits the base URL.
    const gateway = await claudeGateway(request);
    if (gateway) return gateway;
    if (env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) return apiCheck();
    // The login configured now may not be what the session runs on.
    if (request.uncertain) return unknownCheck();
    const status = record(JSON.parse(await run(binary, ["auth", "status", "--json"], { ...options, timeoutMs: READ_TIMEOUT_MS, maxBytes: 2_000_000 })));
    if (status.apiProvider === "firstParty" && status.authMethod === "oauth_token") {
      // A setup token outranks a saved login, so only its own value is ever checked.
      const token = env.CLAUDE_CODE_OAUTH_TOKEN;
      if (!token || token === PLACEHOLDER || !model) return unknownCheck();
      const headers = headersFor(token);
      const profile = await answer("https://api.anthropic.com/api/oauth/profile", headers);
      if (profile.status === 403 && record(record(record(profile.body).error).details).error_code === "oauth_scope_insufficient") {
        // Valid, but scoped to model requests: follow the notice like Antigravity, bound to this token.
        return { auth: "subscription", status: "ready", identity: identityOf("claude", fingerprint("CLAUDE_CODE_OAUTH_TOKEN", token), model) };
      }
      if (profile.status !== 200) return unknownCheck();
      const account = record(record(profile.body).account), organization = record(record(profile.body).organization);
      if (!account.uuid || !organization.uuid) return unknownCheck();
      return readUsage(token, identityOf("claude", account.uuid, organization.uuid, model), model);
    }
    if (status.authMethod !== "claude.ai" || status.apiProvider !== "firstParty") {
      return status.loggedIn === true ? apiCheck() : unknownCheck();
    }
    if (!status.subscriptionType || !status.orgId || !status.email || !model) return unknownCheck();
    const credentials = await readClaudeCredentials(env, string(status.configDirectory));
    if (!credentials?.accessToken || (credentials.expiresAt ?? 0) <= at.getTime()) return unknownCheck();
    const token = credentials.accessToken;
    const headers = headersFor(token);
    const profile = await json("https://api.anthropic.com/api/oauth/profile", headers);
    const account = record(profile.account), organization = record(profile.organization);
    if (!account.uuid || account.email !== status.email || organization.uuid !== status.orgId) return unknownCheck();
    return readUsage(token, identityOf("claude", account.uuid, organization.uuid, model), model);
  };

  return checkClaude;
}
