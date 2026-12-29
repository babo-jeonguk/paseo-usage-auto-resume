import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { trustedUrls, type ProviderSettings, type UsageSource } from "../../shared/settings";
import { claudeBaseUrl } from "./claude-route";
import { readCodexConfig } from "./codex-app-server";
import { openedCodexRoute, type CodexConfigReader } from "./codex-route";
import type { DaemonConfig, Paseo } from "../paseo/paseo";
import { providerLaunch } from "./provider-config";
import { routeFingerprint, UNREAD_ROUTE, type RouteReading } from "../session/session-launch";

interface Opening {
  config: DaemonConfig;
  cli: UsageSource | undefined;
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">;
  paseo?: Partial<Pick<Paseo, "providers">>;
}

function launched({ config, request }: Opening) {
  const { env, command, account } = providerLaunch(config, request.provider);
  return { command, account, options: { cwd: request.cwd, env: { ...env, ...request.env } } };
}

async function openedClaudeRoute(opening: Opening): Promise<string | undefined> {
  if (opening.cli !== "claude") return undefined;
  const { env, cwd } = launched(opening).options;
  const url = await claudeBaseUrl(env, cwd);
  return url && routeFingerprint(url);
}

export async function readOpenedRoute(
  reading: Promise<Opening | undefined>,
  readSettings: () => Promise<Pick<ProviderSettings, "trustedGateways"> | null>,
  readCodex: CodexConfigReader = readCodexConfig,
): Promise<RouteReading> {
  const opening = await reading;
  return { cli: opening?.cli, route: await openedRoute(opening, readSettings, readCodex) };
}

async function openedRoute(
  opening: Opening | undefined,
  readSettings: () => Promise<Pick<ProviderSettings, "trustedGateways"> | null>,
  readCodex: CodexConfigReader,
): Promise<string | undefined> {
  if (!opening) return undefined;
  // The route must be saved as unread, not left out: the provider may name a CLI by the time the session stops, and
  // without a route the check of a Codex session finds no contradiction to any trusted gateway.
  if (!opening.cli) return UNREAD_ROUTE;
  if (opening.cli !== "codex") return openedClaudeRoute(opening);
  const settings = await readSettings();
  // Settings that cannot be read must not count as trusting no gateway: without `OPENAI_BASE_URL` in the session's
  // environment the route would be saved as unchecked, and a refresh onto a gateway could then count as agreeing with a
  // session opened without one.
  if (!settings) return UNREAD_ROUTE;
  const { command, account, options } = launched(opening);
  if (account?.source === "api_key" && !options.env.OPENAI_BASE_URL) return UNREAD_ROUTE;
  const trustsGateway = trustedUrls(settings.trustedGateways, opening.request.provider, "codex").length > 0;
  return openedCodexRoute(command, options, trustsGateway, readCodex);
}
