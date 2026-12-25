import { useSubscription } from "@getpaseo/plugin/client";
import type { QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { changesSubscription } from "../../shared/rpc";
import { refreshOpenSchedule, type OpenSurface } from "./schedule-changes";

/**
 * Refetches what the open surface shows when the daemon pushes a change, and once whenever the
 * subscription (re)connects or closes, so changes missed while it was down are fetched.
 */
export function useScheduleChanges(cache: QueryClient, hostId: string, surface: OpenSurface): void {
  const state = useSubscription(changesSubscription, {}, () => refreshOpenSchedule(cache, hostId, surface, "push"));
  useEffect(() => {
    refreshOpenSchedule(cache, hostId, surface, { status: state.status });
    // Only a state change matters; this surface's host and queries stay put.
  }, [state.status]);
}
