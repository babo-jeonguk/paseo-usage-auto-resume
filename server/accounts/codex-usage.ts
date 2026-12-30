import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cliHome } from "./cli-launch";
import { ACCESS_TOKEN_METHODS, codexSnapshot, type CodexSnapshot } from "./codex-app-server";
import { unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { gatewayRoute, PLACEHOLDER } from "../session/session-launch";
import {
  afterBinding,
  apiCheck,
  identityOf,
  nativeHttp,
  resetIso,
  rolling,
  string,
  type NativeCheck,
} from "./native-check";
import { finiteNumber, record } from "./usage-read";
import { codexLbUsage, codexLbUsageUrl } from "./codex-lb-usage";
import { codexRoute } from "./codex-route";
import { gatewayCheck, trustedGatewayIdentity } from "./trusted-gateway";
import { normalizeGatewayUrl } from "../../shared/settings";

export type CodexDeps = {
  codex?: (
    command: string,
    args: string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => Promise<CodexSnapshot>;
  fetch?: typeof fetch;
};

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}
function jwt(value: unknown): Record<string, unknown> {
  try {
    return record(
      JSON.parse(Buffer.from(String(value).split(".")[1]!, "base64url").toString("utf8")),
    );
  } catch {
    return {};
  }
}

function codexUsage(
  usage: Record<string, unknown>,
  identity: string,
  model: string,
): SubscriptionCheck {
  const specific = record(record(usage.model_usage)[model]);
  if (specific.available === true)
    return { auth: "subscription", status: "ready", identity, windows: [] };
  if (specific.available === false)
    return {
      auth: "subscription",
      status: "limited",
      identity,
      windows: [{ id: `model:${model}`, usedPct: 100, resetAt: resetIso(specific.available_at) }],
    };
  const limit = record(usage.rate_limit);
  const windows = ["primary_window", "secondary_window"].flatMap((id) => {
    const value = record(limit[id]),
      used = finiteNumber(value.used_percent);
    return used === undefined ? [] : [{ id, usedPct: used, resetAt: resetIso(value.reset_at) }];
  });
  return rolling(windows, identity);
}

function codexRateLimits(
  response: unknown,
  accountRead: Record<string, unknown>,
  model: string,
): SubscriptionCheck {
  const limits = record(response);
  const accountId = string(limits.accountId),
    userId = string(accountRead.userId);
  const routed = string(record(accountRead.workspaceRouting).chatgptAccountId);
  if (!accountId || !userId || (routed && routed !== accountId))
    return { auth: "subscription", status: "unknown" };
  const identity = identityOf("codex", accountId, userId, model);
  const windowsOf = (bucket: Record<string, unknown>): QuotaWindow[] =>
    ["primary", "secondary"].flatMap((id) => {
      const value = record(bucket[id]),
        used = finiteNumber(value.usedPercent);
      return used === undefined
        ? []
        : [
            {
              id: `${string(bucket.limitId) ?? "codex"}:${id}`,
              usedPct: used,
              resetAt: resetIso(value.resetsAt),
            },
          ];
    });
  const shared = windowsOf(record(limits.rateLimits));
  const specific = Object.values(record(limits.rateLimitsByLimitId))
    .map(record)
    .find((entry) => entry.normalModelSlug === model);
  const windows = specific ? windowsOf(specific) : shared;
  if (limits.ordinaryUsageAllowed === true)
    return { auth: "subscription", status: "ready", identity, windows };
  // When Codex refuses ordinary usage, it does not say whether the model's own limit or the shared one is used up, so
  // the windows of both must be returned.
  if (limits.ordinaryUsageAllowed === false)
    return {
      auth: "subscription",
      status: "limited",
      identity,
      windows: specific ? [...windows, ...shared] : windows,
    };
  return rolling(windows, identity);
}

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
    if (env.CODEX_ACCESS_TOKEN === PLACEHOLDER) return unknownCheck();
    const snapshot = await codex(binary, [], options);
    const route = codexRoute(record(record(snapshot.config).config));
    if (route.kind === "builtin" && route.baseUrl) return apiCheck();
    const gateway = trustedMatch(trusted, route.baseUrl);
    if (gateway && route.kind === "custom") {
      if (!model) return { ...unknownCheck(), gateway: null };
      const identity = trustedGatewayIdentity("codex", gateway, model, route.name);
      // A missing `openedRoute` must count as agreement: a launch saved before routes were recorded has none, and its
      // reservation could otherwise not be verified.
      const { check, readsUsage } = gatewayCheck(
        identity,
        !openedRoute || openedRoute === route.opening,
        request,
      );
      // Nothing may be awaited between `gatewayCheck` and the usage request: trust removed meanwhile would not be seen,
      // and the gateway's key would be sent to a gateway that is no longer trusted.
      if (!readsUsage) return check;
      const usageUrl = codexLbUsageUrl(gateway);
      const key = route.envKey ? string(env[route.envKey]) : undefined;
      if (usageUrl && key && key !== PLACEHOLDER) {
        try {
          const usage = codexLbUsage(
            await json(usageUrl, { Authorization: `Bearer ${key}`, Accept: "application/json" }),
            identity,
            model,
          );
          if (usage.windows?.length) return { ...usage, gateway: identity };
        } catch {
          // A usage read that fails must not fail the check: the reservation can still follow the gateway's limit
          // notice.
        }
      }
      return check;
    }
    // A base URL that is not trusted must count as API billing whatever login Codex reports. Without a reported login
    // the check would otherwise end as unknown, and a reservation whose gateway is no longer trusted could wait instead
    // of being canceled.
    if (route.baseUrl) return apiCheck();
    const method = record(snapshot.authStatus).authMethod;
    if (method === "apikey") return apiCheck();
    if (method !== "chatgpt" && !ACCESS_TOKEN_METHODS.includes(method as string))
      return unknownCheck();
    const accountRead = record(snapshot.account),
      account = record(accountRead.account);
    if (account.type !== "chatgpt") return account.type ? apiCheck() : unknownCheck();
    if (route.kind === "custom" || route.excludesLogin) return apiCheck();
    // A session opened on a gateway does not run on the login configured now, and one whose route is uncertain may not
    // either, so that login must not verify the reservation.
    if (gatewayRoute(openedRoute))
      return {
        ...unknownCheck(),
        gateway: model ? trustedGatewayIdentity("codex", null, model) : null,
      };
    if (uncertain) return unknownCheck();
    if (method !== "chatgpt") {
      if (!account.planType || !model) return unknownCheck();
      return codexRateLimits(snapshot.rateLimits, accountRead, model);
    }
    const home = string(snapshot.home) ?? (env.CODEX_HOME || join(cliHome(env), ".codex"));
    const auth = record(await readJson(join(home, "auth.json")));
    if (auth.auth_mode !== "chatgpt") return unknownCheck();
    const tokens = record(auth.tokens);
    const token = string(tokens.access_token),
      accountId = string(tokens.account_id);
    if (!token || !accountId || !model) return unknownCheck();
    // When both name an email, the login in `auth.json` must be the one `account/read` described: the user may have
    // signed in to another account in between, and that account's usage would decide.
    const claims = jwt(record(tokens).id_token);
    if (string(claims.email) && string(account.email) && claims.email !== account.email)
      return unknownCheck();
    const identity = identityOf("codex", accountId, model);
    return afterBinding(identity, mode, async () => {
      const usage = await json("https://chatgpt.com/backend-api/wham/usage", {
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-Id": accountId,
        Accept: "application/json",
      });
      if (usage.account_id !== accountId) return unknownCheck();
      return codexUsage(usage, identity, model);
    });
  };

  return checkCodex;
}
