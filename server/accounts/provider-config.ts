import type { DaemonConfig } from "../paseo/paseo";
import { USAGE_SOURCES, type UsageSource } from "../../shared/settings";

type ProviderEntry = {
  extends?: string;
  env?: Record<string, unknown>;
  command?: string[];
};
type PathItem = { id: string; entry: ProviderEntry | undefined } | null;

/**
 * The Paseo plugin provider `better-paseo-antigravity` runs the Antigravity CLI but has no `extends` that says so,
 * which is why its CLI is named here.
 */
const PLUGIN_PROVIDERS: ReadonlyMap<string, UsageSource> = new Map([["better-paseo-antigravity", "antigravity"]]);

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
  return (USAGE_SOURCES as readonly string[]).includes(terminal) ? (terminal as UsageSource) : PLUGIN_PROVIDERS.get(terminal) ?? null;
}

function rawEnvironment(config: DaemonConfig, provider: string): Record<string, unknown> {
  let env: Record<string, unknown> = {};
  for (const item of lineage(config, provider)) {
    if (!item) throw new Error("Cyclic provider inheritance");
    env = { ...item.entry?.env, ...env };
  }
  return env;
}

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

/**
 * This must match how Paseo's daemon resolves `extends`: the environments of the chain are merged, while the nearest
 * command replaces the others.
 */
export function providerLaunch(config: DaemonConfig, provider: string, _daemon: Readonly<NodeJS.ProcessEnv> = process.env): ProviderLaunch {
  const env = Object.fromEntries(
    Object.entries(rawEnvironment(config, provider)).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  for (const item of lineage(config, provider)) {
    if (!item) throw new Error("Cyclic provider inheritance");
    if (item.entry?.command) return { env, command: item.entry.command, emailDir: null };
  }
  return { env, emailDir: null };
}

export function accountDirectoryOverride(
  config: DaemonConfig,
  provider: string,
  source: "codex" | "claude",
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): string | null {
  const env = rawEnvironment(config, provider);
  const key = source === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const value = env[key] ?? daemonEnv[key];
  return typeof value === "string" && value ? value : null;
}
