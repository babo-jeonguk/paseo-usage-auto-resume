import type { QueryClient } from "@tanstack/react-query";
import { historyQueryKey, jobsQueryKey } from "../common/query-keys";

// Both entry points edit the same queue: wake the composer directory after a mutation rather than waiting for its next
// poll. Each installation owns a listener.
const listeners = new Set<() => void>();

export type OpenSurface = "list" | "controls";

export function refreshOpenSchedule(
  cache: QueryClient,
  hostId: string,
  surface: OpenSurface,
  signal: "push" | { status: string },
): void {
  if (signal !== "push" && signal.status !== "live" && signal.status !== "closed" && signal.status !== "error") return;
  void cache.invalidateQueries({ queryKey: jobsQueryKey(hostId) });
  if (surface === "list") void cache.invalidateQueries({ queryKey: historyQueryKey(hostId) });
}

export function notifyScheduleChanged() {
  for (const listener of listeners) listener();
}

export function onScheduleChanged(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
