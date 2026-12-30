import { reservationOf, type ResumeJob, type StoredRow } from "./reservation-row";
import type { JobStore } from "./store";

export async function pinOf(
  store: JobStore,
  agentId: string,
  dueAt?: string,
): Promise<{ id: string; dueAt: string }> {
  const job = (await store.list()).find((entry) => entry.agentId === agentId);
  return { id: job?.id ?? `${agentId}-none`, dueAt: dueAt ?? job?.dueAt ?? "" };
}

/** Changes the agent's reservation; without one the file stays as it is. */
export const edited =
  (patch: Partial<ResumeJob>) =>
  (row: StoredRow | null): ResumeJob | undefined => {
    const job = reservationOf(row);
    return job ? { ...job, ...patch } : undefined;
  };
