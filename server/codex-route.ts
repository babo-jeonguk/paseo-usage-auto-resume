import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { trustedUrls, type TrustedGateways } from "../shared/settings";
import { cliHome, type CliOptions } from "./cli-launch";
import { string } from "./native-check";
import type { DaemonConfig } from "./paseo";
import { providerLaunch } from "./provider-config";
import { fingerprint, NATIVE_ROUTE, routeFingerprint, UNCHECKED_ROUTE, UNREAD_ROUTE } from "./session-launch";
import { record } from "./usage-read";

/** Codex's `config/read` result, `{ config }`, for the configuration in effect in a folder. */
export type CodexConfigReader = (command: string, args: string[], options: CliOptions) => Promise<unknown>;

const codexRouteFingerprint = (provider: string, url: string | undefined) =>
  `${routeFingerprint(url ?? "")}:${fingerprint("CODEX_PROVIDER", provider)}`;

/**
 * Where a Codex configuration sends requests: Codex's built-in provider, or a custom one by name.
 * `baseUrl` is the one configured, as written. `opening` names the route in what a session's opening
 * saves; two custom providers can share a base URL, so it names the provider too. Reservations saved
 * by earlier versions hold it, so its text must not change.
 */
type CodexRoute =
  /** `excludesLogin`: the configuration changes how this provider signs in, or does not clearly select it. */
  | { kind: "builtin"; baseUrl: string | undefined; opening: string; excludesLogin: boolean }
  /** `envKey` is the variable that holds the provider's key, never the key. */
  | { kind: "custom"; name: string; baseUrl: string | undefined; envKey: string | undefined; opening: string };

/**
 * Interprets a configuration already read. Codex sends its built-in provider's requests to
 * `openai_base_url` and ignores a `base_url` configured for it, but either one counts as a base URL here.
 */
export function codexRoute(config: Record<string, unknown>): CodexRoute {
  const name = string(config.model_provider) ?? "openai";
  const entry = record(record(config.model_providers)[name]);
  const baseUrl = string(entry.base_url) ?? (name === "openai" ? string(config.openai_base_url) : undefined);
  const opening = name === "openai" && !baseUrl ? NATIVE_ROUTE : codexRouteFingerprint(name, baseUrl);
  if (name !== "openai") return { kind: "custom", name, baseUrl, envKey: string(entry.env_key), opening };
  const excludesLogin = (config.model_provider ?? "openai") !== "openai"
    || !!(entry.env_key || entry.experimental_bearer_token || entry.auth || entry.base_url)
    || entry.requires_openai_auth === false;
  return { kind: "builtin", baseUrl, opening, excludesLogin };
}

/** What the Codex launcher needs to start and find its configuration; credentials and overrides stay out. */
const CODEX_CONFIG_ENV = new Set([
  "PATH", "HOME", "CODEX_HOME", "CODEX_SQLITE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "USER", "LOGNAME", "TMPDIR",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "TEMP", "TMP",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
]);
const codexConfigEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => Object.fromEntries(
  Object.entries(env).filter(([key]) => CODEX_CONFIG_ENV.has(process.platform === "win32" ? key.toUpperCase() : key)));

/** The configuration in effect for a provider's Codex; undefined when its command is ambiguous or it reports none. */
async function codexConfig(launchCommand: string[] | undefined, { cwd, env }: CliOptions, read: CodexConfigReader): Promise<Record<string, unknown> | undefined> {
  const [command, ...rest] = launchCommand ?? ["codex"];
  // As for a check, arbitrary command arguments are ambiguous.
  if (!command || rest.length) return undefined;
  const { config } = record(await read(command, [], { cwd, env: codexConfigEnv(env) }));
  return config && typeof config === "object" ? record(config) : undefined;
}

/**
 * The base URL of the custom model provider Codex selects outside any project, read from its
 * configuration alone; undefined for its own service or when OPENAI_BASE_URL outranks it.
 */
export async function codexBaseUrl(launchCommand: string[] | undefined, env: NodeJS.ProcessEnv, read: CodexConfigReader): Promise<string | undefined> {
  if (env.OPENAI_BASE_URL) return undefined;
  const config = await codexConfig(launchCommand, { cwd: cliHome(env), env }, read);
  if (!config) return undefined;
  const route = codexRoute(config);
  return route.kind === "custom" ? route.baseUrl : undefined;
}

/**
 * The route a Codex session is being opened on. A base URL in the environment is known without
 * asking Codex, which is started to read its configuration only for a provider that trusts a Codex
 * gateway; without the reading a gateway is never taken for the session's.
 */
export async function openedCodexRoute(
  config: DaemonConfig,
  request: Pick<PluginSessionOpenRequest, "provider" | "cwd" | "env">,
  trusted: TrustedGateways | undefined,
  read: CodexConfigReader,
): Promise<string> {
  const launch = providerLaunch(config, request.provider);
  const env = { ...process.env, ...launch.env, ...request.env };
  // Codex does not report this one, which outranks its configuration.
  if (env.OPENAI_BASE_URL) return codexRouteFingerprint("OPENAI_BASE_URL", env.OPENAI_BASE_URL);
  if (!trustedUrls(trusted, request.provider, "codex").length) return UNCHECKED_ROUTE;
  const effective = await codexConfig(launch.command, { cwd: request.cwd, env }, read);
  return effective ? codexRoute(effective).opening : UNREAD_ROUTE;
}
