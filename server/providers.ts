import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "./paseo-types";
import { accountDirectoryOverride, cliFor, providerLaunch, type DaemonConfig } from "./provider-config";
import type { DiscoveredProvider } from "../shared/rpc";
import { GATEWAY_URL_MAX_CHARS, normalizeGatewayUrl, type TrustedGatewayCli, type UsageSource } from "../shared/settings";
import { readCodexConfig } from "./codex-usage";
import { throwIfConnectionClosed } from "./connection";
import { claudeCloudSwitchedOn, codexBaseUrl, type CodexConfigReader } from "./trusted-gateway";

type ProvidersApi = Pick<PaseoApi, "config" | "providers">;

/** Each provider's current name in Paseo, from its provider snapshot alone: no account or usage probe. */
export async function providerLabels(api: Pick<PaseoApi, "providers">): Promise<Map<string, string>> {
  let entries: Array<{ provider: string; label?: string | null }>;
  try {
    ({ entries } = await api.providers.snapshot());
  } catch (error) {
    // A snapshot this daemon cannot give falls back to built-in names; a closed connection
    // would misname every row, so the caller's read stops.
    throwIfConnectionClosed(error);
    entries = [];
  }
  return new Map(entries.flatMap((entry) => {
    const label = entry.label?.trim();
    return label ? [[entry.provider, label] as const] : [];
  }));
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function jwtClaims(token: unknown): unknown {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

/** Claude Code records the signed-in account in `.claude.json`: in the config dir when set, else the home. */
async function claudeEmail(configDir: string | null): Promise<string | null> {
  const file = configDir ? join(configDir, ".claude.json") : join(homedir(), ".claude.json");
  return text(field(field(await readJson(file), "oauthAccount"), "emailAddress"));
}

/** Reads only the email claims of the Codex login, in the order Paseo's Codex usage source labels it. */
async function codexEmail(codexHome: string): Promise<string | null> {
  const tokens = field(await readJson(join(codexHome, "auth.json")), "tokens");
  const access = jwtClaims(field(tokens, "access_token"));
  const id = jwtClaims(field(tokens, "id_token"));
  return (
    text(field(field(access, "https://api.openai.com/profile"), "email")) ??
    text(field(access, "email")) ??
    text(field(field(id, "https://api.openai.com/profile"), "email")) ??
    text(field(id, "email"))
  );
}

/** The email a provider of this CLI signs in as, or null when it cannot be read. */
async function providerEmail(config: DaemonConfig, provider: string, source: UsageSource): Promise<string | null> {
  switch (source) {
    case "codex": {
      const codexHome = accountDirectoryOverride(config, provider, "codex", process.env) ?? join(homedir(), ".codex");
      return await codexEmail(codexHome);
    }
    case "claude":
      return await claudeEmail(accountDirectoryOverride(config, provider, "claude", process.env));
    // Antigravity and OpenCode have no email this plugin can read.
    case "antigravity":
    case "opencode":
      return null;
  }
}

/** Every provider the daemon knows that runs Claude, Codex, Antigravity, or OpenCode, with the account it signs in as. */
export async function discoverProviders(api: ProvidersApi): Promise<DiscoveredProvider[]> {
  const [{ entries }, { config }] = await Promise.all([api.providers.snapshot(), api.config.get()]);
  const found = entries.flatMap((entry) => {
    const cli = cliFor(config, entry.provider);
    return cli ? [{ entry, cli }] : [];
  });
  return Promise.all(
    found.map(async ({ entry, cli }) => ({
      id: entry.provider,
      label: entry.label ?? entry.provider,
      cli,
      paseoEnabled: entry.enabled !== false,
      account: await providerEmail(config, entry.provider, cli).catch(() => null),
    })),
  );
}

/** The base paths gateways are known to serve. Any other path may carry a key, so its URL is never suggested. */
const SUGGESTED_PATHS = ["/", "/v1", "/backend-api/codex"];

/**
 * The gateway base URL one provider is configured with, to suggest in Settings: the one Claude's
 * environment names, or the one Codex reports; null without a usable one. Only configuration is
 * read: nothing is saved, and neither the gateway nor an account is contacted.
 */
export async function discoverGateway(
  api: ProvidersApi,
  { id, cli }: { id: string; cli: TrustedGatewayCli },
  readCodex: CodexConfigReader = readCodexConfig,
): Promise<{ url: string | null }> {
  try {
    const [{ entries }, { config }] = await Promise.all([api.providers.snapshot(), api.config.get()]);
    if (!entries.some((entry) => entry.provider === id) || cliFor(config, id) !== cli) return { url: null };
    const launch = providerLaunch(config, id);
    const env: NodeJS.ProcessEnv = { ...process.env, ...launch.env };
    const configured = cli === "codex" ? await codexBaseUrl(launch.command, env, readCodex)
      : claudeCloudSwitchedOn(env) ? undefined : env.ANTHROPIC_BASE_URL;
    // Even an empty query or fragment, which normalizing would drop, is not a base URL to suggest.
    const url = configured && !/[?#]/.test(configured) ? normalizeGatewayUrl(configured) : null;
    return { url: url && url.length <= GATEWAY_URL_MAX_CHARS && SUGGESTED_PATHS.includes(new URL(url).pathname) ? url : null };
  } catch (error) {
    // A suggestion that cannot be read is left out; a closed connection is not that provider's answer.
    throwIfConnectionClosed(error);
    return { url: null };
  }
}
