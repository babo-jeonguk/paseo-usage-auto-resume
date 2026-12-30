import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { normalizeGatewayUrl, USAGE_SOURCES, type UsageSource } from "../../shared/settings";
import { addedCloudSwitches, cloudSwitches, switchedOn } from "./claude-cloud";

const AUTOMATION_TOKENS = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_ACCESS_TOKEN"] as const;
const AUTH_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "GEMINI_API_KEY",
  "AGY_ADC_AUTH",
  "GOOGLE_GEMINI_BASE_URL",
  ...AUTOMATION_TOKENS,
] as const;
export const PLAIN_SELECTION = "ordinary";
export const UNREAD_SELECTION = "unread-instance";
export const UNSEEN_SELECTION = "unseen-instance";
export const UNCLASSIFIED_SELECTION = "unclassified-opening";
const selectionValue = z.union([
  z.literal(PLAIN_SELECTION),
  z.literal(UNREAD_SELECTION),
  z.string().regex(/^[a-f0-9]{64}$/),
]);
const SelectionSchema = z
  .union([selectionValue, z.literal(UNCLASSIFIED_SELECTION)])
  .optional()
  .catch(UNREAD_SELECTION);
export const StopSelectionSchema = z
  .union([selectionValue, z.literal(UNSEEN_SELECTION)])
  .optional()
  .catch(UNREAD_SELECTION);
type SelectionKind = "absent" | "ordinary" | "unread" | "unseen" | "unclassified" | "digest";

function selectionKind(selection: string | undefined): SelectionKind {
  switch (selection) {
    case undefined:
      return "absent";
    case PLAIN_SELECTION:
      return "ordinary";
    case UNREAD_SELECTION:
      return "unread";
    case UNSEEN_SELECTION:
      return "unseen";
    case UNCLASSIFIED_SELECTION:
      return "unclassified";
    default:
      return "digest";
  }
}

export function isAddedSelection(selection: string | undefined): boolean {
  const kind = selectionKind(selection);
  return kind === "digest" || kind === "unread" || kind === "unseen";
}

export function isSelectionDigest(selection: string | undefined): selection is string {
  return selectionKind(selection) === "digest";
}

/** A negative stop pin is not a binding a later stop may complete. */
export function isUnavailableSelection(selection: string | undefined): boolean {
  const kind = selectionKind(selection);
  return kind === "unread" || kind === "unseen";
}

/** An unclassified actual opening is unreadable for a known added provider, not absent. */
export function selectedAtOpening(selection: string | undefined): string | undefined {
  return selectionKind(selection) === "unclassified" ? UNREAD_SELECTION : selection;
}
const addedSwitch = (key: string) => (addedCloudSwitches as readonly string[]).includes(key);
// Claude's cloud switches are not secret. Their on/off state matters: `0` turns one off.
const SAFE_ENV = [
  "HOME",
  "USERPROFILE",
  "USER",
  "PATH",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  ...cloudSwitches,
];
export const PLACEHOLDER = "<present>";

/**
 * This is saved with a reservation, so it must never hold a credential's value, only presence flags and fingerprints.
 */
export const StoredLaunchSchema = z.object({
  env: z.record(z.string(), z.string()),
  authEnv: z.record(z.string(), z.boolean()),
  fingerprints: z.record(z.string(), z.string()).optional(),
  route: z.string().optional().catch(undefined),
  selection: SelectionSchema,
  cli: z.enum(USAGE_SOURCES).optional().catch(undefined),
});
export type LaunchContext = z.infer<typeof StoredLaunchSchema>;
export type LaunchTokens = Readonly<Record<string, string>>;

const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export const fingerprint = (name: string, value: string): string =>
  hash("usage-auto-resume/token", name, value);

/**
 * A URL that can never be trusted, such as one with credentials, must be left out of the hash completely, so that
 * nothing of its credentials is saved.
 */
export const routeFingerprint = (url: string): string =>
  fingerprint("ANTHROPIC_BASE_URL", normalizeGatewayUrl(url) ?? "");

export function captureLaunch(request: Pick<PluginSessionOpenRequest, "env">): LaunchContext {
  const url = request.env.ANTHROPIC_BASE_URL;
  const fingerprints = {
    ...Object.fromEntries(
      Object.entries(captureTokens(request)).map(([key, value]) => [key, fingerprint(key, value)]),
    ),
    ...(url ? { ANTHROPIC_BASE_URL: routeFingerprint(url) } : {}),
  };
  return {
    env: Object.fromEntries(
      SAFE_ENV.flatMap((key) => {
        const value = request.env[key];
        return value === undefined
          ? []
          : [[key, addedSwitch(key) ? (switchedOn(value) ? "1" : "0") : value]];
      }),
    ),
    authEnv: Object.fromEntries(
      AUTH_ENV.flatMap((key) =>
        request.env[key] === undefined ? [] : [[key, !!request.env[key]]],
      ),
    ),
    ...(Object.keys(fingerprints).length ? { fingerprints } : {}),
  };
}

export function captureTokens(
  request: Pick<PluginSessionOpenRequest, "env">,
): Record<string, string> {
  return Object.fromEntries(
    AUTOMATION_TOKENS.flatMap((key) => (request.env[key] ? [[key, request.env[key]!]] : [])),
  );
}

export const NATIVE_ROUTE = "native";
export const UNREAD_ROUTE = "unread";
export const UNCHECKED_ROUTE = "unchecked";

export const gatewayRoute = (route: string | undefined): string | undefined =>
  route === NATIVE_ROUTE || route === UNREAD_ROUTE || route === UNCHECKED_ROUTE ? undefined : route;

export const routeUrl = (route: string | undefined): string | undefined =>
  gatewayRoute(route)?.split(":")[0];

export interface RouteReading {
  route: string | undefined;
  cli: UsageSource | undefined;
  selection?: string;
}

export function compareSelections(
  left: string | undefined,
  right: string | undefined,
): "same" | "different" | "unknown" {
  // A failed read of the provider kind must not add a new conflict on the ordinary path.
  if (selectionKind(left) === "unclassified" || selectionKind(right) === "unclassified") {
    const other = selectionKind(left) === "unclassified" ? right : left;
    return isAddedSelection(other) ? "unknown" : "same";
  }
  if (isUnavailableSelection(left) || isUnavailableSelection(right)) return "unknown";
  if (left === right) return "same";
  if (selectionKind(left) === "absent" || selectionKind(right) === "absent")
    return selectionKind(left ?? right) === "ordinary" ? "same" : "unknown";
  return "different";
}

export function agrees(
  opening: LaunchContext,
  refresh: LaunchContext,
  read: RouteReading,
): boolean {
  if (compareSelections(opening.selection, read.selection) !== "same") return false;
  const own = refresh.fingerprints?.ANTHROPIC_BASE_URL;
  if (
    (read.cli ?? "claude") === "claude" &&
    own &&
    own !== opening.fingerprints?.ANTHROPIC_BASE_URL
  )
    return false;
  const gateway = gatewayRoute(opening.route);
  if (
    read.route === UNCHECKED_ROUTE &&
    opening.authEnv.OPENAI_BASE_URL &&
    refresh.authEnv.OPENAI_BASE_URL === undefined
  )
    return true;
  return gateway
    ? read.route === gateway
    : read.route === undefined || read.route === NATIVE_ROUTE || read.route === UNCHECKED_ROUTE;
}

export const routed = (launch: LaunchContext, route: string): LaunchContext => ({
  ...launch,
  route,
});

const OWN_URLS = ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"];
const withOwnUrls = <T>(into: Record<string, T>, from: Record<string, T>): Record<string, T> =>
  Object.fromEntries([
    ...Object.entries(into).filter(([key]) => !OWN_URLS.includes(key)),
    ...Object.entries(from).filter(([key]) => OWN_URLS.includes(key)),
  ]);

export function withRoute(launch: LaunchContext, opening: LaunchContext): LaunchContext {
  const { route: _route, cli: _cli, selection: _selection, fingerprints, ...rest } = launch;
  const kept = withOwnUrls(fingerprints ?? {}, opening.fingerprints ?? {});
  return {
    ...rest,
    authEnv: withOwnUrls(launch.authEnv, opening.authEnv),
    ...(Object.keys(kept).length ? { fingerprints: kept } : {}),
    ...(opening.route ? { route: opening.route } : {}),
    ...(opening.cli ? { cli: opening.cli } : {}),
    ...(opening.selection ? { selection: opening.selection } : {}),
  };
}

const routeEvidence = (launch: LaunchContext | undefined) => [
  launch?.route,
  launch?.cli,
  launch?.selection,
  ...OWN_URLS.flatMap((key) => [launch?.authEnv[key], launch?.fingerprints?.[key]]),
];

export const sameRoute = (left: LaunchContext | undefined, right: LaunchContext): boolean =>
  isDeepStrictEqual(routeEvidence(left), routeEvidence(right));

export function applyLaunch(
  base: NodeJS.ProcessEnv,
  launch: LaunchContext | undefined,
  tokens: LaunchTokens | undefined,
): NodeJS.ProcessEnv {
  const own = Object.entries(launch?.env ?? {}).filter(
    ([key]) => !addedSwitch(key) || isAddedSelection(launch?.selection),
  );
  const env: NodeJS.ProcessEnv = { ...base, ...Object.fromEntries(own) };
  for (const [key, present] of Object.entries(launch?.authEnv ?? {})) {
    env[key] = present ? PLACEHOLDER : "";
    const expected = present ? launch?.fingerprints?.[key] : undefined;
    if (!expected) continue;
    const value = [tokens?.[key], base[key]].find(
      (candidate) => candidate && fingerprint(key, candidate) === expected,
    );
    if (value) env[key] = value;
  }
  return env;
}
