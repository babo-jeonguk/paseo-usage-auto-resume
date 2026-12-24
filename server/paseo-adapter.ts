import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { throwIfConnectionClosed } from "./connection";
import type { Paseo } from "./paseo";

/** The part of Paseo's plugin API that the adapter uses. */
export type RawPaseo = Pick<PluginHandlerContext["paseo"], "agents" | "config" | "providers" | "workspaces">;

/** How many of the latest timeline items a tail read asks for. */
const TAIL_TIMELINE_ITEMS = 20;

/**
 * Makes a `Paseo` of the API that a hook or request got. Paseo hands plugins one only there, so each
 * gets its own, bound to that API for good; binding asks Paseo nothing. One binder serves the plugin's
 * lifetime, because it remembers which unreadable workspaces were reported.
 */
export function createPaseoBinder(): (raw: RawPaseo) => Paseo {
  const unreadableWorkspaces = new Set<string>();
  return (raw) => ({
    async agent(agentId) {
      try {
        const found = await raw.agents.ref(agentId).refresh();
        return found?.agent != null ? { kind: "found", agent: found.agent, project: found.project } : { kind: "missing", agent: null };
      } catch (cause) {
        throwIfConnectionClosed(cause);
        return { kind: "unreadable", agent: null, cause };
      }
    },
    async tail(agentId) {
      let page;
      try {
        page = await raw.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: TAIL_TIMELINE_ITEMS });
      } catch (error) {
        throwIfConnectionClosed(error);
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
        if (!unreadableWorkspaces.has(workspaceId)) {
          unreadableWorkspaces.add(workspaceId);
          console.error(`[usage-auto-resume] could not read workspace ${workspaceId}; using the agent's own background flag`, String(error));
        }
        return false;
      }
    },
    configuration: () => raw.config.get(),
    scanCandidates: () => raw.agents.list({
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
      return new Map(snapshot.entries.flatMap(({ provider, label }) => {
        const name = label?.trim();
        return name ? [[provider, name] as const] : [];
      }));
    },
    async sendContinue(agentId, text) {
      try {
        // A turn that starts after the last check is steered, not replaced, where the provider can.
        await raw.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
        return { sent: true };
      } catch (cause) {
        throwIfConnectionClosed(cause);
        return { sent: false, cause };
      }
    },
  });
}
