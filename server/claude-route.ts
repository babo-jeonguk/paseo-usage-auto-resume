import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { cliHome } from "./cli-launch";
import { string } from "./native-check";
import type { DaemonConfig } from "./paseo";
import { cliFor, providerLaunch } from "./provider-config";
import { routeFingerprint } from "./session-launch";
import { record } from "./usage-read";

const CLOUD_SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

/** Whether `env` switches on a cloud provider, which makes Claude ignore its base URL; judged as Claude judges the value. */
const claudeCloudSwitchedOn = (env: Record<string, unknown>): boolean => CLOUD_SWITCHES.some((key) => {
  const value = String(env[key] ?? "").toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
});

/** Where an administrator's Claude settings file is. */
const MANAGED_SETTINGS: Partial<Record<NodeJS.Platform, string>> = {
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
