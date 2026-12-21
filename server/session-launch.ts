import { createHash } from "node:crypto";
import { z } from "zod";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { normalizeGatewayUrl } from "../shared/settings";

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
  /** One-way token fingerprints; rows saved before them load without, and their tokens stay unavailable. */
  fingerprints: z.record(z.string(), z.string()).optional(),
});
export type LaunchContext = z.infer<typeof StoredLaunchSchema>;
/** Automation token values a session opened with, kept in memory only. */
export type LaunchTokens = Readonly<Record<string, string>>;

const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** A one-way digest of a credential value; equal values give equal fingerprints. */
export const fingerprint = (name: string, value: string): string => hash("usage-auto-resume/token", name, value);

export function captureLaunch(request: Pick<PluginSessionOpenRequest, "env">): LaunchContext {
  const tokens = captureTokens(request);
  return {
    env: Object.fromEntries(SAFE_ENV.flatMap((key) => request.env[key] === undefined ? [] : [[key, request.env[key]!]])),
    authEnv: Object.fromEntries(AUTH_ENV.flatMap((key) => request.env[key] === undefined ? [] : [[key, !!request.env[key]]])),
    ...Object.keys(tokens).length
      ? { fingerprints: Object.fromEntries(Object.entries(tokens).map(([key, value]) => [key, fingerprint(key, value)])) } : {},
  };
}

/** The automation token values a session opened with. Keep them in memory only. */
export function captureTokens(request: Pick<PluginSessionOpenRequest, "env">): Record<string, string> {
  return Object.fromEntries(AUTOMATION_TOKENS.flatMap((key) => request.env[key] ? [[key, request.env[key]!]] : []));
}

/**
 * Credential flags become placeholders that cannot authenticate. An automation token is restored
 * from memory, else from the daemon or provider environment, only when its value has the
 * fingerprint the session recorded; otherwise its route stays unverified.
 */
const ROUTE_ENV = new Set(["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"]);
export function applyLaunch(base: NodeJS.ProcessEnv, launch: LaunchContext | undefined, tokens: LaunchTokens | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ...launch?.env };
  for (const [key, present] of Object.entries(launch?.authEnv ?? {})) {
    if (present && ROUTE_ENV.has(key)) {
      // Keep the current provider route when it is still a safe URL so a trusted-gateway match
      // sees its exact base URL; a removed or malformed route stays a non-matching placeholder.
      env[key] = normalizeGatewayUrl(String(base[key] ?? "")) ?? PLACEHOLDER;
      continue;
    }
    env[key] = present ? PLACEHOLDER : "";
    const expected = present ? launch?.fingerprints?.[key] : undefined;
    if (!expected) continue;
    const value = [tokens?.[key], base[key]].find((candidate) => candidate && fingerprint(key, candidate) === expected);
    if (value) env[key] = value;
  }
  return env;
}
