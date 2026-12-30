import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { DaemonConfig, Paseo } from "../paseo/paseo";
import { paseoHome } from "../paseo/paseo-home";
import { cloudSwitches } from "../session/claude-cloud";
import { USAGE_SOURCES, type UsageSource } from "../../shared/settings";

type ProviderEntry = {
  extends?: string;
  env?: Record<string, unknown>;
  command?: string[];
  instanceSettings?: unknown;
};
type PathItem = { id: string; entry: ProviderEntry | undefined } | null;

/**
 * The Paseo plugin provider `better-paseo-antigravity` runs the Antigravity CLI but has no `extends` that says so,
 * which is why its CLI is named here.
 */
const PLUGIN_PROVIDERS: ReadonlyMap<string, UsageSource> = new Map([
  ["better-paseo-antigravity", "antigravity"],
]);

function* lineage(config: DaemonConfig, first: string): Generator<PathItem> {
  const visited = new Set<string>();
  let id: string | undefined = first;
  while (id) {
    if (visited.has(id)) {
      yield null;
      return;
    }
    visited.add(id);
    const entry = config.providers[id] as ProviderEntry | undefined;
    yield { id, entry };
    id = entry?.extends;
  }
}

export function cliFor(config: DaemonConfig, provider: string): UsageSource | null {
  let terminal: string | null = null;
  for (const item of lineage(config, provider)) {
    if (!item) return null;
    terminal = item.id;
  }
  if (terminal === null) return null;
  return (USAGE_SOURCES as readonly string[]).includes(terminal)
    ? (terminal as UsageSource)
    : (PLUGIN_PROVIDERS.get(terminal) ?? null);
}

const directory = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("managed") }),
  z.object({ mode: z.literal("custom"), path: z.string().trim().min(1) }),
]);
const common = {
  baseUrl: z.string().trim().optional(),
  shareStaticConfig: z.boolean().default(false),
};
const claudeSettings = z.object({
  ...common,
  configDir: directory.optional(),
  credentialSource: z.enum(["cli_login", "api_key", "oauth_token"]).default("cli_login"),
});
const codexSettings = z.object({
  ...common,
  codexHome: directory.optional(),
  credentialSource: z.enum(["cli_login", "api_key"]).default("cli_login"),
});
const claudeAmbient = [
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  ...cloudSwitches,
];
const codexAmbient = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN"];

function invalid(): never {
  throw new Error("Provider account configuration unavailable");
}

function configuredPath(
  choice: z.infer<typeof directory> | undefined,
  id: string,
  daemon: Readonly<NodeJS.ProcessEnv>,
) {
  if (!choice) return undefined;
  if (choice.mode === "managed") return join(paseoHome(daemon), "providers", id);
  const path = choice.path;
  const home = daemon.HOME || homedir();
  return resolve(path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path);
}

const strings = (values: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(values).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
  );

export interface ProviderLaunch {
  env: NodeJS.ProcessEnv;
  command?: string[];
  account?: {
    source: "cli_login" | "api_key" | "oauth_token";
    configuredDir?: string;
    configuredUrl?: string;
  };
  emailDir: string | null;
}

export function isExecutableOnlyCommand(command: readonly string[] | undefined): boolean {
  return (command?.length ?? 1) === 1;
}

export function hasAccountSettings(
  config: DaemonConfig,
  provider: string,
  cli: UsageSource | null | undefined,
): boolean {
  const entry = config.providers[provider] as ProviderEntry | undefined;
  return (cli === "claude" || cli === "codex") && entry?.instanceSettings !== undefined;
}

/** Paseo v0.23.0 provider instance hooks and applyInstanceRuntime: only the leaf contributes settings and removals. */
export function providerLaunch(
  config: DaemonConfig,
  provider: string,
  daemon: Readonly<NodeJS.ProcessEnv> = process.env,
): ProviderLaunch {
  let raw: Record<string, unknown> = {},
    command: string[] | undefined;
  for (const item of lineage(config, provider)) {
    if (!item) throw new Error("Cyclic provider inheritance");
    command ??= item.entry?.command;
    raw = { ...item.entry?.env, ...raw };
  }
  const leaf = config.providers[provider] as ProviderEntry | undefined;
  const cli = cliFor(config, provider);
  const key = cli === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  const env: NodeJS.ProcessEnv = { ...daemon, ...strings(raw) };
  const cmd = command ? { command } : {};
  if (!hasAccountSettings(config, provider, cli)) {
    const old = raw[key] ?? daemon[key];
    return { env, ...cmd, emailDir: typeof old === "string" && old ? old : null };
  }
  if (!/^[a-z][a-z0-9-]*$/.test(provider)) return invalid();
  const parsed = (cli === "claude" ? claudeSettings : codexSettings).safeParse(
    leaf?.instanceSettings,
  );
  if (!parsed.success) return invalid();
  const s = parsed.data;
  const chosen = "configDir" in s ? s.configDir : "codexHome" in s ? s.codexHome : undefined;
  const path = configuredPath(chosen, provider, daemon);
  if (Object.values(raw).some((value) => typeof value !== "string")) return invalid();
  const own = strings(leaf?.env ?? {});
  if (
    path !== undefined &&
    (own[key] === "" || (cli === "claude" && own.CLAUDE_SECURESTORAGE_CONFIG_DIR === ""))
  )
    return invalid();
  if (path !== undefined || s.credentialSource !== "cli_login") {
    for (const name of cli === "claude" ? claudeAmbient : codexAmbient) delete env[name];
  }
  if (path !== undefined) env[key] = path;
  if (s.baseUrl) env[cli === "claude" ? "ANTHROPIC_BASE_URL" : "OPENAI_BASE_URL"] = s.baseUrl;
  Object.assign(env, own);
  return {
    env,
    ...cmd,
    emailDir: env[key] || null,
    account: {
      source: s.credentialSource,
      configuredDir: path,
      configuredUrl: s.baseUrl || undefined,
    },
  };
}

export async function storedClaudeCredential(
  paseo: Partial<Pick<Paseo, "providers">>,
  config: DaemonConfig,
  provider: string,
  source: "oauth_token" | "api_key",
): Promise<boolean> {
  const view = (await paseo.providers?.())?.entries.find(
    (e) => e.provider === provider,
  )?.instanceSettings;
  const key = source === "oauth_token" ? "oauthToken" : "apiKey";
  if (view?.secretStatus?.[key] !== true || view.values?.credentialSource !== source) return false;
  const leaf = config.providers[provider] as ProviderEntry | undefined;
  const saved = claudeSettings.safeParse(leaf?.instanceSettings),
    seen = claudeSettings.safeParse(view.values);
  return saved.success && seen.success && isDeepStrictEqual(saved.data, seen.data);
}
