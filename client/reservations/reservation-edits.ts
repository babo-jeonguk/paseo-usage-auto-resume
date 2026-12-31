import type { QueryClient, UseMutationOptions } from "@tanstack/react-query";
import type {
  RescheduleResult,
  ResumeNowResult,
  ScheduledJob,
  SetEnabledResult,
  SetNoteResult,
  Waiting,
} from "../../shared/rpc";
import { accessDenied } from "../../shared/access";
import type { EditEvent } from "./edit-session";
import { clockLabel, shortDay } from "./local-time";
import { granted, NO_ACCESS, type Denied } from "../common/access";
import { historyQueryKey, jobsQueryKey } from "../common/query-keys";
import { byDueAt } from "./reservation-labels";
import { outcomeLabel } from "./reservation-history";
import { RESUME_NOW_ONLY, TOO_LATE, tooEarlyLabel } from "./reservation-actions";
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
  setEnabled(input: Pin & { enabled: boolean }): Promise<SetEnabledResult>;
  dismiss(input: Pin): Promise<{ changed: boolean }>;
  reschedule(input: Pin & { newDueAt: string }): Promise<RescheduleResult>;
};
type ListRpc = ScheduleRpc & {
  setAllEnabled(input: { jobs: Pin[]; enabled: boolean }): Promise<{ changed: number }>;
};
type ControlsRpc = ScheduleRpc & { resumeNow(input: Pin): Promise<ResumeNowResult> };
type NoteRpc = {
  setNote(input: { agentId: string; id: string; note: string }): Promise<SetNoteResult>;
};
type Mutation<V, R = void, C = void> = UseMutationOptions<R, unknown, V, C>;

type Touched = { before: ScheduledJob; after: ScheduledJob };
type Undo = { kind: "toggle" | "move"; rows: readonly Touched[] };

function pin(job: ScheduledJob, agentId = job.agentId): Pin {
  return { agentId, id: job.id, dueAt: job.dueAt };
}

/**
 * The time alone is not enough: a new message at the limit replaces a reservation with another that can have the same
 * reset and so the same time, and a confirmation given for the first must not send the second.
 */
export function resumeConfirmKey(job: ScheduledJob): string {
  return JSON.stringify(pin(job));
}

function assertChanged(result: { changed: boolean; resumeNowOnly?: true }) {
  if (!result.changed) {
    throw new Error(result.resumeNowOnly ? RESUME_NOW_ONLY : SCHEDULE_CHANGED);
  }
}

function assertRescheduled(job: ScheduledJob, result: RescheduleResult) {
  if (!result.changed) throw new Error(refusalLabel(job, result));
}

function errorMessage(error: unknown): string {
  if (accessDenied(error)) return NO_ACCESS;
  return error instanceof Error ? error.message : "Could not update the schedule.";
}

function updateJobs(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  change: (jobs: ScheduledJob[]) => ScheduledJob[],
) {
  queryClient.setQueryData<ScheduledJob[] | Denied>(queryKey, (answer) => {
    const jobs = granted(answer);
    return jobs === undefined ? answer : change(jobs);
  });
}

function removeJob(queryClient: QueryClient, queryKey: readonly unknown[], job: ScheduledJob) {
  updateJobs(queryClient, queryKey, (jobs) => jobs.filter((entry) => entry.id !== job.id));
}

function undoRows(queryClient: QueryClient, queryKey: readonly unknown[], undo: Undo | undefined) {
  if (!undo || undo.rows.length === 0) return;
  updateJobs(queryClient, queryKey, (jobs) => {
    let restored = false;
    const next = jobs.map((entry) => {
      const change = undo.rows.find(
        (row) => row.before.agentId === entry.agentId && row.before.id === entry.id,
      );
      if (
        !change ||
        entry.dueAt !== change.after.dueAt ||
        entry.enabled !== change.after.enabled ||
        Boolean(entry.waitingForYou) !== Boolean(change.after.waitingForYou)
      )
        return entry;
      restored = true;
      const { waitingForYou: _waitingForYou, ...rest } = entry;
      const { waitingForYou } = change.before;
      const switches = { enabled: change.before.enabled, ...(waitingForYou && { waitingForYou }) };
      return undo.kind === "move"
        ? { ...rest, dueAt: change.before.dueAt, ...switches }
        : { ...rest, ...switches };
    });
    if (!restored) return jobs;
    return undo.kind === "move" ? byDueAt(next) : next;
  });
}

/**
 * A row must match by time as well as by ID: a refresh may have moved the reservation since it was shown, and an edit
 * made for the old time must not change the newer row.
 */
function applyEdit(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  edit: Edit,
  touched?: Touched[],
) {
  const shown = edit.kind === "bulk" ? edit.jobs : [edit.job];
  const shownAt = new Map(shown.map((job) => [job.id, job.dueAt]));
  updateJobs(queryClient, queryKey, (jobs) => {
    const next = jobs.map((entry) => {
      if (shownAt.get(entry.id) !== entry.dueAt) return entry;
      // The user's own choice, on or off, ends the waiting.
      const { waitingForYou: _waitingForYou, ...rest } = entry;
      const after: ScheduledJob =
        edit.kind === "move"
          ? { ...rest, dueAt: edit.dueAt, enabled: true }
          : { ...rest, enabled: edit.enabled };
      if (after.dueAt === entry.dueAt && after.enabled === entry.enabled) return entry;
      touched?.push({ before: entry, after });
      return after;
    });
    return edit.kind === "move" ? byDueAt(next) : next;
  });
}

export function listEdits(d: Common & ListRpc): {
  toggle: Mutation<Toggle, void, Undo>;
  move: Mutation<Move, void, Undo>;
  bulk: Mutation<Bulk, number, Undo>;
  dismiss: Mutation<ScheduledJob>;
} {
  const { hostId, queryClient, toast, dispatch, setEnabled, reschedule, setAllEnabled } = d;
  const queryKey = jobsQueryKey(hostId);
  const historyKey = historyQueryKey(hostId);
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

  const move: Mutation<Move, void, Undo> = {
    mutationFn: async ({ job, dueAt }) => {
      assertRescheduled(job, await reschedule({ ...pin(job), newDueAt: dueAt }));
    },
    onMutate: ({ job, dueAt }) => {
      dispatch({ type: "moved", reservation: job.id });
      return optimistic({ kind: "move", job, dueAt });
    },
    onError: (error, _input, undo) => fail(error, undo),
    onSettled: settle,
  };

  const bulk: Mutation<Bulk, number, Undo> = {
    mutationFn: async ({ jobs, enabled }) =>
      (await setAllEnabled({ enabled, jobs: jobs.map((job) => pin(job)) })).changed,
    onMutate: ({ jobs, enabled }) => optimistic({ kind: "bulk", jobs, enabled }),
    onSuccess: (changed, { enabled }) =>
      toast.show(
        `${changed} ${changed === 1 ? "schedule" : "schedules"} turned ${enabled ? "on" : "off"}`,
      ),
    onError: (error, _input, undo) => fail(error, undo),
    onSettled: settle,
  };

  const dismiss: Mutation<ScheduledJob> = {
    mutationFn: async (job) => {
      await queryClient.cancelQueries({ queryKey });
      assertChanged(await d.dismiss(pin(job)));
    },
    onSuccess: (_result, job) => {
      removeJob(queryClient, queryKey, job);
      toast.show(DISMISSED);
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: settle,
  };

  return { toggle, move, bulk, dismiss };
}

export function controlsEdits(d: Common & ControlsRpc & { agentId: string; close(): void }): {
  action: Mutation<Action>;
  resume: Mutation<ScheduledJob, ResumeNowResult>;
  dismiss: Mutation<ScheduledJob>;
} {
  const {
    hostId,
    queryClient,
    toast,
    dispatch,
    agentId,
    close,
    setEnabled,
    reschedule,
    resumeNow,
  } = d;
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
      applyEdit(queryClient, queryKey, input);
      toast.show(
        input.kind === "toggle"
          ? `Auto Resume turned ${input.enabled ? "on" : "off"}`
          : "Resume time updated",
      );
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: settle,
  };

  const resume: Mutation<ScheduledJob, ResumeNowResult> = {
    mutationFn: async (shown) => {
      await queryClient.cancelQueries({ queryKey });
      return resumeNow(pin(shown, agentId));
    },
    onSuccess: (result, shown) => {
      const { message, tone } = resumeNowToast(result, Date.now());
      toast.show(message, { variant: tone });
      if (result.result !== "sent") return;
      removeJob(queryClient, queryKey, shown);
      close();
    },
    // The message must not say that nothing was sent: after a timeout, a lost connection or a server error the daemon
    // may still have sent the continue.
    onError: (error) =>
      toast.error(
        accessDenied(error)
          ? `${NO_ACCESS} Refresh to see whether the continue was sent.`
          : RESUME_NOW_UNFINISHED,
      ),
    onSettled: () => {
      notifyScheduleChanged();
      return Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: historyQueryKey(hostId) }),
      ]);
    },
  };

  const dismiss: Mutation<ScheduledJob> = {
    mutationFn: async (shown) => {
      await queryClient.cancelQueries({ queryKey });
      assertChanged(await d.dismiss(pin(shown, agentId)));
    },
    onSuccess: (_result, shown) => {
      removeJob(queryClient, queryKey, shown);
      toast.show(DISMISSED);
      close();
    },
    onError: (error) => toast.error(errorMessage(error)),
    onSettled: () => {
      notifyScheduleChanged();
      return Promise.all([
        queryClient.invalidateQueries({ queryKey }),
        queryClient.invalidateQueries({ queryKey: historyQueryKey(hostId) }),
      ]);
    },
  };

  return { action, resume, dismiss };
}

export function noteEdit(d: Common & NoteRpc & { agentId: string }): Mutation<Note, SetNoteResult> {
  const { hostId, queryClient, toast, dispatch, agentId, setNote } = d;
  const queryKey = jobsQueryKey(hostId);
  // These callbacks must stay in the mutation's options, not in a call of `mutate`: React Query drops the callbacks of
  // `mutate` when the component unmounts, and the editor would then stay in its saving state.
  return {
    mutationFn: async ({ note, reservation }) => {
      await queryClient.cancelQueries({ queryKey });
      // The note is saved by the reservation's ID, without its time: that a reservation was moved while the note was
      // written must not prevent the save, and a reservation that replaced it must not get the note.
      return setNote({ agentId, id: reservation, note });
    },
    onSuccess: (result, { note, reservation, opened }) => {
      if (!result.changed)
        return dispatch({ type: "refused", opened, problem: noteRefusal(result.reason) });
      const saved = note.trim() || undefined;
      updateJobs(queryClient, queryKey, (jobs) =>
        jobs.map((entry) => (entry.id === reservation ? { ...entry, note: saved } : entry)),
      );
      toast.show(saved ? "Extra instructions saved" : "Extra instructions removed", {
        variant: "success",
      });
      dispatch({ type: "saved", opened });
    },
    onError: (error, { opened }) =>
      dispatch({
        type: "failed",
        opened,
        problem: accessDenied(error)
          ? NO_ACCESS
          : "Couldn’t save the extra instructions. Try again.",
      }),
    onSettled: () => {
      notifyScheduleChanged();
      return queryClient.invalidateQueries({ queryKey });
    },
  };
}

const DISMISSED = "Resume dismissed";
const SENDING = "This agent is continuing now.";
const SCHEDULE_CHANGED = "This schedule already ran or changed.";

function refusalLabel(
  job: ScheduledJob,
  result: Extract<RescheduleResult, { changed: false }>,
): string {
  switch (result.reason) {
    case "too-early":
      return tooEarlyLabel(job, result.earliest ? Date.parse(result.earliest) : Date.now());
    case "too-late":
      return TOO_LATE;
    case "sending":
      return SENDING;
    case "changed":
      return result.resumeNowOnly ? RESUME_NOW_ONLY : SCHEDULE_CHANGED;
  }
}

const RESUME_NOW_UNFINISHED =
  "Resume now didn’t finish. Refresh to see whether the continue was sent.";

interface ResumeNowToast {
  message: string;
  tone: "success" | "info" | "warning" | "error";
}

const UNVERIFIED: Record<Waiting, string> = {
  auth: "Couldn’t verify the account. Check the CLI login.",
  usage: "Couldn’t verify usage. Try again shortly.",
};

function resumeNowToast(result: ResumeNowResult, now: number): ResumeNowToast {
  switch (result.result) {
    case "sent":
      return { tone: "success", message: "Continue sent" };
    case "used_up": {
      const until =
        result.until &&
        [shortDay(result.until, now), clockLabel(result.until)].filter(Boolean).join(" ");
      return {
        tone: "warning",
        message: until ? `Usage is still used up until ${until}` : "Usage is still used up",
      };
    }
    case "unverified":
      return { tone: "warning", message: UNVERIFIED[result.waiting] };
    case "canceled":
      return {
        tone: "warning",
        message: outcomeLabel({ outcome: "canceled", reason: result.reason }),
      };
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

function noteRefusal(reason: Extract<SetNoteResult, { changed: false }>["reason"]): string {
  return reason === "sending"
    ? "This reservation is being sent, so its extra instructions can’t change."
    : "This reservation already ran, was canceled or was replaced, so these extra instructions can’t be saved.";
}
