import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { trustedUrls, type ProviderSettings, type UsageSource } from "../../shared/settings";
import { claudeBaseUrl } from "./claude-route";
import { readCodexConfig } from "./codex-app-server";
import { openedCodexRoute, type CodexConfigReader } from "./codex-route";
import type { DaemonConfig } from "../paseo/paseo";
import { providerLaunch } from "./provider-config";
import { routeFingerprint, UNREAD_ROUTE } from "../session/session-launch";

/** A session being opened, the configuration read for it, and the CLI its provider runs by that. */
interface Opening {
  config: DaemonConfig;
  cli: UsageSource | undefined;
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">;
}

/** What the session's CLI is launched with: the session's own variables over its provider's over the daemon's. */
function launched({ config, request }: Opening) {
  const { env, command } = providerLaunch(config, request.provider);
  return { command, options: { cwd: request.cwd, env: { ...process.env, ...env, ...request.env } } };
}

/** The fingerprint of the base URL a Claude session is being opened on. The CLIs other than Claude and Codex have no such route. */
async function openedClaudeRoute(opening: Opening): Promise<string | undefined> {
  if (opening.cli !== "claude") return undefined;
  const { env, cwd } = launched(opening).options;
  const url = await claudeBaseUrl(env, cwd);
  return url && routeFingerprint(url);
}

/**
 * The route a session is being opened on, as its launch saves it. Later checks compare the current
 * route with it, so a configuration changed under an open session is never taken for the session's.
 *
 * The caller hands over its read of the configuration while that is in flight, and takes a rejection,
 * of that read or of any made here, for `UNREAD_ROUTE`. Three answers name no base URL's route:
 * - `UNREAD_ROUTE`: the route could not be told, so the session proves no gateway: its provider names
 *   no CLI yet, or its trust or Codex's configuration cannot be read.
 * - `UNCHECKED_ROUTE`: its provider trusts no Codex gateway, so Codex was not asked.
 * - undefined: there is none to save. Nothing was read for the session, Claude opened on no base URL,
 *   or its CLI has no such route.
 * Codex on its own service has a route of its own, `NATIVE_ROUTE`.
 */
export async function readOpenedRoute(
  reading: Promise<Opening | undefined>,
  readSettings: () => Promise<Pick<ProviderSettings, "trustedGateways"> | null>,
  readCodex: CodexConfigReader = readCodexConfig,
): Promise<string | undefined> {
  const opening = await reading;
  if (!opening) return undefined;
  // A provider that names no CLI yet can name one by the stop, so its route was not read.
  if (!opening.cli) return UNREAD_ROUTE;
  if (opening.cli !== "codex") return openedClaudeRoute(opening);
  const settings = await readSettings();
  // Unreadable trust is not a provider that trusts no gateway.
  if (!settings) return UNREAD_ROUTE;
  const { command, options } = launched(opening);
  const trustsGateway = trustedUrls(settings.trustedGateways, opening.request.provider, "codex").length > 0;
  return openedCodexRoute(command, options, trustsGateway, readCodex);
}
