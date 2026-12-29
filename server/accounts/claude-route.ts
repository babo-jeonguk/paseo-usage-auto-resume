import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeGatewayUrl } from "../../shared/settings";
import { usesClaudeCloud } from "../session/claude-cloud";
import { gatewayRoute, PLACEHOLDER, routeFingerprint } from "../session/session-launch";
import { cliHome } from "./cli-launch";
import { string, type NativeRequest } from "./native-check";
import type { ProviderLaunch } from "./provider-config";
import { record } from "./usage-read";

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

type Source = NonNullable<ProviderLaunch["account"]>["source"];
type AuthField = "ANTHROPIC_AUTH_TOKEN" | "ANTHROPIC_API_KEY" | "CLAUDE_CODE_OAUTH_TOKEN";
type Field = "absent" | "empty" | "unavailable" | "environment" | "file" | "empty-file";

function field(name: AuthField, env: NodeJS.ProcessEnv, file: Record<string, unknown>): Field {
  if (Object.hasOwn(file, name)) return string(file[name]) ? "file" : "empty-file";
  if (!Object.hasOwn(env, name)) return "absent";
  return env[name] === PLACEHOLDER ? "unavailable" : env[name] ? "environment" : "empty";
}

type Credential = "native" | "cloud" | "stored-token" | "stored-key" | "visible-token" |
  "visible-key" | "bearer" | "file-key" | "file-bearer" | "unverified";
const positive = (f: Field) => f === "environment" || f === "file" || f === "unavailable";

function credential(source: Source, cloud: boolean, env: NodeJS.ProcessEnv, file: Record<string, unknown>): Credential {
  if (cloud) return "cloud";
  const bearer = field("ANTHROPIC_AUTH_TOKEN", env, file);
  const key = field("ANTHROPIC_API_KEY", env, file);
  const token = field("CLAUDE_CODE_OAUTH_TOKEN", env, file);
  // A file can replace an injected credential. Its secret is not an input to a native token check.
  const selected = source === "oauth_token" ? token : source === "api_key" ? key : undefined;
  if (selected === "file" || selected === "empty-file") return "unverified";
  if (source === "api_key") {
    if (positive(bearer) || positive(token)) return "unverified";
    return key === "absent" ? "stored-key" : key === "environment" ? "visible-key" : "unverified";
  }
  if (positive(bearer)) return bearer === "file" ? "file-bearer" : "bearer";
  if (positive(key)) return key === "file" ? "file-key" : "visible-key";
  if (source === "oauth_token") {
    return token === "absent" ? "stored-token" : token === "environment" ? "visible-token" : "unverified";
  }
  if (token === "file" || token === "unavailable") return "unverified";
  return token === "environment" ? "visible-token" : "native";
}

export const storedSource = (credential: Credential) =>
  credential === "stored-key" ? "api_key" as const : credential === "stored-token" ? "oauth_token" as const : undefined;

export async function readClaudeRoute(env: NodeJS.ProcessEnv, cwd?: string, source?: Source) {
  const managed = MANAGED_SETTINGS[process.platform];
  const layers = await Promise.all([
    join(env.CLAUDE_CONFIG_DIR || join(cliHome(env), ".claude"), "settings.json"),
    ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : []),
    ...(managed ? [managed] : []),
  ].map(settingsEnv));
  const fileEnv: Record<string, unknown> = Object.assign({}, ...layers);
  const effective: Record<string, unknown> = { ...env, ...fileEnv };
  const cloud = usesClaudeCloud(effective, source !== undefined);
  return {
    url: cloud ? undefined : string(effective.ANTHROPIC_BASE_URL),
    credential: source === undefined ? undefined : credential(source, cloud, env, fileEnv),
  };
}

export type ClaudeRoute = Awaited<ReturnType<typeof readClaudeRoute>>;

export type ClaudeInspection =
  | { kind: "direct" }
  | { kind: "gateway"; url: string | null; agrees: boolean };
type ClaudeBilling = ClaudeInspection | { kind: "api" } | { kind: "unavailable" };

export function claudeBilling(
  request: NativeRequest, current: ClaudeRoute, account: ProviderLaunch["account"],
): ClaudeBilling {
  const { env } = request.options;
  const { url, credential } = current;
  // Forced cloud/API billing is known without a login, including on a stop for which the opening was missed.
  if (credential === "cloud" || (account?.source === "api_key" && !url)) return { kind: "api" };

  const opened = gatewayRoute(request.openedRoute);
  let route: ClaudeInspection = { kind: "direct" };
  // Preserve the old route interpretation when a settings file or a cloud switch suppresses the environment URL.
  if (url || !env.ANTHROPIC_BASE_URL) {
    if (!request.trusted.length && (url || opened)) return { kind: "api" };
    if (url === PLACEHOLDER && !request.ownUrl) return { kind: "unavailable" };
    const effective = url === PLACEHOLDER ? request.ownUrl : url && routeFingerprint(url);
    if (effective || opened) {
      const known = (fingerprint: string | undefined) => request.trusted.find(entry => routeFingerprint(entry) === fingerprint);
      if ((effective && !known(effective)) || (opened && !known(opened))) return { kind: "api" };
      route = { kind: "gateway", url: known(effective) ?? null, agrees: effective === opened };
    }
  }

  // Trust is not proof that a selected credential exists or is the credential in effect.
  const hidden = credential === "stored-token";
  if (credential === "unverified" ||
      (route.kind === "gateway" && account?.source === "oauth_token" && !hidden))
    return { kind: "unavailable" };
  if (hidden && account?.configuredUrl &&
      (!normalizeGatewayUrl(account.configuredUrl) || /[?#]/.test(account.configuredUrl)))
    return { kind: "unavailable" };
  if (route.kind === "gateway") return route;

  // These are the existing direct-route exclusions, with ordinary-provider behavior kept intact.
  if (credential === undefined ? env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_BASE_URL
    : credential === "stored-key" || credential === "visible-key" || credential === "bearer" ||
      credential === "file-key" || credential === "file-bearer") return { kind: "api" };
  if (hidden && opened) return { kind: "unavailable" };
  return route;
}

export async function claudeBaseUrl(env: NodeJS.ProcessEnv, cwd?: string, source?: Source): Promise<string | undefined> {
  return (await readClaudeRoute(env, cwd, source)).url;
}
