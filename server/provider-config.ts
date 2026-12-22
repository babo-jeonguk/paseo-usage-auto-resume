import type { PaseoApi } from "./paseo-types";
import { USAGE_SOURCES, type UsageSource } from "../shared/settings";

export type DaemonConfig = Awaited<ReturnType<PaseoApi["config"]["get"]>>["config"];

type ProviderEntry = {
  extends?: string;
  env?: Record<string, unknown>;
  command?: string[];
};
type PathItem = { id: string; entry: ProviderEntry | undefined } | null;

/** Provider plugins that run a supported CLI under their own ID, with no `extends` to follow. */
const PLUGIN_PROVIDERS: ReadonlyMap<string, UsageSource> = new Map([["better-paseo-antigravity", "antigravity"]]);

/**
 * One configured chain, from the requested provider toward its root. `null` marks a repeat and is
 * the last item; a missing entry ends the chain as its final ID, and an empty ID stops the walk.
 */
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

/** The supported CLI a provider runs, following `extends` to the built-in it starts from. */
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
    // A provider overrides its ancestors, just as its CLI launch does.
    env = { ...item.entry?.env, ...env };
  }
  return env;
}

/** Follow the same provider inheritance as the daemon; command is replaced, env is merged. */
export function providerLaunch(config: DaemonConfig, provider: string): { env: Record<string, string>; command?: string[] } {
  const env = Object.fromEntries(
    Object.entries(rawEnvironment(config, provider)).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
  for (const item of lineage(config, provider)) {
    if (!item) throw new Error("Cyclic provider inheritance");
    if (item.entry?.command) return { env, command: item.entry.command };
  }
  return { env };
}

/** A configured account directory, falling back nullishly to the daemon's environment. */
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
