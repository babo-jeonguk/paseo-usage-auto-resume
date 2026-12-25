import type { HistoryRow, ScheduledJob } from "../../shared/rpc";
import type { HistoryStore } from "./history";
import type { AgentRead, Paseo } from "../paseo/paseo";
import { titleOf } from "../paseo/paseo-types";
import type { StoredReservations } from "./stored-reservations";

export function createReservationLists(deps: {
  rows: Pick<StoredReservations, "list">;
  history: Pick<HistoryStore, "list">;
}): { listScheduled(paseo: Paseo): Promise<ScheduledJob[]>; listHistory(paseo: Paseo): Promise<HistoryRow[]> } {
  /**
   * `paseo.agent` rejects on a closed connection instead of answering `missing`. That error must not be caught here, or
   * every row would look as if its agent were gone.
   */
  const shown = (read: AgentRead) => (read.kind === "found" ? read : null);

  async function listScheduled(paseo: Paseo): Promise<ScheduledJob[]> {
    const jobs = (await deps.rows.list()).filter((job) => job.state === "pending" || job.state === "sending");
    const labels = paseo.labels();
    const [scheduled] = await Promise.all([
      Promise.all(
        jobs.map(async (job): Promise<ScheduledJob> => {
          const loaded = shown(await paseo.agent(job.agentId));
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
            background: job.background ?? (loaded ? await paseo.isBackground(loaded.agent) : false),
          };
        }),
      ),
      // `labels` must be awaited even when no row needs a name: a closed connection would otherwise reject it with
      // nobody listening, instead of failing this request.
      labels,
    ]);
    return scheduled.sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  async function listHistory(paseo: Paseo): Promise<HistoryRow[]> {
    const entries = await deps.history.list();
    const labels = paseo.labels();
    const ids = [...new Set(entries.map((entry) => entry.agentId))];
    const [pairs, labelOf] = await Promise.all([
      Promise.all(ids.map(async (id) => {
        const loaded = shown(await paseo.agent(id));
        return [id, loaded ? { agent: loaded.agent, background: await paseo.isBackground(loaded.agent) } : null] as const;
      })),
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
