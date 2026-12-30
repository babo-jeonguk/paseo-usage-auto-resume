import type { HistoryRow, ScheduledJob } from "../../shared/rpc";
import type { HistoryStore } from "./history";
import type { CallerPaseo } from "../paseo/access";
import type { AgentRead } from "../paseo/paseo";
import { titleOf } from "../paseo/paseo-types";
import type { StoredReservations } from "./stored-reservations";

export function createReservationLists(deps: {
  rows: Pick<StoredReservations, "list">;
  history: Pick<HistoryStore, "list">;
}): {
  listScheduled(paseo: CallerPaseo): Promise<ScheduledJob[]>;
  listHistory(paseo: CallerPaseo): Promise<HistoryRow[]>;
} {
  /**
   * `paseo.agent` rejects on a closed connection instead of answering `missing`. That error must not be caught here, or
   * a row would look as if its agent were gone.
   */
  const shown = (read: AgentRead) => (read.kind === "found" ? read : null);

  async function load<T>(
    paseo: CallerPaseo,
    ids: readonly string[],
    project: (read: AgentRead) => Promise<T>,
  ): Promise<Map<string, T>> {
    // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 remove the branch without an account.
    if (paseo.account) return paseo.account.readable(ids, project);
    return new Map(
      await Promise.all(ids.map(async (id) => [id, await project(await paseo.agent(id))] as const)),
    );
  }

  async function listScheduled(paseo: CallerPaseo): Promise<ScheduledJob[]> {
    const jobs = (await deps.rows.list()).filter(
      (job) => job.state === "pending" || job.state === "sending",
    );
    const labels = paseo.labels();
    const ids = [...new Set(jobs.map((job) => job.agentId))];
    const backgroundIds = new Set(
      jobs.filter((job) => job.background === undefined).map((job) => job.agentId),
    );
    const [details, labelOf] = await Promise.all([
      load(paseo, ids, async (read) => {
        await labels;
        const loaded = shown(read);
        const background =
          loaded && backgroundIds.has(loaded.agent.id)
            ? await paseo.isBackground(loaded.agent)
            : false;
        return { loaded, background };
      }),
      // `labels` must be awaited even when no row needs a name: a closed connection would otherwise reject it with
      // nobody listening, instead of failing this request.
      labels,
    ]);
    const scheduled = jobs.flatMap((job): ScheduledJob[] => {
      const detail = details.get(job.agentId);
      if (!detail) return [];
      const loaded = detail.loaded;
      const label = labelOf.get(job.provider);
      return [
        {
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
          ...(job.waitingForYou ? { waitingForYou: true } : {}),
          sending: job.state === "sending",
          waiting: job.waiting,
          note: job.note,
          background: job.background ?? detail.background,
          // COMPAT(serverPaseo): added in v0.23.0; once floor >= v0.23.0 always include `editable`.
          ...(paseo.account ? { editable: paseo.account.write } : {}),
        },
      ];
    });
    return scheduled.sort((left, right) => left.dueAt.localeCompare(right.dueAt));
  }

  async function listHistory(paseo: CallerPaseo): Promise<HistoryRow[]> {
    const entries = await deps.history.list();
    const labels = paseo.labels();
    const ids = [...new Set(entries.map((entry) => entry.agentId))];
    const [details, labelOf] = await Promise.all([
      load(paseo, ids, async (read) => {
        await labels;
        const loaded = shown(read);
        return { loaded, background: loaded ? await paseo.isBackground(loaded.agent) : false };
      }),
      labels,
    ]);
    return entries.flatMap((entry): HistoryRow[] => {
      const detail = details.get(entry.agentId);
      if (!detail) return [];
      const agent = detail.loaded?.agent;
      const label = labelOf.get(entry.provider);
      return [
        {
          ...entry,
          ...(label ? { providerLabel: label } : {}),
          title: (agent && titleOf(agent)) || entry.title,
          workspaceId: agent?.workspaceId ?? null,
          archived: !!agent?.archivedAt,
          background: detail.background,
        },
      ];
    });
  }

  return { listScheduled, listHistory };
}
