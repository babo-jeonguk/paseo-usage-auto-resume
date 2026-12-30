import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { trustedUrls, type ProviderSettings, type UsageSource } from "../../shared/settings";
import { readClaudeRoute, storedSource } from "./claude-route";
import { readCodexConfig } from "./codex-app-server";
import { openedCodexRoute, type CodexConfigReader } from "./codex-route";
import type { DaemonConfig, Paseo } from "../paseo/paseo";
import { providerLaunch, storedClaudeCredential } from "./provider-config";
import {
  routeFingerprint,
  UNREAD_ROUTE,
  UNREAD_SELECTION,
  UNCLASSIFIED_SELECTION,
  type RouteReading,
} from "../session/session-launch";
import { selectedAccount } from "./account-selection";

interface Opening {
  config: DaemonConfig;
  cli: UsageSource | undefined;
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">;
  paseo?: Partial<Pick<Paseo, "providers">>;
}

export async function readOpenedRoute(
  reading: Promise<Opening | undefined>,
  readSettings: () => Promise<Pick<ProviderSettings, "trustedGateways"> | null>,
  readCodex: CodexConfigReader = readCodexConfig,
): Promise<RouteReading> {
  const opening = await reading;
  const cli = opening?.cli;
  // The route must be saved as unread, not left out: the provider may name a CLI by the time the session stops, and
  // without a route the check of a Codex session finds no contradiction to any trusted gateway.
  if (!opening || !cli)
    return {
      cli,
      route: opening ? UNREAD_ROUTE : undefined,
      selection: UNCLASSIFIED_SELECTION,
    };
  if (cli !== "claude" && cli !== "codex") return { cli, route: undefined };
  const { config, request, paseo } = opening;
  const runtime = providerLaunch(config, request.provider);
  const env = { ...runtime.env, ...request.env },
    options = { cwd: request.cwd, env };
  if (cli === "claude") {
    const current = await readClaudeRoute(env, options.cwd, runtime.account?.source);
    const source = current.credential && storedSource(current.credential);
    const selection =
      source && !(await storedClaudeCredential(paseo ?? {}, config, request.provider, source))
        ? UNREAD_SELECTION
        : selectedAccount(request.provider, cli, runtime, env, current);
    return { cli, selection, route: current.url && routeFingerprint(current.url) };
  }
  const selection = selectedAccount(request.provider, cli, runtime, env);
  // Settings that cannot be read must not count as trusting no gateway: without `OPENAI_BASE_URL` in the session's
  // environment the route would be saved as unchecked, and a refresh onto a gateway could then count as agreeing with a
  // session opened without one.
  const settings = await readSettings();
  const trust = settings && trustedUrls(settings.trustedGateways, request.provider, cli).length > 0;
  const route =
    trust === null || (runtime.account?.source === "api_key" && !env.OPENAI_BASE_URL)
      ? UNREAD_ROUTE
      : await openedCodexRoute(runtime.command, options, trust, readCodex);
  return {
    cli,
    selection: runtime.account && route === UNREAD_ROUTE ? UNREAD_SELECTION : selection,
    route,
  };
}
