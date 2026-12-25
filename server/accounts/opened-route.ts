import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { trustedUrls, type ProviderSettings, type UsageSource } from "../../shared/settings";
import { claudeBaseUrl } from "./claude-route";
import { readCodexConfig } from "./codex-app-server";
import { openedCodexRoute, type CodexConfigReader } from "./codex-route";
import type { DaemonConfig } from "../paseo/paseo";
import { providerLaunch } from "./provider-config";
import { routeFingerprint, UNREAD_ROUTE } from "../session/session-launch";

interface Opening {
  config: DaemonConfig;
  cli: UsageSource | undefined;
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">;
}

function launched({ config, request }: Opening) {
  const { env, command } = providerLaunch(config, request.provider);
  return { command, options: { cwd: request.cwd, env: { ...process.env, ...env, ...request.env } } };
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
): Promise<string | undefined> {
  const opening = await reading;
  if (!opening) return undefined;
  // The route must be saved as unread, not left out: the provider may name a CLI by the time the session stops, and a
  // Codex session saved without a route is accepted on any trusted gateway.
  if (!opening.cli) return UNREAD_ROUTE;
  if (opening.cli !== "codex") return openedClaudeRoute(opening);
  const settings = await readSettings();
  // Settings that cannot be read must not count as trusting no gateway: the route would be saved as unchecked, and a
  // refresh onto a gateway would then count as agreeing with a session opened without one.
  if (!settings) return UNREAD_ROUTE;
  const { command, options } = launched(opening);
  const trustsGateway = trustedUrls(settings.trustedGateways, opening.request.provider, "codex").length > 0;
  return openedCodexRoute(command, options, trustsGateway, readCodex);
}
