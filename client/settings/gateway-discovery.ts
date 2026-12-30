import { useRpc } from "@getpaseo/plugin/client";
import { useQueries } from "@tanstack/react-query";
import { useState } from "react";
import { discoverGatewayRpc, type DiscoveredProvider } from "../../shared/rpc";
import { TRUSTED_GATEWAY_CLIS, type TrustedGatewayCli } from "../../shared/settings";

export type GatewayProvider = DiscoveredProvider & { cli: TrustedGatewayCli };
export const usesGateways = (provider: DiscoveredProvider): provider is GatewayProvider =>
  (TRUSTED_GATEWAY_CLIS as readonly string[]).includes(provider.cli);

export type GatewayDiscovery = { status: "pending" | "failed" | "done"; url: string | null };

export const gatewayKey = (
  hostId: string,
  { id, cli }: Pick<GatewayProvider, "id" | "cli">,
): string => JSON.stringify([hostId, id, cli]);

/** Each Codex lookup starts a Codex process on the daemon host, so only this many run at once. */
const CODEX_LOOKUPS = 2;

function createQueue(limit: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> => {
    // A finished task passes its place on without lowering `running`, so a task that waited must not raise `running`:
    // the count would stay too high, and after enough such tasks later lookups could wait forever.
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      if (signal.aborted) throw new Error("The gateway lookup is no longer needed");
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

export function useGatewayDiscovery(
  hostId: string,
  providers: readonly GatewayProvider[],
): ReadonlyMap<string, GatewayDiscovery> {
  const discover = useRpc(discoverGatewayRpc);
  const [codexQueue] = useState(() => createQueue(CODEX_LOOKUPS));
  const results = useQueries({
    queries: providers.map(({ id, cli }) => ({
      queryKey: ["usage-auto-resume", "gateway", hostId, id, cli],
      // `signal` must be read here: React Query cancels a query that no component uses any more only if its `queryFn`
      // has read `signal`, and a waiting Codex lookup would otherwise still start its process.
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const lookup = async () => (await discover({ id, cli })).url;
        return cli === "codex" ? codexQueue(signal, lookup) : lookup();
      },
      staleTime: Infinity,
      gcTime: 0,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    })),
  });
  return new Map(
    providers.map((provider, index) => {
      const result = results[index];
      const status = !result || result.isPending ? "pending" : result.isError ? "failed" : "done";
      return [gatewayKey(hostId, provider), { status, url: result?.data ?? null }];
    }),
  );
}
