import type { QueryClient, UseMutationOptions } from "@tanstack/react-query";
import type { RescheduleResult, ResumeNowResult, ScheduledJob, SetNoteResult, Waiting } from "../../shared/rpc";
import type { EditEvent } from "./edit-session";
import { clockLabel, shortDay } from "./local-time";
import { historyQueryKey, jobsQueryKey } from "../common/query-keys";
import { byDueAt } from "./reservation-labels";
import { outcomeLabel } from "./reservation-history";
import { TOO_LATE, tooEarlyLabel } from "./reservation-time";
import { notifyScheduleChanged } from "./schedule-changes";

type Pin = Pick<ScheduledJob, "agentId" | "id" | "dueAt">;
type Toggle = { job: ScheduledJob; enabled: boolean };
type Move = { job: ScheduledJob; dueAt: string };
type Action = ({ kind: "toggle" } & Toggle) | ({ kind: "move" } & Move);
type Bulk = { jobs: ScheduledJob[]; enabled: boolean };
type Edit = Action | ({ kind: "bulk" } & Bulk);
type Note = { note: string; reservation: string; opened: object };
type Dispatch = (event: EditEvent) => void;
type Toast = {
  show(message: string, options?: { variant: "success" | "info" | "warning" | "error" }): void;
  error(message: string): void;
};
type Common = { hostId: string; queryClient: QueryClient; toast: Toast; dispatch: Dispatch };
type ScheduleRpc = {
  setEnabled(input: Pin & { enabled: boolean }): Promise<{ changed: boolean }>;
  reschedule(input: Pin & { newDueAt: string }): Promise<RescheduleResult>;
};
type ListRpc = ScheduleRpc & {
  setAllEnabled(input: { jobs: Pin[]; enabled: boolean }): Promise<{ changed: number }>;
};
type ControlsRpc = ScheduleRpc & { resumeNow(input: Pin): Promise<ResumeNowResult> };
type NoteRpc = { setNote(input: { agentId: string; id: string; note: string }): Promise<SetNoteResult> };
type Mutation<V, R = void, C = void> = UseMutationOptions<R, unknown, V, C>;

/** One cached row a change altered, before and after the patch. */
type Touched = { before: ScheduledJob; after: ScheduledJob };
/** What a failed change may put back: only the rows it altered, and only the fields it owns. */
type Undo = { kind: "toggle" | "move"; rows: readonly Touched[] };

function pin(job: ScheduledJob, agentId = job.agentId): Pin {
  return { agentId, id: job.id, dueAt: job.dueAt };
}

/**
 * The key of an open Resume now confirmation: the pin Send would carry, so the question lasts
 * exactly as long as what it would send. Time alone is not enough, because a new message at the
 * limit replaces a reservation with another for the same reset, so at the same time.
 */
export function resumeConfirmKey(job: ScheduledJob): string {
  return JSON.stringify(pin(job));
}

function assertChanged(result: { changed: boolean }) {
  if (!result.changed) throw new Error(SCHEDULE_CHANGED);
}

function assertRescheduled(job: ScheduledJob, result: RescheduleResult) {
  if (!result.changed) throw new Error(refusalLabel(job, result));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Could not update the schedule.";
}

/** On failure, put back only the owned fields of rows that still carry the change's values. */
function undoRows(queryClient: QueryClient, queryKey: readonly unknown[], undo: Undo | undefined) {
  if (!undo || undo.rows.length === 0) return;
  queryClient.setQueryData<ScheduledJob[]>(queryKey, (jobs) => {
    if (!jobs) return jobs;
    let restored = false;
    const next = jobs.map((entry) => {
      const change = undo.rows.find((row) => row.before.agentId === entry.agentId && row.before.id === entry.id);
      if (!change || entry.dueAt !== change.after.dueAt || entry.enabled !== change.after.enabled) return entry;
      restored = true;
      return undo.kind === "move"
        ? { ...entry, dueAt: change.before.dueAt, enabled: change.before.enabled }
        : { ...entry, enabled: change.before.enabled };
    });
    if (!restored) return jobs;
    return undo.kind === "move" ? byDueAt(next) : next;
  });
}

/**
 * Applies an edit to the cached rows the change was shown on. A row is matched by its time too,
 * because a refresh may have moved the reservation since it was shown.
 */
function applyEdit(queryClient: QueryClient, queryKey: readonly unknown[], edit: Edit, touched?: Touched[]) {
  const shown = edit.kind === "bulk" ? edit.jobs : [edit.job];
  const shownAt = new Map(shown.map((job) => [job.id, job.dueAt]));
  queryClient.setQueryData<ScheduledJob[]>(queryKey, (jobs) => {
    if (!jobs) return jobs;
    const next = jobs.map((entry) => {
      if (shownAt.get(entry.id) !== entry.dueAt) return entry;
      const after: ScheduledJob = edit.kind === "move"
        ? { ...entry, dueAt: edit.dueAt, enabled: true }
        : { ...entry, enabled: edit.enabled };
      if (after.dueAt === entry.dueAt && after.enabled === entry.enabled) return entry;
      touched?.push({ before: entry, after });
      return after;
    });
    // A move changes the order; the list header and rows read it earliest first.
    return edit.kind === "move" ? byDueAt(next) : next;
  });
}

export function listEdits(d: Common & ListRpc): {
  toggle: Mutation<Toggle, void, Undo>;
  move: Mutation<Move, void, Undo>;
  bulk: Mutation<Bulk, number, Undo>;
} {
  const { hostId, queryClient, toast, dispatch, setEnabled, reschedule, setAllEnabled } = d;
  const queryKey = jobsQueryKey(hostId);
  const historyKey = historyQueryKey(hostId);
  // A change never records a result itself, but one may have come due meanwhile.
  const settle = () => {
    notifyScheduleChanged();
    void queryClient.invalidateQueries({ queryKey: historyKey });
    return queryClient.invalidateQueries({ queryKey });
  };
  const fail = (error: unknown, undo: Undo | undefined) => {
    undoRows(queryClient, queryKey, undo);
    toast.error(errorMessage(error));
  };
  async function optimistic(edit: Edit): Promise<Undo> {
    await queryClient.cancelQueries({ queryKey });
    const rows: Touched[] = [];
    applyEdit(queryClient, queryKey, edit, rows);
    return { kind: edit.kind === "move" ? "move" : "toggle", rows };
  }

  const toggle: Mutation<Toggle, void, Undo> = {
    mutationFn: async ({ job, enabled }) => {
      assertChanged(await setEnabled({ ...pin(job), enabled }));
    },
    onMutate: ({ job, enabled }) => optimistic({ kind: "toggle", job, enabled }),
    onError: (error, _input, undo) => fail(error, undo),
    onSettled: settle,
  };

  // Moving a job turns it on, like changing an alarm's time; it may also change its day group.
  const move: Mutation<Move, void, Undo> = {
    mutationFn: async ({ job, dueAt }) => {
      assertRescheduled(job, await reschedule({ ...pin(job), newDueAt: dueAt }));
    },
    onMutate: ({ job, dueAt }) => {
      // Only this row's time editor closes; one open on another row, or a note, stays.
      dispatch({ type: "moved", reservation: job.id });
      return optimistic({ kind: "move", job, dueAt });
    },
    onError: (error, _input, undo) => fail(error, undo),
    onSettled: settle,
  };

  // Only the rows on screen change; one being sent cannot be turned off any more.
  const bulk: Mutation<Bulk, number, Undo> = {
    mutationFn: async ({ jobs, enabled }) =>
      (await setAllEnabled({ enabled, jobs: jobs.map((job) => pin(job)) })).changed,
    onMutate: ({ jobs, enabled }) => optimistic({ kind: "bulk", jobs, enabled }),
    onSuccess: (changed, { enabled }) =>
      toast.show(`${changed} ${changed === 1 ? "schedule" : "schedules"} turned ${enabled ? "on" : "off"}`),
    onError: (error, _input, undo) => fail(error, undo),
    onSettled: settle,
  };

  return { toggle, move, bulk };
}

export function controlsEdits(d: Common & ControlsRpc & { agentId: string; close(): void }): {
  action: Mutation<Action>;
  resume: Mutation<ScheduledJob, ResumeNowResult>;
} {
  const { hostId, queryClient, toast, dispatch, agentId, close, setEnabled, reschedule, resumeNow } = d;
  const queryKey = jobsQueryKey(hostId);
  const settle = () => {
    notifyScheduleChanged();
    return queryClient.invalidateQueries({ queryKey });
  };

  const action: Mutation<Action> = {
    mutationFn: async (input) => {
      await queryClient.cancelQueries({ queryKey });
      const shown = pin(input.job, agentId);
      if (input.kind === "toggle") {
        assertChanged(await setEnabled({ ...shown, enabled: input.enabled }));
      } else {
        assertRescheduled(input.job, await reschedule({ ...shown, newDueAt: input.dueAt }));
      }
    },
    onSuccess: (_result, input) => {
      if (input.kind === "move") dispatch({ type: "moved", reservation: input.job.id });
      // Reflect only an acknowledged mutation, in the sidebar's shared cache too.
      applyEdit(queryClient, queryKey, input);
      toast.show(input.kind === "toggle" ? `Auto Resume turned ${input.enabled ? "on" : "off"}` : "Resume time updated");
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: settle,
  };

  // The server checks the agent and its usage first, which can take several seconds.
  const resume: Mutation<ScheduledJob, ResumeNowResult> = {
    mutationFn: async (shown) => {
      await queryClient.cancelQueries({ queryKey });
      return resumeNow(pin(shown, agentId));
    },
    onSuccess: (result, shown) => {
      const { message, tone } = resumeNowToast(result, Date.now());
      toast.show(message, { variant: tone });
      if (result.result !== "sent") return;
      queryClient.setQueryData<ScheduledJob[]>(queryKey, (jobs) =>
        jobs?.filter((entry) => entry.id !== shown.id));
      close();
    },
    // A timeout, a lost connection or a server error: the daemon may still have finished, and sent.
    onError: () => toast.error(RESUME_NOW_UNFINISHED),
    onSettled: () => {
      notifyScheduleChanged();
      return Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: historyQueryKey(hostId) }),
      ]);
    },
  };

  return { action, resume };
}

export function noteEdit(d: Common & NoteRpc & { agentId: string }): Mutation<Note, SetNoteResult> {
  const { hostId, queryClient, toast, dispatch, agentId, setNote } = d;
  const queryKey = jobsQueryKey(hostId);
  // The results are handled here, not per call, so they still arrive if the row is drawn again.
  return {
    mutationFn: async ({ note, reservation }) => {
      await queryClient.cancelQueries({ queryKey });
      return setNote({ agentId, id: reservation, note });
    },
    onSuccess: (result, { note, reservation, opened }) => {
      // Refused only once the reservation is gone, replaced or being sent: the list then closes the editor.
      if (!result.changed) return dispatch({ type: "refused", opened, problem: noteRefusal(result.reason) });
      const saved = note.trim() || undefined;
      queryClient.setQueryData<ScheduledJob[]>(queryKey, (jobs) =>
        jobs?.map((entry) => (entry.id === reservation ? { ...entry, note: saved } : entry)));
      toast.show(saved ? "Extra instructions saved" : "Extra instructions removed", { variant: "success" });
      dispatch({ type: "saved", opened });
    },
    onError: (_error, { opened }) => dispatch({ type: "failed", opened, problem: "Couldn’t save the extra instructions. Try again." }),
    onSettled: () => {
      notifyScheduleChanged();
      return queryClient.invalidateQueries({ queryKey });
    },
  };
}

const SENDING = "This agent is continuing now.";
/** A guarded change found the reservation already ran, was canceled, or moved since it was shown. */
const SCHEDULE_CHANGED = "This schedule already ran or changed.";

function refusalLabel(job: ScheduledJob, result: Extract<RescheduleResult, { changed: false }>): string {
  switch (result.reason) {
    case "too-early":
      return tooEarlyLabel(job, result.earliest ? Date.parse(result.earliest) : Date.now());
    case "too-late":
      return TOO_LATE;
    case "sending":
      return SENDING;
    case "changed":
      return SCHEDULE_CHANGED;
  }
}

/** When Resume now got no result at all: the daemon may still have finished, and sent. */
const RESUME_NOW_UNFINISHED = "Resume now didn’t finish. Refresh to see whether the continue was sent.";

interface ResumeNowToast {
  message: string;
  /**
   * A block or a removed reservation warns, a result the user already has or a stale screen
   * informs, and only a send that failed or settings that could not be read are errors.
   */
  tone: "success" | "info" | "warning" | "error";
}

const UNVERIFIED: Record<Waiting, string> = {
  auth: "Couldn’t verify the account. Check the CLI login.",
  usage: "Couldn’t verify usage. Try again shortly.",
};

/** The toast after Resume now. */
function resumeNowToast(result: ResumeNowResult, now: number): ResumeNowToast {
  switch (result.result) {
    case "sent":
      return { tone: "success", message: "Continue sent" };
    case "used_up": {
      const until = result.until && [shortDay(result.until, now), clockLabel(result.until)].filter(Boolean).join(" ");
      return { tone: "warning", message: until ? `Usage is still used up until ${until}` : "Usage is still used up" };
    }
    case "unverified":
      return { tone: "warning", message: UNVERIFIED[result.waiting] };
    case "canceled":
      return { tone: "warning", message: outcomeLabel({ outcome: "canceled", reason: result.reason }) };
    case "send_failed":
      return { tone: "error", message: outcomeLabel({ outcome: "send_failed" }) };
    case "busy":
      return { tone: "info", message: "The agent is still working. Try again when it stops." };
    case "sending":
      return { tone: "info", message: SENDING };
    case "changed":
      return { tone: "info", message: SCHEDULE_CHANGED };
    case "unavailable":
      return { tone: "error", message: "Auto Resume settings couldn’t be read." };
  }
}

/**
 * Why a note was not saved; the editor stays open with the text until the list closes it. A note
 * follows its reservation wherever it moves, so a refusal is never solved by saving again.
 */
function noteRefusal(reason: Extract<SetNoteResult, { changed: false }>["reason"]): string {
  return reason === "sending"
    ? "This reservation is being sent, so its extra instructions can’t change."
    : "This reservation already ran, was canceled or was replaced, so these extra instructions can’t be saved.";
}
