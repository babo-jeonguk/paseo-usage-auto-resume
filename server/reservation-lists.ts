import type { HistoryRow, ScheduledJob } from "../shared/rpc";
import { throwIfConnectionClosed } from "./connection";
import type { HistoryStore } from "./history";
import type { PaseoAgent, ResumerApi } from "./paseo-types";
import { providerLabels } from "./providers";
import type { StoredReservations } from "./stored-reservations";

/** The title an agent is shown with, or null when it has none. */
export const titleOf = (agent: Pick<PaseoAgent, "title">): string | null => agent.title?.trim() || null;

/** The two display lists: scheduled rows still ahead, and recorded results. */
export function createReservationLists(deps: {
  rows: Pick<StoredReservations, "list">;
  history: Pick<HistoryStore, "list">;
  isBackground: (api: ResumerApi, agent: PaseoAgent) => Promise<boolean>;
}): { listScheduled(api: ResumerApi): Promise<ScheduledJob[]>; listHistory(api: ResumerApi): Promise<HistoryRow[]> } {
  /**
   * One agent read for display: the whole refresh result (agent and project), or null when it is
   * gone or cannot be read. A disappeared agent only loses its details; a closed connection
   * would make every row look gone, so the request fails instead.
   */
  const readAgent = (api: ResumerApi, agentId: string) =>
    api.agents.ref(agentId).refresh().catch((error) => {
      throwIfConnectionClosed(error);
      return null;
    });

  /** Jobs still ahead, with the agent's title and project for display. */
  async function listScheduled(api: ResumerApi): Promise<ScheduledJob[]> {
    const jobs = (await deps.rows.list()).filter((job) => job.state === "pending" || job.state === "sending");
    const labels = providerLabels(api);
    const [scheduled] = await Promise.all([
      Promise.all(
        jobs.map(async (job): Promise<ScheduledJob> => {
          const loaded = await readAgent(api, job.agentId);
          const label = (await labels).get(job.provider);
          return {
            ...(job.kind ? { kind: job.kind } : {}),
            id: job.id,
            agentId: job.agentId,
            provider: job.provider,
            ...(label ? { providerLabel: label } : {}),
            workspaceId: loaded?.agent.workspaceId ?? null,
            title: loaded ? titleOf(loaded.agent) : null,
            projectName: loaded?.project?.projectName ?? null,
            workspaceName: loaded?.project?.workspaceName ?? null,
            resetAt: job.resetAt,
            dueAt: job.dueAt,
            enabled: job.enabled,
            sending: job.state === "sending",
            waiting: job.waiting,
            note: job.note,
            // The stored flag is authoritative; a row written before it existed reads the agent.
            background: job.background ?? (loaded ? await deps.isBackground(api, loaded.agent) : false),
          };
        }),
      ),
      // Joined even when no row above needs a name, so a closed connection fails this request
      // instead of rejecting with nobody listening.
      labels,
    ]);
    return scheduled.sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  /** Recent results, newest first, named and placed by the live agent when it still exists. */
  async function listHistory(api: ResumerApi): Promise<HistoryRow[]> {
    const entries = await deps.history.list();
    const labels = providerLabels(api);
    const ids = [...new Set(entries.map((entry) => entry.agentId))];
    const [pairs, labelOf] = await Promise.all([
      Promise.all(ids.map(async (id) => {
        const loaded = await readAgent(api, id);
        return [id, loaded ? { agent: loaded.agent, background: await deps.isBackground(api, loaded.agent) } : null] as const;
      })),
      // Joined beside the agent reads, so either failure reaches the caller as this request's.
      labels,
    ]);
    const agents = new Map(pairs);
    return entries.map((entry) => {
      const live = agents.get(entry.agentId);
      const agent = live?.agent;
      const label = labelOf.get(entry.provider);
      return {
        ...entry,
        ...(label ? { providerLabel: label } : {}),
        title: (agent && titleOf(agent)) || entry.title,
        workspaceId: agent?.workspaceId ?? null,
        archived: !!agent?.archivedAt,
        background: live?.background ?? false,
      };
    });
  }

  return { listScheduled, listHistory };
}
