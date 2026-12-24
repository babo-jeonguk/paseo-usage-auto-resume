import type { HistoryRow, ScheduledJob } from "../shared/rpc";
import type { HistoryStore } from "./history";
import type { Paseo } from "./paseo";
import { titleOf } from "./paseo-types";
import type { StoredReservations } from "./stored-reservations";

/** The two display lists: scheduled rows still ahead, and recorded results. */
export function createReservationLists(deps: {
  rows: Pick<StoredReservations, "list">;
  history: Pick<HistoryStore, "list">;
}): { listScheduled(paseo: Paseo): Promise<ScheduledJob[]>; listHistory(paseo: Paseo): Promise<HistoryRow[]> } {
  /**
   * One agent read for display: the agent and its project, or null when it is gone or cannot be
   * read. A disappeared agent only loses its details; a closed connection would make every row look
   * gone, so the request fails instead.
   */
  const readAgent = async (paseo: Paseo, agentId: string) => {
    const read = await paseo.agent(agentId);
    return read.kind === "found" ? read : null;
  };

  /** Jobs still ahead, with the agent's title and project for display. */
  async function listScheduled(paseo: Paseo): Promise<ScheduledJob[]> {
    const jobs = (await deps.rows.list()).filter((job) => job.state === "pending" || job.state === "sending");
    const labels = paseo.labels();
    const [scheduled] = await Promise.all([
      Promise.all(
        jobs.map(async (job): Promise<ScheduledJob> => {
          const loaded = await readAgent(paseo, job.agentId);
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
            background: job.background ?? (loaded ? await paseo.isBackground(loaded.agent) : false),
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
  async function listHistory(paseo: Paseo): Promise<HistoryRow[]> {
    const entries = await deps.history.list();
    const labels = paseo.labels();
    const ids = [...new Set(entries.map((entry) => entry.agentId))];
    const [pairs, labelOf] = await Promise.all([
      Promise.all(ids.map(async (id) => {
        const loaded = await readAgent(paseo, id);
        return [id, loaded ? { agent: loaded.agent, background: await paseo.isBackground(loaded.agent) } : null] as const;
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
