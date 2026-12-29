import { join } from "node:path";
import { createClaudeCredentialReader, type ClaudeCredentialReader } from "./claude-credentials";
import { cliHome, runCli } from "./cli-launch";
import { unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { fingerprint, gatewayRoute, PLACEHOLDER, routeFingerprint } from "../session/session-launch";
import {
  afterBinding, apiCheck, identityOf, nativeHttp, resetIso, rolling, string,
  type NativeRequest,
} from "./native-check";
import { READ_TIMEOUT_MS, finiteNumber, record } from "./usage-read";
import { readClaudeRoute } from "./claude-route";
import type { ProviderLaunch } from "./provider-config";
import { normalizeGatewayUrl } from "../../shared/settings";
import { gatewayCheck, trustedGatewayIdentity } from "./trusted-gateway";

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

async function claudeGateway(request: NativeRequest, url: string | undefined, slot?: string): Promise<SubscriptionCheck | null> {
  const { options, model, trusted, openedRoute: opened, ownUrl } = request;
  const { env } = options;
  // Claude Code ignores an `ANTHROPIC_BASE_URL` in the session's environment while a cloud provider (Bedrock, Vertex or
  // Foundry) is switched on. Such a session must not be checked as one on a gateway, even if it opened on a trusted
  // one: the caller counts it as API billing.
  if (!url && env.ANTHROPIC_BASE_URL) return null;
  const openedRoute = gatewayRoute(opened);
  if (!trusted.length) return url || openedRoute ? apiCheck() : null;
  if (url === PLACEHOLDER && !ownUrl) return unknownCheck();
  const route = url === PLACEHOLDER ? ownUrl : url && routeFingerprint(url);
  if (!route && !openedRoute) return null;
  const known = (fingerprint: string | undefined) => trusted.find((entry) => routeFingerprint(entry) === fingerprint);
  if ((route && !known(route)) || (openedRoute && !known(openedRoute))) return apiCheck();
  if (!model) return { ...unknownCheck(), gateway: null };
  const ordinary = trustedGatewayIdentity("claude", known(route) ?? null, model);
  const id = slot ? identityOf("paseo-oauth-gateway", slot, ordinary) : ordinary;
  return gatewayCheck(id, route === openedRoute, request).check;
}

export function createClaudeCheck(deps: ClaudeDeps) {
  const run = deps.run ?? runCli;
  const readClaudeCredentials = deps.readClaudeCredentials ?? createClaudeCredentialReader();
  const { answer, json } = nativeHttp(deps.fetch ?? fetch);

  const checkClaude = async (request: NativeRequest, instance?: {
    provider: string; account: NonNullable<ProviderLaunch["account"]>; stored: () => Promise<boolean>;
  }): Promise<SubscriptionCheck> => {
    const { binary, options, model, at, mode } = request;
    const env = options.env;
    const headersFor = (token: string) => ({
      Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", Accept: "application/json",
    });
    const readUsage = (token: string, identity: string, selectedModel: string) => afterBinding(identity, mode, async () =>
      claudeUsage(await json("https://api.anthropic.com/api/oauth/usage", headersFor(token)), identity, selectedModel));
    const current = await readClaudeRoute(env, options.cwd);
    const typed = instance?.account.source === "oauth_token";
    const overridden = Object.hasOwn(env, "CLAUDE_CODE_OAUTH_TOKEN");
    const hidden = typed && !overridden;
    if (typed && (current.cloud || current.otherCloud)) return apiCheck();
    if (hidden && instance.account.configuredUrl &&
        (!normalizeGatewayUrl(instance.account.configuredUrl) || /[?#]/.test(instance.account.configuredUrl))) return unknownCheck();
    const slot = hidden && model ? identityOf(
      "paseo/claude/oauth-slot/v1", instance.provider, model,
      instance.account.configuredDir ?? null, env.CLAUDE_CONFIG_DIR ?? null, env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? null,
      env.CLAUDE_CONFIG_DIR || join(cliHome(env), ".claude"),
      env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? env.CLAUDE_CONFIG_DIR ?? join(cliHome(env), ".claude"),
      instance.account.configuredUrl ? routeFingerprint(instance.account.configuredUrl) : null,
      current.url ? routeFingerprint(current.url) : null,
    ) : undefined;
    // The gateway must be checked before `claude auth status`, which reports a gateway token like a setup token and
    // leaves out the base URL.
    const gateway = await claudeGateway(request, current.url, slot);
    if (gateway) {
      if (gateway.identity && instance &&
          (hidden || (instance.account.source === "api_key" && (!env.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY === PLACEHOLDER))) &&
          !(await instance.stored())) return unknownCheck();
      return gateway;
    }
    if (instance?.account.source === "api_key" || env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL) return apiCheck();
    // `uncertain` means that the session may run on another login than the one configured now, so the configured login
    // must not decide the session's reservation.
    if (request.uncertain) return unknownCheck();
    if (typed) {
      if (env.ANTHROPIC_API_KEY) return apiCheck();
      if (current.fileAuth || gatewayRoute(request.openedRoute)) return unknownCheck();
      if (!hidden && (!env.CLAUDE_CODE_OAUTH_TOKEN || env.CLAUDE_CODE_OAUTH_TOKEN === PLACEHOLDER)) return unknownCheck();
      if (hidden) {
        if (!slot || !(await instance.stored())) return unknownCheck();
        if (request.gatewayContext?.for === "delivery" && !request.gatewayContext.identity) return unknownCheck();
        return { auth: "subscription", status: mode === "identity" ? "unknown" : "ready", identity: slot, noticeSlot: true };
      }
    }
    const status = record(JSON.parse(await run(binary, ["auth", "status", "--json"], { ...options, timeoutMs: READ_TIMEOUT_MS, maxBytes: 2_000_000 })));
    if (status.apiProvider === "firstParty" && status.authMethod === "oauth_token") {
      // Claude Code uses a setup token before a saved login, so only the value in `CLAUDE_CODE_OAUTH_TOKEN` may be
      // checked here, never the saved login.
      const token = env.CLAUDE_CODE_OAUTH_TOKEN;
      if (!token || token === PLACEHOLDER || !model) return unknownCheck();
      const headers = headersFor(token);
      const profile = await answer("https://api.anthropic.com/api/oauth/profile", headers);
      if (profile.status === 403 && record(record(record(profile.body).error).details).error_code === "oauth_scope_insufficient") {
        // Claude's API answers `oauth_scope_insufficient` to a valid setup token that may only make model requests. Its
        // usage cannot be read, so the check has to be `ready` without windows. `identity` must hold this token, so
        // that a reservation made with one token does not continue on another.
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
