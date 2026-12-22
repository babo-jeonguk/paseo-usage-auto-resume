import type { PaseoApi } from "./paseo-types";
import { cliFor, type DaemonConfig } from "./provider-config";
import { accountEmail } from "./usage";
import type { DiscoveredProvider } from "../shared/rpc";
import { throwIfConnectionClosed } from "./connection";

export { cliFor };

type ProvidersApi = Pick<PaseoApi, "config" | "providers">;

/** Each provider's current name in Paseo, from its provider snapshot alone: no account or usage probe. */
export async function providerLabels(api: Pick<PaseoApi, "providers">): Promise<Map<string, string>> {
  let entries: Array<{ provider: string; label?: string | null }>;
  try {
    ({ entries } = await api.providers.snapshot());
  } catch (error) {
    // A snapshot this daemon cannot give falls back to built-in names; a closed connection
    // would misname every row, so the caller's read stops.
    throwIfConnectionClosed(error);
    entries = [];
  }
  return new Map(entries.flatMap((entry) => {
    const label = entry.label?.trim();
    return label ? [[entry.provider, label] as const] : [];
  }));
}

/** Every provider the daemon knows that runs Claude, Codex, Antigravity, or OpenCode, with the account it signs in as. */
export async function discoverProviders(api: ProvidersApi): Promise<DiscoveredProvider[]> {
  const [{ entries }, { config }] = await Promise.all([api.providers.snapshot(), api.config.get()]);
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
      account: cli === "antigravity" || cli === "opencode" ? null : await accountEmail(config, entry.provider, cli).catch(() => null),
    })),
  );
}
