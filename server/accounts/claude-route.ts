import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cliHome } from "./cli-launch";
import { string } from "./native-check";
import { record } from "./usage-read";

const CLOUD_SWITCHES = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

const claudeCloudSwitchedOn = (env: Record<string, unknown>): boolean => CLOUD_SWITCHES.some((key) => {
  const value = String(env[key] ?? "").toLowerCase();
  return value !== "" && value !== "0" && value !== "false";
});

const MANAGED_SETTINGS: Partial<Record<NodeJS.Platform, string>> = {
  linux: "/etc/claude-code/managed-settings.json",
  darwin: "/Library/Application Support/ClaudeCode/managed-settings.json",
  win32: "C:\\Program Files\\ClaudeCode\\managed-settings.json",
};

/** As Claude Code 2.1.354 reads a settings file: a UTF-8 byte order mark, and UTF-16LE with one, are accepted. */
async function settingsEnv(path: string): Promise<Record<string, unknown>> {
  let bytes: Buffer;
  try { bytes = await readFile(path); } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return {};
    throw error;
  }
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8";
  try { return record(record(JSON.parse(new TextDecoder(encoding).decode(bytes))).env); } catch { return {}; }
}

export async function readClaudeRoute(env: NodeJS.ProcessEnv, cwd?: string) {
  const managed = MANAGED_SETTINGS[process.platform];
  const layers = await Promise.all([
    join(env.CLAUDE_CONFIG_DIR || join(cliHome(env), ".claude"), "settings.json"),
    ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : []),
    ...(managed ? [managed] : []),
  ].map(settingsEnv));
  const fileEnv: Record<string, unknown> = Object.assign({}, ...layers);
  const effective: Record<string, unknown> = { ...env, ...fileEnv };
  const cloud = claudeCloudSwitchedOn(effective);
  return {
    url: cloud ? undefined : string(effective.ANTHROPIC_BASE_URL),
    cloud,
    otherCloud: ["CLAUDE_CODE_USE_MANTLE", "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD"]
      .some(key => !["", "false", "0"].includes(String(effective[key] ?? "").toLowerCase())),
    fileAuth: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"].some(key => Object.hasOwn(fileEnv, key)),
  };
}

export async function claudeBaseUrl(env: NodeJS.ProcessEnv, cwd?: string): Promise<string | undefined> {
  return (await readClaudeRoute(env, cwd)).url;
}
