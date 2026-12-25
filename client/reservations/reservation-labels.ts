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

/** A row's provider chip: Paseo's current name, else the built-in one, else the ID, so older servers and removed providers still read. */
export function providerLabel(row: { provider: string; providerLabel?: string }): string {
  const named = row.providerLabel?.trim();
  if (named) return named;
  return Object.hasOwn(PROVIDER_LABELS, row.provider) ? PROVIDER_LABELS[row.provider]! : row.provider;
}

/** The list in due time order, earliest first. */
export const byDueAt = (jobs: ScheduledJob[]) => [...jobs].sort((left, right) => left.dueAt.localeCompare(right.dueAt));

interface DayGroup {
  label: string;
  jobs: ScheduledJob[];
}

/** Jobs are already sorted by due time; consecutive days become sections. */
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

/** Both times when a check and a continue exist; collapsed only when they fall in the same minute. */
function bothLabel(checkAt: string, resumeAt: string): string {
  const checkTime = clockLabel(checkAt);
  const resumeTime = clockLabel(resumeAt);
  const sameMinute = Math.floor(Date.parse(checkAt) / 60_000) === Math.floor(Date.parse(resumeAt) / 60_000);
  if (sameMinute) return `Next check and resume at ${checkTime}`;
  if (Date.parse(checkAt) < Date.parse(resumeAt)) return `Next check ${checkTime} · Next at ${resumeTime}`;
  return `Next at ${resumeTime} · Next check ${checkTime}`;
}

/** Headline and detail for the list, e.g. "2 agents will continue" / "Next check 19:58 · Next at 21:45 · 1 skipped". */
export function summaryLabels(jobs: readonly ScheduledJob[]): { title: string; detail: string | null } {
  const on = jobs.filter((job) => job.enabled);
  const skipped = jobs.length - on.length;
  const skippedLabel = skipped > 0 ? `${skipped} skipped` : null;
  if (on.length === 0) return { title: "All turned off", detail: null };
  const continues = on.filter((job) => !job.waiting);
  const checks = on.filter((job) => job.waiting);
  const title = continues.length ? (continues.length === 1 ? "1 agent will continue" : `${continues.length} agents will continue`)
    : `${checks.length} agent${checks.length === 1 ? "" : "s"} waiting for verification`;
  const check = byDueAt(checks)[0];
  const resume = byDueAt(continues)[0];
  const next = !check ? `Next at ${clockLabel(resume!.dueAt)}`
    : !resume ? `Next check at ${clockLabel(check.dueAt)}`
      : bothLabel(check.dueAt, resume.dueAt);
  return { title, detail: [next, skippedLabel].filter(Boolean).join(" · ") };
}

function waitingLabel(job: ScheduledJob): string | null {
  switch (job.waiting) {
    case "auth": return "Waiting for account verification";
    case "usage": return "Waiting for usage verification";
    default: return null;
  }
}

/** The state a reservation is in, in the words of the surface showing it; `left` is compact on screen or in words for screen readers. */
export function reservationStateLine(surface: "list" | "controls", job: ScheduledJob, left: string): string {
  if (job.sending) return "Continuing…";
  if (!job.enabled) return surface === "list" ? "Skipped" : "Off";
  const waiting = waitingLabel(job);
  if (waiting) return waiting;
  if (surface === "list") {
    if (job.kind === "overload") return `Retry ${left}`;
    return job.resetAt ? left : `${left} · reset unknown`;
  }
  return `${job.kind === "overload" ? "Retries" : "Continues"} ${left}`;
}

/** Where the agent lives: "Project · workspace", without repeating a name. */
export function placeLabel(job: ScheduledJob): string | null {
  const parts = [job.projectName, job.workspaceName].filter((part): part is string => !!part);
  return [...new Set(parts)].join(" · ") || null;
}

/** The one bulk button: turns everything off while anything not already sending is on. */
export function bulkAction(jobs: readonly ScheduledJob[]): { enabled: boolean; label: string; shortLabel: string } {
  const anyOn = jobs.some((job) => job.enabled && !job.sending);
  return anyOn
    ? { enabled: false, label: "Turn all off", shortLabel: "All off" }
    : { enabled: true, label: "Turn all on", shortLabel: "All on" };
}

/** A note on one line, cut to `maxChars` with an ellipsis, for the composer and the list. */
export function notePreview(note: string, maxChars: number): string {
  const line = note.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1).trimEnd()}…` : line;
}
