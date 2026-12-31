import type { ComponentType } from "react";
import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
} from "@getpaseo/plugin/client";
import { changesSubscription, listScheduledRpc, type ScheduledJob } from "../../shared/rpc";
import { accessDenied } from "../../shared/access";
import { clockLabel, shortDay } from "./local-time";
import { onScheduleChanged } from "./schedule-changes";

/** Paseo's composer pill is narrow, so these labels must stay short. */
function composerLabel(job: ScheduledJob, now: number): string {
  if (job.sending) return "Resuming…";
  if (job.waitingForYou) return "Waiting for you";
  if (!job.enabled) return "Resume off";
  const time = clockLabel(job.dueAt);
  if (job.waiting) return `Check ${time}`;
  if (job.kind === "overload")
    return `Retry ${[shortDay(job.dueAt, now), time].filter(Boolean).join(" ")}`;
  return `${shortDay(job.dueAt, now) ?? "Resume"} ${time}`;
}

export function installConversationControls(
  client: PluginClientContext,
  Content: ComponentType<PluginButtonContentProps>,
) {
  type Registration = { workspaceId: string; label: string; button: PluginButtonRegistration };
  const registrations = new Map<string, Registration>();
  let stopped = false;
  let loading = false;
  let requested = false;

  function updateLabel(entry: Registration, label: string) {
    if (entry.label === label) return;
    entry.button.update({ label });
    entry.label = label;
  }

  function removeAll() {
    for (const entry of registrations.values()) entry.button.remove();
    registrations.clear();
  }

  async function refresh(invalidate = false) {
    if (stopped) return;
    if (loading) {
      requested ||= invalidate;
      return;
    }
    loading = true;
    try {
      const { jobs } = await client.rpc(listScheduledRpc, {});
      // `requested` means that another read was asked for while `client.rpc` ran, because the reservations may have
      // changed. The answer may be older than that change and must not be shown; unless `stopped`, the list is read
      // again right after.
      if (stopped || requested) return;
      const seen = new Set<string>();
      for (const job of jobs) {
        if (!job.workspaceId) continue;
        seen.add(job.agentId);
        let current = registrations.get(job.agentId);
        if (current && current.workspaceId !== job.workspaceId) {
          current.button.remove();
          registrations.delete(job.agentId);
          current = undefined;
        }
        const label = composerLabel(job, Date.now());
        if (current) updateLabel(current, label);
        else
          registrations.set(job.agentId, {
            workspaceId: job.workspaceId,
            label,
            button: client.addComposerPill({
              id: `resume-${job.agentId}`,
              agentId: job.agentId,
              workspaceId: job.workspaceId,
              button: {
                title: "Auto Resume",
                label,
                icon: "AlarmClock",
                behavior: { kind: "popover", Content },
              },
            }),
          });
      }
      for (const [id, entry] of registrations) {
        if (seen.has(id)) continue;
        entry.button.remove();
        registrations.delete(id);
      }
    } catch (error) {
      // A refused read removes the pills; any other failed read keeps them for retry, without their last times.
      if (!stopped) {
        if (accessDenied(error)) removeAll();
        else for (const entry of registrations.values()) updateLabel(entry, "Unavailable");
      }
    } finally {
      loading = false;
      if (requested && !stopped) {
        requested = false;
        void refresh();
      }
    }
  }

  const unsubscribeChanges = onScheduleChanged(() => void refresh(true));
  const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];
  let subscription: PluginSubscriptionHandle | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;

  function resubscribe(refused = false) {
    if (stopped || retry) return;
    const step = refused
      ? RETRY_DELAYS_MS.length - 1
      : Math.min(attempt, RETRY_DELAYS_MS.length - 1);
    const delay = RETRY_DELAYS_MS[step]!;
    attempt += 1;
    retry = setTimeout(() => {
      retry = null;
      listen();
    }, delay);
    (retry as { unref?: () => void }).unref?.();
  }

  function listen() {
    if (stopped) return;
    const next = client.subscribe(changesSubscription, {}, () => void refresh(true), {
      // Paseo's daemon closes a subscription when its handler fails or the plugin stops, and does not open it again, so
      // it must be opened again here.
      onClosed: ({ error }) => {
        void refresh(true);
        resubscribe(accessDenied(error));
      },
    });
    subscription = next;
    next.ready.then(
      () => {
        attempt = 0;
        if (!stopped) void refresh(true);
      },
      (error) => resubscribe(accessDenied(error)),
    );
  }

  listen();
  const timer = setInterval(() => void refresh(), 120_000);
  void refresh();
  return () => {
    stopped = true;
    clearInterval(timer);
    if (retry) clearTimeout(retry);
    void subscription?.release();
    unsubscribeChanges();
    removeAll();
  };
}
