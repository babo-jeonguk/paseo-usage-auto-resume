import { cliHome, type CliOptions } from "./cli-launch";
import { string } from "./native-check";
import { isExecutableOnlyCommand } from "./provider-config";
import {
  fingerprint,
  NATIVE_ROUTE,
  routeFingerprint,
  UNCHECKED_ROUTE,
  UNREAD_ROUTE,
} from "../session/session-launch";
import { record } from "./usage-read";

export type CodexConfigReader = (
  command: string,
  args: string[],
  options: CliOptions,
) => Promise<unknown>;

const codexRouteFingerprint = (provider: string, url: string | undefined) =>
  `${routeFingerprint(url ?? "")}:${fingerprint("CODEX_PROVIDER", provider)}`;

/**
 * The text of `opening` must not change: saved reservations hold it, and those waiting on a gateway would no longer
 * match their gateway and would be held instead of sent. The text names the provider as well as the URL, because two
 * custom providers can share a base URL.
 */
type CodexRoute =
  | { kind: "builtin"; baseUrl: string | undefined; opening: string; excludesLogin: boolean }
  | {
      kind: "custom";
      name: string;
      baseUrl: string | undefined;
      envKey: string | undefined;
      opening: string;
    };

/**
 * Codex 0.179.0 sends the requests of its built-in `openai` provider to `openai_base_url` and ignores
 * `model_providers.openai.base_url`; either one counts as a base URL here.
 */
export function codexRoute(config: Record<string, unknown>): CodexRoute {
  const name = string(config.model_provider) ?? "openai";
  const entry = record(record(config.model_providers)[name]);
  const baseUrl =
    string(entry.base_url) ?? (name === "openai" ? string(config.openai_base_url) : undefined);
  const opening =
    name === "openai" && !baseUrl ? NATIVE_ROUTE : codexRouteFingerprint(name, baseUrl);
  if (name !== "openai")
    return { kind: "custom", name, baseUrl, envKey: string(entry.env_key), opening };
  const excludesLogin =
    (config.model_provider ?? "openai") !== "openai" ||
    !!(entry.env_key || entry.experimental_bearer_token || entry.auth || entry.base_url) ||
    entry.requires_openai_auth === false;
  return { kind: "builtin", baseUrl, opening, excludesLogin };
}

/**
 * Only what the Codex launcher needs to start and to find its configuration. Credentials and override variables must
 * stay out of this list: the process only reads the configuration and must not get them.
 */
const CODEX_CONFIG_ENV = new Set([
  "PATH",
  "HOME",
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "USERNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "TEMP",
  "TMP",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
]);
const codexConfigEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      CODEX_CONFIG_ENV.has(process.platform === "win32" ? key.toUpperCase() : key),
    ),
  );

async function codexConfig(
  launchCommand: string[] | undefined,
  { cwd, env }: CliOptions,
  read: CodexConfigReader,
): Promise<Record<string, unknown> | undefined> {
  const [command] = launchCommand ?? ["codex"];
  if (!command || !isExecutableOnlyCommand(launchCommand)) return undefined;
  const { config } = record(await read(command, [], { cwd, env: codexConfigEnv(env) }));
  return config && typeof config === "object" ? record(config) : undefined;
}

export async function codexBaseUrl(
  launchCommand: string[] | undefined,
  env: NodeJS.ProcessEnv,
  read: CodexConfigReader,
): Promise<string | undefined> {
  if (env.OPENAI_BASE_URL) return undefined;
  const config = await codexConfig(launchCommand, { cwd: cliHome(env), env }, read);
  if (!config) return undefined;
  const route = codexRoute(config);
  return route.kind === "custom" ? route.baseUrl : undefined;
}

export async function openedCodexRoute(
  launchCommand: string[] | undefined,
  options: CliOptions,
  trustsGateway: boolean,
  read: CodexConfigReader,
): Promise<string> {
  const ownUrl = options.env.OPENAI_BASE_URL;
  // Codex uses `OPENAI_BASE_URL` before its configured base URLs but does not report the variable, so the variable must
  // be checked before the configuration is read.
  if (ownUrl) return codexRouteFingerprint("OPENAI_BASE_URL", ownUrl);
  if (!trustsGateway) return UNCHECKED_ROUTE;
  const config = await codexConfig(launchCommand, options, read);
  return config ? codexRoute(config).opening : UNREAD_ROUTE;
}
