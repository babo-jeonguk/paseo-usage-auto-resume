import type { ScheduledJob } from "../../shared/rpc";
import { clockLabel, dayLabel } from "./local-time";

const PROVIDER_LABELS: Record<string, string> = {
  codex: "Codex",
  claude: "Claude",
  "claude-main": "Claude Main",
  antigravity: "Antigravity",
  "antigravity-main": "Antigravity Main",
  opencode: "OpenCode",
};

export function providerLabel(row: { provider: string; providerLabel?: string }): string {
  const named = row.providerLabel?.trim();
  if (named) return named;
  return Object.hasOwn(PROVIDER_LABELS, row.provider)
    ? PROVIDER_LABELS[row.provider]!
    : row.provider;
}

export const byDueAt = (jobs: ScheduledJob[]) =>
  [...jobs].sort((left, right) => left.dueAt.localeCompare(right.dueAt));

// COMPAT(serverPaseo): added in v0.23.0; remove once floor >= v0.23.0 and no app or daemon still runs a
// plugin version without `editable` (they update separately).
export function isChangeable(job: ScheduledJob): boolean {
  return job.editable !== false;
}

interface DayGroup {
  label: string;
  jobs: ScheduledJob[];
}

export function groupByDay(jobs: readonly ScheduledJob[], now: number): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const job of jobs) {
    const label = dayLabel(job.dueAt, now);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.jobs.push(job);
    else groups.push({ label, jobs: [job] });
  }
  return groups;
}

function bothLabel(checkAt: string, resumeAt: string): string {
  const checkTime = clockLabel(checkAt);
  const resumeTime = clockLabel(resumeAt);
  const sameMinute =
    Math.floor(Date.parse(checkAt) / 60_000) === Math.floor(Date.parse(resumeAt) / 60_000);
  if (sameMinute) return `Next check and resume at ${checkTime}`;
  if (Date.parse(checkAt) < Date.parse(resumeAt))
    return `Next check ${checkTime} · Next at ${resumeTime}`;
  return `Next at ${resumeTime} · Next check ${checkTime}`;
}

export function summaryLabels(jobs: readonly ScheduledJob[]): {
  title: string;
  detail: string | null;
} {
  const on = jobs.filter((job) => job.enabled);
  const held = jobs.filter((job) => job.waitingForYou).length;
  const skipped = jobs.length - on.length - held;
  const skippedLabel = skipped > 0 ? `${skipped} skipped` : null;
  if (on.length === 0) {
    if (held === 0) return { title: "All turned off", detail: null };
    return {
      title: `${held} agent${held === 1 ? "" : "s"} waiting for you`,
      detail: skippedLabel,
    };
  }
  const continues = on.filter((job) => !job.waiting);
  const checks = on.filter((job) => job.waiting);
  const title = continues.length
    ? continues.length === 1
      ? "1 agent will continue"
      : `${continues.length} agents will continue`
    : `${checks.length} agent${checks.length === 1 ? "" : "s"} waiting for verification`;
  const check = byDueAt(checks)[0];
  const resume = byDueAt(continues)[0];
  const next = !check
    ? `Next at ${clockLabel(resume!.dueAt)}`
    : !resume
      ? `Next check at ${clockLabel(check.dueAt)}`
      : bothLabel(check.dueAt, resume.dueAt);
  const heldLabel = held > 0 ? `${held} waiting for you` : null;
  return { title, detail: [next, heldLabel, skippedLabel].filter(Boolean).join(" · ") };
}

function waitingLabel(job: ScheduledJob): string | null {
  switch (job.waiting) {
    case "auth":
      return "Waiting for account verification";
    case "usage":
      return "Waiting for usage verification";
    default:
      return null;
  }
}

export function reservationStateLine(
  surface: "list" | "controls",
  job: ScheduledJob,
  left: string,
): string {
  if (job.sending) return "Continuing…";
  if (job.waitingForYou) return "Waiting for you";
  if (!job.enabled) return surface === "list" ? "Skipped" : "Off";
  const waiting = waitingLabel(job);
  if (waiting) return waiting;
  if (surface === "list") {
    if (job.kind === "overload") return `Retry ${left}`;
    return job.resetAt ? left : `${left} · reset unknown`;
  }
  return `${job.kind === "overload" ? "Retries" : "Continues"} ${left}`;
}

export function placeLabel(job: ScheduledJob): string | null {
  const parts = [job.projectName, job.workspaceName].filter((part): part is string => !!part);
  return [...new Set(parts)].join(" · ") || null;
}

export function bulkAction(jobs: readonly ScheduledJob[]): {
  enabled: boolean;
  label: string;
  shortLabel: string;
} {
  const anyOn = jobs.some((job) => job.enabled && !job.sending);
  return anyOn
    ? { enabled: false, label: "Turn all off", shortLabel: "All off" }
    : { enabled: true, label: "Turn all on", shortLabel: "All on" };
}

export function notePreview(note: string, maxChars: number): string {
  const line = note.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1).trimEnd()}…` : line;
}
