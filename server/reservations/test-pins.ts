import type { ResumeJob } from "./reservation-row";
import type { JobStore } from "./store";

export async function pinOf(store: JobStore, agentId: string, dueAt?: string): Promise<{ id: string; dueAt: string }> {
  const job = (await store.list()).find((entry) => entry.agentId === agentId);
  return { id: job?.id ?? `${agentId}-none`, dueAt: dueAt ?? job?.dueAt ?? "" };
}

/** Changes the agent's reservation; without one the file stays as it is. */
export const edited = (patch: Partial<ResumeJob>) => (row: { state: string } | null): ResumeJob | undefined =>
  row && "dueAt" in row ? { ...(row as ResumeJob), ...patch } : undefined;
