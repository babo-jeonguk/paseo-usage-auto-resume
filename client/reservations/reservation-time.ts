import type { ScheduledJob } from "../../shared/rpc";
import { rescheduleWindow, resumeNowOnly, wholeMinuteAtOrAfter } from "../../shared/schedule";
import { clockLabel } from "./local-time";

export function tooEarlyLabel(job: ScheduledJob, earliest: number): string {
  const at = clockLabel(new Date(wholeMinuteAtOrAfter(earliest)).toISOString());
  return job.resetAt
    ? `Too early — the limit resets at ${clockLabel(job.resetAt)}. Earliest is ${at}.`
    : `Too early — earliest is ${at}.`;
}

export const TOO_LATE = "Pick a time within 7 days.";

export const RESUME_NOW_ONLY = "Its time has passed. Only Resume now sends it.";

export function rescheduleProblem(job: ScheduledJob, dueAt: string, now: number): string | null {
  if (resumeNowOnly(job, now)) return RESUME_NOW_ONLY;
  const { earliest, latest } = rescheduleWindow(job.resetAt, now);
  const target = Date.parse(dueAt);
  if (target < earliest) return tooEarlyLabel(job, earliest);
  if (target > latest) return TOO_LATE;
  return null;
}

const DELAY_PRESETS = [
  { label: "+10m", spoken: "Delay 10 minutes", ms: 10 * 60_000 },
  { label: "+30m", spoken: "Delay 30 minutes", ms: 30 * 60_000 },
  { label: "+1h", spoken: "Delay 1 hour", ms: 60 * 60_000 },
] as const;

interface DelayChoice {
  label: string;
  spoken: string;
  dueAt: string;
  problem: string | null;
}

export function delayChoices(job: ScheduledJob, now: number): DelayChoice[] {
  return DELAY_PRESETS.map(({ label, spoken, ms }) => {
    const dueAt = new Date(Date.parse(job.dueAt) + ms).toISOString();
    return { label, spoken, dueAt, problem: rescheduleProblem(job, dueAt, now) };
  });
}
