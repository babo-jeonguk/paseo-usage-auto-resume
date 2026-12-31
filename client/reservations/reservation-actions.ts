import type { ScheduledJob } from "../../shared/rpc";
import { rescheduleWindow, resumeNowOnly, wholeMinuteAtOrAfter } from "../../shared/schedule";
import { clockLabel } from "./local-time";

// COMPAT(serverPaseo): added in v0.23.0; remove once floor >= v0.23.0 and no app or daemon still runs a
// plugin version without `editable` (they update separately).
export function isChangeable(job: ScheduledJob): boolean {
  return job.editable !== false;
}

export function tooEarlyLabel(job: ScheduledJob, earliest: number): string {
  const at = clockLabel(new Date(wholeMinuteAtOrAfter(earliest)).toISOString());
  return job.resetAt
    ? `Too early — the limit resets at ${clockLabel(job.resetAt)}. Earliest is ${at}.`
    : `Too early — earliest is ${at}.`;
}

export const TOO_LATE = "Pick a time within 7 days.";

export const RESUME_NOW_ONLY = "Its time has passed. Only Resume now sends it.";

type TimeRule =
  { notice: typeof RESUME_NOW_ONLY } | { notice: null; problemAt(dueAt: string): string | null };

export function reservationTime(job: ScheduledJob, now: number): TimeRule {
  if (resumeNowOnly(job, now)) return { notice: RESUME_NOW_ONLY };
  return {
    notice: null,
    problemAt(dueAt) {
      const { earliest, latest } = rescheduleWindow(job.resetAt, now);
      const target = Date.parse(dueAt);
      if (target < earliest) return tooEarlyLabel(job, earliest);
      if (target > latest) return TOO_LATE;
      return null;
    },
  };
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

function delayChoices(job: ScheduledJob, time: TimeRule) {
  const choice = ({ label, spoken, ms }: (typeof DELAY_PRESETS)[number]): DelayChoice => {
    const dueAt = new Date(Date.parse(job.dueAt) + ms).toISOString();
    const problem = time.notice !== null ? time.notice : time.problemAt(dueAt);
    return { label, spoken, dueAt, problem };
  };
  const [first, ...others] = DELAY_PRESETS;
  return [choice(first), ...others.map(choice)] as const;
}

function rowAt(job: ScheduledJob, now: number) {
  const writable = isChangeable(job);
  const time = reservationTime(job, now);
  const instructions: Instructions = writable ? "edit" : "view";
  return {
    writable,
    time,
    schedule: writable && time.notice === null,
    common: { instructions, notice: time.notice, dismiss: writable && !!job.waitingForYou },
  };
}

type Instructions = "edit" | "view";
type Notice = TimeRule["notice"];

export function listRowActions(
  job: ScheduledJob,
  now: number,
): {
  instructions: Instructions;
  notice: Notice;
  dismiss: boolean;
  schedule: { bump: DelayChoice } | null;
} {
  const row = rowAt(job, now);
  const bump = delayChoices(job, row.time)[0];
  return {
    ...row.common,
    schedule: row.schedule ? { bump } : null,
  };
}

export function conversationActions(
  job: ScheduledJob,
  now: number,
): {
  instructions: Instructions;
  notice: Notice;
  dismiss: boolean;
  resumeNow: boolean;
  readOnly: boolean;
  schedule: { delays(): readonly DelayChoice[] } | null;
} {
  const row = rowAt(job, now);
  return {
    ...row.common,
    resumeNow: row.writable,
    readOnly: !row.writable,
    schedule: row.schedule ? { delays: () => delayChoices(job, row.time) } : null,
  };
}

interface BulkSwitch {
  label: string;
  shortLabel: string;
  enabled: boolean;
  input(): { enabled: boolean; jobs: ScheduledJob[] };
}

export function listHeaderActions(
  jobs: readonly ScheduledJob[],
  now: number,
): {
  readOnly: boolean;
  bulk: BulkSwitch | null;
} {
  let readOnly = true;
  const switchable: ScheduledJob[] = [];
  for (const job of jobs) {
    const row = rowAt(job, now);
    if (row.writable) readOnly = false;
    if (row.schedule) switchable.push(job);
  }
  if (!switchable.length) return { readOnly, bulk: null };
  const enabled = !switchable.some((job) => job.enabled && !job.sending);
  return {
    readOnly,
    bulk: {
      enabled,
      label: enabled ? "Turn all on" : "Turn all off",
      shortLabel: enabled ? "All on" : "All off",
      input: () => ({ enabled, jobs: switchable.filter((job) => !job.sending) }),
    },
  };
}
