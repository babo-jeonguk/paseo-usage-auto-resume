import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DaemonConfig, Paseo } from "../paseo/paseo";
import { cliFor, isExecutableOnlyCommand, providerLaunch } from "./provider-config";
import { cliHome } from "./cli-launch";
import type { DiscoveredProvider } from "../../shared/rpc";
import {
  GATEWAY_URL_MAX_CHARS,
  normalizeGatewayUrl,
  type TrustedGatewayCli,
  type UsageSource,
} from "../../shared/settings";
import { claudeBaseUrl, readClaudeRoute } from "./claude-route";
import { readCodexConfig } from "./codex-app-server";
import { throwIfConnectionClosed } from "../paseo/connection";
import { codexBaseUrl, type CodexConfigReader } from "./codex-route";

type ProvidersPaseo = Pick<Paseo, "configuration" | "providers">;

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
async function claudeEmail(configDir: string | null, home = homedir()): Promise<string | null> {
  const file = join(configDir || home, ".claude.json");
  return text(field(field(await readJson(file), "oauthAccount"), "emailAddress"));
}

/** The claims must be tried in the order of Paseo's own Codex usage source, so that both show the same account. */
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

async function providerEmail(
  config: DaemonConfig,
  provider: string,
  source: UsageSource,
): Promise<string | null> {
  if (source !== "codex" && source !== "claude") return null;
  const { env, account, emailDir, command } = providerLaunch(config, provider);
  if (account && !isExecutableOnlyCommand(command)) return null;
  if (account && source === "claude") {
    const selected = await readClaudeRoute(env, undefined, account.source);
    if (selected.credential !== "native" || selected.url) return null;
  } else if (
    account &&
    (account.source !== "cli_login" || env.OPENAI_BASE_URL || env.CODEX_ACCESS_TOKEN)
  )
    return null;
  const home = account ? cliHome(env) : homedir();
  if (source === "claude") return claudeEmail(emailDir, home);
  return codexEmail(emailDir ?? join(home, ".codex"));
}

export async function discoverProviders(paseo: ProvidersPaseo): Promise<DiscoveredProvider[]> {
  const [{ entries }, { config }] = await Promise.all([paseo.providers(), paseo.configuration()]);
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

/**
 * Only base paths that gateways are known to serve are suggested: another path may contain a key, which the settings
 * screen would then show.
 */
const SUGGESTED_PATHS = ["/", "/v1", "/backend-api/codex"];

export async function discoverGateway(
  paseo: ProvidersPaseo,
  { id, cli }: { id: string; cli: TrustedGatewayCli },
  readCodex: CodexConfigReader = readCodexConfig,
): Promise<{ url: string | null }> {
  try {
    const [{ entries }, { config }] = await Promise.all([paseo.providers(), paseo.configuration()]);
    if (!entries.some((entry) => entry.provider === id) || cliFor(config, id) !== cli)
      return { url: null };
    const launch = providerLaunch(config, id);
    if (cli === "codex" && launch.account?.source === "api_key") return { url: null };
    const { env } = launch;
    const configured =
      cli === "codex"
        ? await codexBaseUrl(launch.command, env, readCodex)
        : await claudeBaseUrl(env, undefined, launch.account?.source);
    // An address with a query or fragment, even an empty one, is not a base URL. This must be checked before
    // `normalizeGatewayUrl`, which drops an empty query or fragment.
    const url = configured && !/[?#]/.test(configured) ? normalizeGatewayUrl(configured) : null;
    return {
      url:
        url &&
        url.length <= GATEWAY_URL_MAX_CHARS &&
        SUGGESTED_PATHS.includes(new URL(url).pathname)
          ? url
          : null,
    };
  } catch (error) {
    throwIfConnectionClosed(error);
    return { url: null };
  }
}
