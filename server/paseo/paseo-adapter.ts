import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { accessDenied } from "../../shared/access";
import { ownConnection } from "./access";
import { throwIfConnectionClosed } from "./connection";
import type { Paseo } from "./paseo";

export type RawPaseo = Pick<
  PluginHandlerContext["paseo"],
  "agents" | "config" | "providers" | "workspaces"
> & {
  // COMPAT(serverPaseo): added in v0.23.0; make it required once floor >= v0.23.0.
  readonly access?: { status(): Promise<{ currentAccount: { permissions: readonly string[] } }> };
};

// COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 attach bind(server.paseo) at entry and remove this.
export function attachBackgroundPaseo(
  server: PluginServerContext & { readonly paseo?: RawPaseo },
  bind: (raw: RawPaseo) => Paseo,
  attach: (host: Paseo) => Promise<void>,
): typeof attach | undefined {
  const own = ownConnection(server);
  if (own) {
    void attach(bind(own));
    return undefined;
  }
  return attach;
}

const TAIL_TIMELINE_ITEMS = 20;

/**
 * Bind operations to the supplied connection; workspace read warnings are shared for one plugin lifetime. With `denied`
 * the connection is an account's, and what Paseo refuses it rejects with that error instead of taking a fallback.
 */
export function createPaseoBinder(): (raw: RawPaseo, denied?: () => Error) => Paseo {
  const unreadableWorkspaces = new Set<string>();
  return (raw, denied) => ({
    async agent(agentId) {
      try {
        const found = await raw.agents.ref(agentId).refresh();
        return found?.agent != null
          ? { kind: "found", agent: found.agent, project: found.project }
          : { kind: "missing", agent: null };
      } catch (cause) {
        throwIfConnectionClosed(cause);
        if (denied && accessDenied(cause)) throw denied();
        return { kind: "unreadable", agent: null, cause };
      }
    },
    async tail(agentId) {
      let page;
      try {
        page = await raw.agents
          .ref(agentId)
          .timeline.refetch({ direction: "tail", limit: TAIL_TIMELINE_ITEMS });
      } catch (error) {
        throwIfConnectionClosed(error);
        if (denied && accessDenied(error)) throw denied();
        page = { error: String(error), entries: [] };
      }
      if (page.error) {
        console.error(`[usage-auto-resume] could not read the timeline of ${agentId}`, page.error);
        return [];
      }
      return [...page.entries].sort((left, right) => left.seqStart - right.seqStart);
    },
    async isBackground({ background, workspaceId }) {
      if (background) return true;
      if (!workspaceId) return false;
      try {
        const workspace = await raw.workspaces.ref(workspaceId).refresh();
        return !!workspace?.background;
      } catch (error) {
        throwIfConnectionClosed(error);
        if (denied && accessDenied(error)) throw denied();
        if (!unreadableWorkspaces.has(workspaceId)) {
          unreadableWorkspaces.add(workspaceId);
          console.error(
            `[usage-auto-resume] could not read workspace ${workspaceId}; using the agent's own background flag`,
            String(error),
          );
        }
        return false;
      }
    },
    configuration: () => raw.config.get(),
    scanCandidates: () =>
      raw.agents.list({
        filter: { statuses: ["idle", "error", "closed"], includeBackground: true },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: 200 },
      }),
    providers: () => raw.providers.snapshot(),
    async labels() {
      let snapshot;
      try {
        snapshot = await raw.providers.snapshot();
      } catch (error) {
        throwIfConnectionClosed(error);
        return new Map();
      }
      return new Map(
        snapshot.entries.flatMap(({ provider, label }) => {
          const name = label?.trim();
          return name ? [[provider, name] as const] : [];
        }),
      );
    },
    async sendContinue(agentId, text) {
      try {
        // `steer` must stay: when a turn starts after the last check, the continue then steers that turn, where the
        // provider can, instead of replacing it.
        await raw.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
        return { sent: true };
      } catch (cause) {
        throwIfConnectionClosed(cause);
        if (denied && accessDenied(cause)) throw denied();
        return { sent: false, cause };
      }
    },
  });
}
