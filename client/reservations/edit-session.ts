import type { ScheduledJob } from "../../shared/rpc";
import { resumeNowOnly } from "../../shared/schedule";
import { clockLabel, dayLabel, dayOffset } from "./local-time";
import { RESUME_NOW_ONLY, rescheduleProblem } from "./reservation-time";

export type EditorKind = "time" | "note";

export interface TimeEntry {
  text: string;
  day: number;
}

export interface TimeDraft {
  start: TimeEntry & { openedAt: number };
  entry: TimeEntry;
}

type TimeSave = { kind: "stay" } | { kind: "close" } | { kind: "move"; dueAt: string };

interface TimeField {
  choices: readonly { offset: number; label: string }[];
  feedback: { kind: "problem"; message: string } | { kind: "time"; dueAt: string };
  disabled: boolean;
  save(): TimeSave;
}

export interface EditSession {
  opened: object;
  agentId: string;
  reservation: string;
  kind: EditorKind;
  pin: string;
  draft: string;
  initial: string;
  time: TimeDraft | null;
  saving: boolean;
  problem: string | null;
}

export type EditEvent =
  | { type: "open"; kind: EditorKind; job: ScheduledJob; now: number }
  | { type: "type"; text: string }
  | { type: "set-time"; entry: TimeEntry }
  | { type: "save" }
  | { type: "saved"; opened: object }
  | { type: "refused"; opened: object; problem: string }
  | { type: "failed"; opened: object; problem: string }
  | { type: "cancel" }
  | { type: "escape" }
  | { type: "moved"; reservation: string }
  | { type: "sync"; jobs: readonly ScheduledJob[] };

export function openEditor(kind: EditorKind, job: ScheduledJob): EditEvent {
  return { type: "open", kind, job, now: Date.now() };
}

export function editSession(state: EditSession | null, event: EditEvent): EditSession | null {
  switch (event.type) {
    case "open": {
      const { kind, job, now } = event;
      if (job.sending || (state && (kind === "note" || state.kind === "note"))) return state;
      const note = kind === "note" ? (job.note ?? "") : "";
      const start = timeEditorStart(job, now);
      const time: TimeDraft | null =
        kind === "time" ? { start, entry: { text: start.text, day: start.day } } : null;
      return {
        opened: {},
        agentId: job.agentId,
        reservation: job.id,
        kind,
        pin: job.dueAt,
        draft: note,
        initial: note,
        time,
        saving: false,
        problem: null,
      };
    }
    case "type":
      return state?.kind === "note" && !state.saving ? { ...state, draft: event.text } : state;
    case "set-time":
      return state?.kind === "time" && state.time
        ? { ...state, time: { ...state.time, entry: event.entry } }
        : state;
    case "save":
      return state?.kind === "note" ? { ...state, saving: true, problem: null } : state;
    case "saved":
      return ownSave(state, event.opened) ? null : state;
    case "refused":
      return ownSave(state, event.opened)
        ? { ...state!, saving: false, problem: event.problem }
        : state;
    case "failed":
      return ownSave(state, event.opened)
        ? { ...state!, saving: false, problem: event.problem }
        : state;
    case "cancel":
      return state?.saving ? state : null;
    case "moved":
      return state?.kind === "time" && state.reservation === event.reservation ? null : state;
    case "escape":
      return state?.kind === "note" && !state.saving && state.draft.trim() === state.initial
        ? null
        : state;
    case "sync":
      return synced(state, event.jobs);
  }
}

const ownSave = (state: EditSession | null, opened: object) =>
  state?.kind === "note" && state.saving && state.opened === opened;

export function synced(
  state: EditSession | null,
  jobs: readonly ScheduledJob[],
): EditSession | null {
  if (!state) return state;
  const job = jobs.find((entry) => entry.agentId === state.agentId);
  if (!job || job.id !== state.reservation) return null;
  if (state.kind === "time" && (job.dueAt !== state.pin || job.sending)) return null;
  return state;
}

export function editorLocks(state: EditSession | null): { time: boolean; note: boolean } {
  return { time: state?.kind === "note", note: state !== null };
}

function dayChoices(dueAt: string, openedAt: number): readonly { offset: number; label: string }[] {
  const choices = [
    { offset: 0, label: "Today" },
    { offset: 1, label: "Tomorrow" },
  ];
  const own = dayOffset(dueAt, openedAt);
  return own > 1 ? [...choices, { offset: own, label: dayLabel(dueAt, openedAt) }] : choices;
}

function parseTime(text: string): { hours: number; minutes: number } | null {
  const match = /^\s*(\d{1,2}):?(\d{2})\s*$/.exec(text);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

function timeOnDay(hours: number, minutes: number, offset: number, openedAt: number): string {
  const date = new Date(openedAt);
  date.setDate(date.getDate() + offset);
  date.setHours(hours, minutes, 0, 0);
  return date.toISOString();
}

function timeEditorStart(job: ScheduledJob, now: number): TimeEntry & { openedAt: number } {
  return {
    text: clockLabel(job.dueAt),
    day: Math.max(0, dayOffset(job.dueAt, now)),
    openedAt: now,
  };
}

type EntryCheck =
  | { kind: "unchanged"; dueAt: string }
  | { kind: "move"; dueAt: string }
  | { kind: "problem"; message: string };

/**
 * An entry the user did not change must return `job.dueAt`: the field has no seconds, so a time computed from the entry
 * could differ from it and move the reservation.
 */
function checkTime(time: TimeDraft, job: ScheduledJob, now: number): EntryCheck {
  if (resumeNowOnly(job, now)) return { kind: "problem", message: RESUME_NOW_ONLY };
  const typed = parseTime(time.entry.text);
  if (!typed) return { kind: "problem", message: "Enter a time like 07:30." };
  const opened = parseTime(time.start.text);
  if (
    opened &&
    time.entry.day === time.start.day &&
    typed.hours === opened.hours &&
    typed.minutes === opened.minutes
  ) {
    return { kind: "unchanged", dueAt: job.dueAt };
  }
  const dueAt = timeOnDay(typed.hours, typed.minutes, time.entry.day, time.start.openedAt);
  const problem = rescheduleProblem(job, dueAt, now);
  return problem ? { kind: "problem", message: problem } : { kind: "move", dueAt };
}

export function readTimeField(time: TimeDraft, job: ScheduledJob, locked: boolean): TimeField {
  const check = checkTime(time, job, Date.now());
  const feedback: TimeField["feedback"] =
    check.kind === "problem"
      ? { kind: "problem", message: check.message }
      : { kind: "time", dueAt: check.dueAt };
  const disabled = locked || check.kind === "problem";
  return {
    choices: dayChoices(job.dueAt, time.start.openedAt),
    feedback,
    disabled,
    save() {
      if (disabled) return { kind: "stay" };
      // `check` must not be reused here: an entry that was valid when the field was drawn may have become too early
      // since.
      const fresh = checkTime(time, job, Date.now());
      if (fresh.kind === "problem") return { kind: "stay" };
      return fresh.kind === "unchanged" ? { kind: "close" } : { kind: "move", dueAt: fresh.dueAt };
    },
  };
}
