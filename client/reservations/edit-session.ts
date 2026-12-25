import type { ScheduledJob } from "../../shared/rpc";
import { clockLabel, dayLabel, dayOffset } from "./local-time";
import { rescheduleProblem } from "./reservation-time";

/** The two editors a reservation offers; each surface keeps at most one open. */
export type EditorKind = "time" | "note";

/** A time editor's entry: the typed text and the chosen day, an offset from the opening day. */
export interface TimeEntry {
  text: string;
  day: number;
}

/** What the editor opened with, and what is typed. */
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

/**
 * The one editor a surface has open. It lives with the surface rather than in the editor, so a
 * row drawn again, as when its day group changes, keeps what was typed and what it was pinned to.
 */
export interface EditSession {
  /** This opening of the editor, so a save made in an earlier one never lands in it. */
  opened: object;
  agentId: string;
  /** The reservation the editor is for; another one for the same agent closes it. */
  reservation: string;
  kind: EditorKind;
  /** The reservation time the editor opened on. A time editor closes when it moves; extra instructions don't. */
  pin: string;
  /** The extra instructions as typed, and what the editor opened with. */
  draft: string;
  initial: string;
  /** The time editor's opening entry and the current entry; null for extra instructions. */
  time: TimeDraft | null;
  /** A note's save is in flight: the editor stays open, and closes only on its result. */
  saving: boolean;
  problem: string | null;
}

/** Surfaces build an open event with `openEditor`, which reads the clock as the editor opens. */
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

/**
 * Records the moment the editor is opened, because a time editor counts its days from it.
 */
export function openEditor(kind: EditorKind, job: ScheduledJob): EditEvent {
  return { type: "open", kind, job, now: Date.now() };
}

/**
 * One editor at a time. While extra instructions are open nothing else opens, so typed text is
 * never replaced; while a time is open no extra instructions open. A save's result applies only
 * to the editor that made it, and closing waits for it.
 */
export function editSession(state: EditSession | null, event: EditEvent): EditSession | null {
  switch (event.type) {
    case "open": {
      const { kind, job, now } = event;
      if (job.sending || (state && (kind === "note" || state.kind === "note"))) return state;
      const note = kind === "note" ? job.note ?? "" : "";
      const start = timeEditorStart(job, now);
      const time: TimeDraft | null = kind === "time" ? { start, entry: { text: start.text, day: start.day } } : null;
      return { opened: {}, agentId: job.agentId, reservation: job.id, kind, pin: job.dueAt, draft: note, initial: note, time, saving: false, problem: null };
    }
    case "type":
      return state?.kind === "note" && !state.saving ? { ...state, draft: event.text } : state;
    case "set-time":
      return state?.kind === "time" && state.time ? { ...state, time: { ...state.time, entry: event.entry } } : state;
    case "save":
      return state?.kind === "note" ? { ...state, saving: true, problem: null } : state;
    case "saved":
      return ownSave(state, event.opened) ? null : state;
    case "refused":
      return ownSave(state, event.opened) ? { ...state!, saving: false, problem: event.problem } : state;
    case "failed":
      return ownSave(state, event.opened) ? { ...state!, saving: false, problem: event.problem } : state;
    case "cancel":
      return state?.saving ? state : null;
    case "moved":
      // A time saved for this reservation closes its time editor, even when the time is the same.
      return state?.kind === "time" && state.reservation === event.reservation ? null : state;
    case "escape":
      // Only an untouched editor closes; typed text leaves through Cancel.
      return state?.kind === "note" && !state.saving && state.draft.trim() === state.initial ? null : state;
    case "sync":
      return synced(state, event.jobs);
  }
}

const ownSave = (state: EditSession | null, opened: object) => state?.kind === "note" && state.saving && state.opened === opened;

/**
 * The session as the latest list allows it. An editor whose reservation is gone, or replaced by
 * another for the same agent, closes. A time editor also closes when its reservation moves or
 * starts sending; extra instructions stay, since they are for the reservation, not its time.
 */
export function synced(state: EditSession | null, jobs: readonly ScheduledJob[]): EditSession | null {
  if (!state) return state;
  const job = jobs.find((entry) => entry.agentId === state.agentId);
  if (!job || job.id !== state.reservation) return null;
  if (state.kind === "time" && (job.dueAt !== state.pin || job.sending)) return null;
  return state;
}

/** What an open editor turns off: extra instructions stop everything else, a time stops notes. */
export function editorLocks(state: EditSession | null): { time: boolean; note: boolean } {
  return { time: state?.kind === "note", note: state !== null };
}

/** Today and Tomorrow, plus the job's own day when a weekly reset put it further out. */
function dayChoices(dueAt: string, openedAt: number): readonly { offset: number; label: string }[] {
  const choices = [
    { offset: 0, label: "Today" },
    { offset: 1, label: "Tomorrow" },
  ];
  const own = dayOffset(dueAt, openedAt);
  return own > 1 ? [...choices, { offset: own, label: dayLabel(dueAt, openedAt) }] : choices;
}

/** The hours and minutes a time text names, however it is spelled; null if unreadable. */
function parseTime(text: string): { hours: number; minutes: number } | null {
  const match = /^\s*(\d{1,2}):?(\d{2})\s*$/.exec(text);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return { hours, minutes };
}

/** The time `hours` and `minutes` on the day `offset` days after the day the editor opened, local time. */
function timeOnDay(hours: number, minutes: number, offset: number, openedAt: number): string {
  const date = new Date(openedAt);
  date.setDate(date.getDate() + offset);
  date.setHours(hours, minutes, 0, 0);
  return date.toISOString();
}

/**
 * What the time editor opens with: the reservation's own minute, on its day (today when it is already
 * past), plus the moment it was taken; `day` counts from the calendar day of `openedAt`.
 */
function timeEditorStart(job: ScheduledJob, now: number): TimeEntry & { openedAt: number } {
  return { text: clockLabel(job.dueAt), day: Math.max(0, dayOffset(job.dueAt, now)), openedAt: now };
}

type EntryCheck =
  | { kind: "unchanged"; dueAt: string }
  | { kind: "move"; dueAt: string }
  | { kind: "problem"; message: string };

/**
 * The one evaluation of a draft's entry. An unchanged day and hour and minute keep the reservation's
 * own time, seconds and all, and only close the editor. Any other minute is checked as the server
 * would at `now`; the typed day is counted from when the editor opened.
 */
function checkTime(time: TimeDraft, job: ScheduledJob, now: number): EntryCheck {
  const typed = parseTime(time.entry.text);
  if (!typed) return { kind: "problem", message: "Enter a time like 07:30." };
  const opened = parseTime(time.start.text);
  if (opened && time.entry.day === time.start.day && typed.hours === opened.hours && typed.minutes === opened.minutes) {
    return { kind: "unchanged", dueAt: job.dueAt };
  }
  const dueAt = timeOnDay(typed.hours, typed.minutes, time.entry.day, time.start.openedAt);
  const problem = rescheduleProblem(job, dueAt, now);
  return problem ? { kind: "problem", message: problem } : { kind: "move", dueAt };
}

/**
 * The time editor's rules, with no side effects. Call it on every render with the job as last
 * refreshed: days count from the moment the editor opened, and the range from now. Save evaluates
 * the entry again at that moment, since the field may have been drawn seconds ago.
 */
export function readTimeField(time: TimeDraft, job: ScheduledJob, locked: boolean): TimeField {
  const check = checkTime(time, job, Date.now());
  const feedback: TimeField["feedback"] = check.kind === "problem"
    ? { kind: "problem", message: check.message }
    : { kind: "time", dueAt: check.dueAt };
  const disabled = locked || check.kind === "problem";
  return {
    choices: dayChoices(job.dueAt, time.start.openedAt),
    feedback,
    disabled,
    save() {
      if (disabled) return { kind: "stay" };
      const fresh = checkTime(time, job, Date.now());
      if (fresh.kind === "problem") return { kind: "stay" };
      return fresh.kind === "unchanged" ? { kind: "close" } : { kind: "move", dueAt: fresh.dueAt };
    },
  };
}
