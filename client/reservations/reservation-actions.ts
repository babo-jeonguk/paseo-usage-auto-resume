import type { ScheduledJob } from "../../shared/rpc";

type TimeRule = { notice: string } | { notice: null; problemAt(dueAt: string): string | null };
interface DelayChoice {
  label: string;
  spoken: string;
  dueAt: string;
  problem: string | null;
}
interface RowActions {
  instructions: "edit" | "view";
  notice: string | null;
  dismiss: boolean;
}

export function reservationTime(_job: ScheduledJob, _now: number): TimeRule {
  return { notice: "" };
}

export function listRowActions(
  _job: ScheduledJob,
  _now: number,
): RowActions & { schedule: { bump: DelayChoice } | null } {
  return { instructions: "view", notice: null, dismiss: false, schedule: null };
}

export function conversationActions(
  _job: ScheduledJob,
  _now: number,
): RowActions & { resumeNow: boolean; schedule: { delays(): readonly DelayChoice[] } | null } {
  return { instructions: "view", notice: null, dismiss: false, resumeNow: false, schedule: null };
}

export function listHeaderActions(
  _jobs: readonly ScheduledJob[],
  _now: number,
): {
  readOnly: boolean;
  bulk: {
    label: string;
    shortLabel: string;
    enabled: boolean;
    input(): { enabled: boolean; jobs: ScheduledJob[] };
  } | null;
} {
  return { readOnly: false, bulk: null };
}
