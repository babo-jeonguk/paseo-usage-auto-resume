import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { normalizeGatewayUrl, trustedUrls, type TrustedGatewayCli, type TrustedGateways } from "../shared/settings";
import { cliHome, type CliOptions } from "./cli-launch";
import { identityOf, resetIso, rolling, string, type NativeRequest } from "./native-check";
import { cliFor, providerLaunch } from "./provider-config";
import type { DaemonConfig } from "./paseo";
import { unknownCheck, type QuotaWindow, type SubscriptionCheck } from "./quota";
import { fingerprint, NATIVE_ROUTE, routeFingerprint, UNCHECKED_ROUTE, UNREAD_ROUTE } from "./session-launch";
import { finiteNumber, record } from "./usage-read";

/**
 * The route identity excludes rotating tokens but changes with the CLI, gateway base URL and
 * model, and with the model provider Codex selects, since two of them can share a base URL.
 */
export const trustedGatewayIdentity = (cli: TrustedGatewayCli, url: string | null, model: string, provider?: string) =>
  identityOf("trusted-gateway", cli, url, model, provider ?? null);

/**
 * What a check answers for the trusted gateway `identity` names, and whether it may read that
 * gateway's usage, which is asked with the gateway's key. Every gateway check goes through it first.
 * `agrees` says the session's opening does not contradict the route. A stop not observed in its
 * session cannot tell which gateway it happened on, so it verifies none; a reservation bound to
 * another route, or to none, still gets this one's identity, which decides what becomes of it. So
 * does a check whose trust or session changed while it ran; the permission holds only until the
 * caller next awaits anything.
 */
export function gatewayCheck(
  identity: string, agrees: boolean, { mode, uncertain, gatewayContext: context }: Pick<NativeRequest, "mode" | "uncertain" | "gatewayContext">,
): { check: SubscriptionCheck; readsUsage: boolean } {
  if (!agrees || uncertain || (context?.for === "planning" && !context.observed)) {
    return { check: { ...unknownCheck(), gateway: identity }, readsUsage: false };
  }
  const readsUsage = mode === "usage" && (!context || context.holds()) && (context?.for !== "delivery" || context.identity === identity);
  return { check: { auth: "subscription", status: readsUsage ? "ready" : "unknown", identity, gateway: identity }, readsUsage };
}

/** The trusted URL a configured base URL exactly matches once normalized. */
export function trustedMatch(trusted: readonly string[], raw: string | undefined): string | undefined {
  const url = raw ? normalizeGatewayUrl(raw) : null;
  return url === null ? undefined : trusted.find((entry) => entry === url);
}

const CLOUD_SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

/** Whether `env` switches on a cloud provider, which makes Claude ignore its base URL; judged as Claude judges the value. */
const claudeCloudSwitchedOn = (env: Record<string, unknown>): boolean => CLOUD_SWITCHES.some((key) => {
  const value = String(env[key] ?? "").toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
});

/** Where an administrator's Claude settings file is. Exported so the tests can point it away from the machine's own. */
export const MANAGED_SETTINGS: Partial<Record<NodeJS.Platform, string>> = {
  linux: "/etc/claude-code/managed-settings.json",
  darwin: "/Library/Application Support/ClaudeCode/managed-settings.json",
  win32: "C:\\Program Files\\ClaudeCode\\managed-settings.json",
};

/**
 * The `env` of one Claude settings file, as Claude Code 2.1.354 reads it: a UTF-8 byte order mark
 * and UTF-16LE with one are accepted, contents that are not valid JSON set nothing, a missing file
 * sets nothing, and any other read failure throws.
 */
async function settingsEnv(path: string): Promise<Record<string, unknown>> {
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return {};
    throw error;
  }
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8";
  try { return record(record(JSON.parse(new TextDecoder(encoding).decode(bytes))).env); } catch { return {}; }
}

/**
 * The base URL Claude sends requests to when started with `env` in `cwd`; undefined without one or
 * while a cloud provider is switched on. The `env` of Claude's settings files replaces the process
 * environment, the closest file last, and `claude auth status` reports neither. Without `cwd` the
 * two project files are not read.
 */
export async function claudeBaseUrl(env: NodeJS.ProcessEnv, cwd?: string): Promise<string | undefined> {
  const managed = MANAGED_SETTINGS[process.platform];
  const layers = await Promise.all([
    join(env.CLAUDE_CONFIG_DIR || join(cliHome(env), ".claude"), "settings.json"),
    ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : []),
    ...(managed ? [managed] : []),
  ].map(settingsEnv));
  const effective: Record<string, unknown> = Object.assign({}, env, ...layers);
  return claudeCloudSwitchedOn(effective) ? undefined : string(effective.ANTHROPIC_BASE_URL);
}

/**
 * The fingerprint of the base URL a Claude session is being opened on: the session's own value,
 * else its provider's or the daemon's as configured now. Later checks compare the current route
 * with it, so a configuration changed under an open session is never taken for the session's.
 */
export async function openedClaudeRoute(
  config: DaemonConfig,
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">,
): Promise<string | undefined> {
  if (cliFor(config, request.provider) !== "claude") return undefined;
  const env = { ...process.env, ...providerLaunch(config, request.provider).env, ...request.env };
  const url = await claudeBaseUrl(env, request.cwd);
  return url && routeFingerprint(url);
}

/** Codex's `config/read` result, `{ config }`, for the configuration in effect in a folder. */
export type CodexConfigReader = (command: string, args: string[], options: CliOptions) => Promise<unknown>;

const codexRouteFingerprint = (provider: string, url: string | undefined) =>
  `${routeFingerprint(url ?? "")}:${fingerprint("CODEX_PROVIDER", provider)}`;

/**
 * Where a Codex configuration sends requests: Codex's built-in provider, or a custom one by name.
 * `baseUrl` is the one configured, as written. `opening` names the route in what a session's opening
 * saves; two custom providers can share a base URL, so it names the provider too. Reservations saved
 * by earlier versions hold it, so its text must not change.
 */
export type CodexRoute =
  /** `excludesLogin`: the configuration changes how this provider signs in, or does not clearly select it. */
  | { kind: "builtin"; baseUrl: string | undefined; opening: string; excludesLogin: boolean }
  /** `envKey` is the variable that holds the provider's key, never the key. */
  | { kind: "custom"; name: string; baseUrl: string | undefined; envKey: string | undefined; opening: string };

/**
 * Interprets a configuration already read. Codex sends its built-in provider's requests to
 * `openai_base_url` and ignores a `base_url` configured for it, but either one counts as a base URL here.
 */
export function codexRoute(config: Record<string, unknown>): CodexRoute {
  const name = string(config.model_provider) ?? "openai";
  const entry = record(record(config.model_providers)[name]);
  const baseUrl = string(entry.base_url) ?? (name === "openai" ? string(config.openai_base_url) : undefined);
  const opening = name === "openai" && !baseUrl ? NATIVE_ROUTE : codexRouteFingerprint(name, baseUrl);
  if (name !== "openai") return { kind: "custom", name, baseUrl, envKey: string(entry.env_key), opening };
  const excludesLogin = (config.model_provider ?? "openai") !== "openai"
    || !!(entry.env_key || entry.experimental_bearer_token || entry.auth || entry.base_url)
    || entry.requires_openai_auth === false;
  return { kind: "builtin", baseUrl, opening, excludesLogin };
}

/** What the Codex launcher needs to start and find its configuration; credentials and overrides stay out. */
const CODEX_CONFIG_ENV = new Set([
  "PATH", "HOME", "CODEX_HOME", "CODEX_SQLITE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "USER", "LOGNAME", "TMPDIR",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "TEMP", "TMP",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
]);
const codexConfigEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(
  Object.entries(env).filter(([key]) => CODEX_CONFIG_ENV.has(process.platform === "win32" ? key.toUpperCase() : key)));

/** The configuration in effect for a provider's Codex; undefined when its command is ambiguous or it reports none. */
async function codexConfig(launchCommand: string[] | undefined, { cwd, env }: CliOptions, read: CodexConfigReader): Promise<Record<string, unknown> | undefined> {
  const [command, ...rest] = launchCommand ?? ["codex"];
  // As for a check, arbitrary command arguments are ambiguous.
  if (!command || rest.length) return undefined;
  const { config } = record(await read(command, [], { cwd, env: codexConfigEnv(env) }));
  return config && typeof config === "object" ? record(config) : undefined;
}

/**
 * The base URL of the custom model provider Codex selects outside any project, read from its
 * configuration alone; undefined for its own service or when OPENAI_BASE_URL outranks it.
 */
export async function codexBaseUrl(launchCommand: string[] | undefined, env: NodeJS.ProcessEnv, read: CodexConfigReader): Promise<string | undefined> {
  if (env.OPENAI_BASE_URL) return undefined;
  const config = await codexConfig(launchCommand, { cwd: cliHome(env), env }, read);
  if (!config) return undefined;
  const route = codexRoute(config);
  return route.kind === "custom" ? route.baseUrl : undefined;
}

/**
 * The route a Codex session is being opened on. A base URL in the environment is known without
 * asking Codex, which is started to read its configuration only for a provider that trusts a Codex
 * gateway; without the reading a gateway is never taken for the session's.
 */
export async function openedCodexRoute(
  config: DaemonConfig,
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">,
  trusted: TrustedGateways | undefined,
  read: CodexConfigReader,
): Promise<string> {
  const launch = providerLaunch(config, request.provider);
  const env = { ...process.env, ...launch.env, ...request.env };
  // Codex does not report this one, which outranks its configuration.
  if (env.OPENAI_BASE_URL) return codexRouteFingerprint("OPENAI_BASE_URL", env.OPENAI_BASE_URL);
  if (!trustedUrls(trusted, request.provider, "codex").length) return UNCHECKED_ROUTE;
  const effective = await codexConfig(launch.command, { cwd: request.cwd, env }, read);
  return effective ? codexRoute(effective).opening : UNREAD_ROUTE;
}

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
