import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { normalizeGatewayUrl, USAGE_SOURCES, type UsageSource } from "../shared/settings";

/** Subscription credentials for unattended runs; probes use their values, which are never saved. */
const AUTOMATION_TOKENS = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_ACCESS_TOKEN"] as const;
const AUTH_ENV = [
  "OPENAI_API_KEY", "CODEX_API_KEY", "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "GEMINI_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GEMINI_BASE_URL", ...AUTOMATION_TOKENS,
] as const;
// Claude's cloud switches are not secret, and their exact value matters: `0` turns one off.
const SAFE_ENV = [
  "HOME", "USERPROFILE", "USER", "PATH", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
];
/** Stands in for a credential whose value is unavailable; it cannot authenticate. */
export const PLACEHOLDER = "<present>";

/** Non-secret store selectors and credential-presence flags survive a restart; never a credential value. */
export const StoredLaunchSchema = z.object({
  env: z.record(z.string(), z.string()),
  authEnv: z.record(z.string(), z.boolean()),
  /**
   * One-way fingerprints of the session's own tokens and Claude base URL; rows saved before them
   * load without, and their values stay unavailable.
   */
  fingerprints: z.record(z.string(), z.string()).optional(),
  /**
   * What the session opened on. For Claude, the fingerprint of the base URL in effect once its
   * settings files are applied, which can differ from the session's own while a file hides that.
   * For Codex, that of its base URL and, after a colon, of its model provider. Otherwise one of the names below.
   */
  route: z.string().optional().catch(undefined),
  /** The CLI the session opened under, when it was read. Its provider can name another one since. */
  cli: z.enum(USAGE_SOURCES).optional().catch(undefined),
});
export type LaunchContext = z.infer<typeof StoredLaunchSchema>;
/** A launch as one check takes it. `uncertain`: which route the session runs on is unknown to that check; it is never saved. */
export type CheckedLaunch = LaunchContext & { uncertain?: true };
/** Automation token values a session opened with, kept in memory only. */
export type LaunchTokens = Readonly<Record<string, string>>;

const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** A one-way digest of a credential value; equal values give equal fingerprints. */
export const fingerprint = (name: string, value: string): string => hash("usage-auto-resume/token", name, value);

/** A one-way name for a base URL. One that can never be trusted, such as one with credentials, leaves nothing of itself. */
export const routeFingerprint = (url: string): string => fingerprint("ANTHROPIC_BASE_URL", normalizeGatewayUrl(url) ?? "");

export function captureLaunch(request: Pick<PluginSessionOpenRequest, "env">): LaunchContext {
  const url = request.env.ANTHROPIC_BASE_URL;
  const fingerprints = {
    ...Object.fromEntries(Object.entries(captureTokens(request)).map(([key, value]) => [key, fingerprint(key, value)])),
    ...(url ? { ANTHROPIC_BASE_URL: routeFingerprint(url) } : {}),
  };
  return {
    env: Object.fromEntries(SAFE_ENV.flatMap((key) => request.env[key] === undefined ? [] : [[key, request.env[key]!]])),
    authEnv: Object.fromEntries(AUTH_ENV.flatMap((key) => request.env[key] === undefined ? [] : [[key, !!request.env[key]]])),
    ...(Object.keys(fingerprints).length ? { fingerprints } : {}),
  };
}

/** The automation token values a session opened with. Keep them in memory only. */
export function captureTokens(request: Pick<PluginSessionOpenRequest, "env">): Record<string, string> {
  return Object.fromEntries(AUTOMATION_TOKENS.flatMap((key) => request.env[key] ? [[key, request.env[key]!]] : []));
}

/** Codex opened on its own service rather than a base URL. */
export const NATIVE_ROUTE = "native";
/** Reading the route failed as the session opened. */
export const UNREAD_ROUTE = "unread";
/** The provider trusted no Codex gateway as the session opened, so its route was not read. */
export const UNCHECKED_ROUTE = "unchecked";

/** The fingerprint of the base URL a session opened on; undefined for a login or an unknown route. */
export const gatewayRoute = (route: string | undefined): string | undefined =>
  route === NATIVE_ROUTE || route === UNREAD_ROUTE || route === UNCHECKED_ROUTE ? undefined : route;

/** The base URL's own fingerprint, as `routeFingerprint` gives it, within a gateway route of either CLI. */
export const routeUrl = (route: string | undefined): string | undefined => gatewayRoute(route)?.split(":")[0];

/** What a session's opening or a refresh of it read: its route, and the CLI its provider ran. */
export interface RouteReading { route: string | undefined; cli: UsageSource | undefined }

/**
 * Whether what a refresh brought and read agrees with what is known of its session. A login agrees
 * with anything but a gateway; what the refresh leaves out says nothing. Only Claude uses the
 * session's own Claude base URL.
 */
export function agrees(opening: LaunchContext, refresh: LaunchContext, read: RouteReading): boolean {
  const own = refresh.fingerprints?.ANTHROPIC_BASE_URL;
  if ((read.cli ?? "claude") === "claude" && own && own !== opening.fingerprints?.ANTHROPIC_BASE_URL) return false;
  if (opening.cli && read.cli && opening.cli !== read.cli) return false;
  const gateway = gatewayRoute(opening.route);
  // Codex was not asked, and the refresh left out the base URL the session itself brought.
  if (read.route === UNCHECKED_ROUTE && opening.authEnv.OPENAI_BASE_URL && refresh.authEnv.OPENAI_BASE_URL === undefined) return true;
  return gateway ? read.route === gateway
    : read.route === undefined || read.route === NATIVE_ROUTE || read.route === UNCHECKED_ROUTE;
}

/** The launch of a session known to have opened on this route. */
export const routed = (launch: LaunchContext, route: string): LaunchContext => ({ ...launch, route });

const OWN_URLS = ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"];
const withOwnUrls = <T>(into: Record<string, T>, from: Record<string, T>): Record<string, T> => Object.fromEntries([
  ...Object.entries(into).filter(([key]) => !OWN_URLS.includes(key)),
  ...Object.entries(from).filter(([key]) => OWN_URLS.includes(key)),
]);

/** `launch` with all that says which route a session runs on taken from its `opening`: the route, the CLI and the base URLs it brought. */
export function withRoute(launch: LaunchContext, opening: LaunchContext): LaunchContext {
  const { route: _route, cli: _cli, fingerprints, ...rest } = launch;
  const kept = withOwnUrls(fingerprints ?? {}, opening.fingerprints ?? {});
  return {
    ...rest, authEnv: withOwnUrls(launch.authEnv, opening.authEnv),
    ...(Object.keys(kept).length ? { fingerprints: kept } : {}),
    ...(opening.route ? { route: opening.route } : {}), ...(opening.cli ? { cli: opening.cli } : {}),
  };
}

/** All that `withRoute` takes from an opening. */
const routeEvidence = (launch: LaunchContext | undefined) =>
  [launch?.route, launch?.cli, ...OWN_URLS.flatMap((key) => [launch?.authEnv[key], launch?.fingerprints?.[key]])];

/** Whether two launches hold the same evidence of a session's route; one that lacks some of it differs. */
export const sameRoute = (left: LaunchContext | undefined, right: LaunchContext): boolean =>
  isDeepStrictEqual(routeEvidence(left), routeEvidence(right));

/**
 * Credential flags become placeholders that cannot authenticate. An automation token is restored
 * from memory, else from the daemon or provider environment, only when its value has the
 * fingerprint the session recorded; otherwise its route stays unverified.
 */
export function applyLaunch(base: NodeJS.ProcessEnv, launch: LaunchContext | undefined, tokens: LaunchTokens | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...launch?.env };
  for (const [key, present] of Object.entries(launch?.authEnv ?? {})) {
    env[key] = present ? PLACEHOLDER : "";
    const expected = present ? launch?.fingerprints?.[key] : undefined;
    if (!expected) continue;
    const value = [tokens?.[key], base[key]].find((candidate) => candidate && fingerprint(key, candidate) === expected);
    if (value) env[key] = value;
  }
  return env;
}
