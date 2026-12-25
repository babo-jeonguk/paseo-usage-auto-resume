import type { JobStore } from "./store";

export async function pinOf(store: JobStore, agentId: string, dueAt?: string): Promise<{ id: string; dueAt: string }> {
  const job = (await store.list()).find((entry) => entry.agentId === agentId);
  return { id: job?.id ?? `${agentId}-none`, dueAt: dueAt ?? job?.dueAt ?? "" };
}
