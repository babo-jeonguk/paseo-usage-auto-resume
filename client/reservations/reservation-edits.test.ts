import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MutationObserver, QueryClient, type MutationObserverOptions } from "@tanstack/react-query";
import type { RescheduleResult, ResumeNowResult, ScheduledJob } from "../../shared/rpc";
import type { EditEvent } from "./edit-session";
import { historyQueryKey, jobsQueryKey } from "../common/query-keys";
import { controlsEdits, listEdits, noteEdit, resumeConfirmKey } from "./reservation-edits";
import { onScheduleChanged } from "./schedule-changes";

const HOST = "host";
const at = (hour: number) => `2026-12-22T${String(hour).padStart(2, "0")}:00:00.000Z`;
const job = (agentId: string, hour: number, extra: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: `${agentId}-1`,
  agentId,
  workspaceId: "workspace",
  provider: "codex",
  title: agentId,
  projectName: null,
  workspaceName: null,
  resetAt: null,
  dueAt: at(hour),
  enabled: true,
  sending: false,
  background: false,
  ...extra,
});
const CHANGED = "This schedule already ran or changed.";
const pin = ({ agentId, id, dueAt }: ScheduledJob) => ({ agentId, id, dueAt });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function fixture(t: TestContext, seed?: ScheduledJob[]) {
  const queryClient = new QueryClient();
  const log: string[] = [];
  const events: EditEvent[] = [];
  const key = jobsQueryKey(HOST);
  if (seed) queryClient.setQueryData(key, seed);
  const cancel = queryClient.cancelQueries.bind(queryClient);
  queryClient.cancelQueries = (async (filters: never, options: never) => {
    log.push("cancel");
    await cancel(filters, options);
  }) as typeof queryClient.cancelQueries;
  const refetch: Record<string, Promise<void>> = {};
  queryClient.invalidateQueries = (async (filters: { queryKey: unknown[] }) => {
    const name = filters.queryKey[1] as string;
    assert.deepEqual(filters.queryKey, name === "jobs" ? key : historyQueryKey(HOST));
    log.push(`invalidate ${name}`);
    await refetch[name];
  }) as typeof queryClient.invalidateQueries;
  t.after(onScheduleChanged(() => log.push("wake")));
  t.after(() => queryClient.clear());
  const common = {
    hostId: HOST,
    queryClient,
    toast: {
      show: (message: string, options?: { variant: string }) => {
        log.push(`toast ${options?.variant ?? "plain"}: ${message}`);
      },
      error: (message: string) => {
        log.push(`toast error: ${message}`);
      },
    },
    dispatch: (event: EditEvent) => {
      events.push(event);
      log.push(`dispatch ${event.type}`);
    },
  };
  return {
    queryClient,
    log,
    events,
    refetch,
    common,
    jobs: () => queryClient.getQueryData<ScheduledJob[]>(key),
    setJobs: (jobs: ScheduledJob[]) => {
      queryClient.setQueryData(key, jobs);
    },
    run: <R, V, C>(options: MutationObserverOptions<R, unknown, V, C>, input: V) =>
      new MutationObserver<R, unknown, V, C>(queryClient, options).mutate(input),
  };
}

/** The steps in order, but the refreshes at the end sorted: they start together, so their order means nothing. */
const steps = (log: string[]) => {
  const at = log.findIndex((step) => step === "wake" || step.startsWith("invalidate "));
  return [...log.slice(0, at), ...log.slice(at).sort()];
};
const unused = async (): Promise<never> => {
  throw new Error("unexpected RPC");
};
const settle = () => new Promise((resolve) => setImmediate(resolve));

function list(f: ReturnType<typeof fixture>, rpc: Partial<Parameters<typeof listEdits>[0]>) {
  return listEdits({
    ...f.common,
    setEnabled: unused,
    reschedule: unused,
    setAllEnabled: unused,
    dismiss: unused,
    ...rpc,
  });
}
function controls(
  f: ReturnType<typeof fixture>,
  rpc: Partial<Parameters<typeof controlsEdits>[0]>,
) {
  return controlsEdits({
    ...f.common,
    agentId: "a",
    close: () => {
      f.log.push("close");
    },
    setEnabled: unused,
    reschedule: unused,
    resumeNow: unused,
    dismiss: unused,
    ...rpc,
  });
}

test("a list switch shows at once, sends the pin the row showed and ends without a toast", async (t) => {
  const a = job("a", 1),
    b = job("b", 2);
  const f = fixture(t, [a, b]);
  const answer = deferred<{ changed: boolean }>();
  const sent: unknown[] = [];
  const done = f.run(
    list(f, {
      setEnabled: (input) => {
        sent.push(input);
        f.log.push("rpc");
        return answer.promise;
      },
    }).toggle,
    { job: a, enabled: false },
  );
  await settle();
  assert.deepEqual(f.jobs(), [{ ...a, enabled: false }, b]);
  assert.deepEqual(sent, [{ ...pin(a), enabled: false }]);
  answer.resolve({ changed: true });
  await done;
  assert.deepEqual(steps(f.log), [
    "cancel",
    "rpc",
    "invalidate history",
    "invalidate jobs",
    "wake",
  ]);
});

test("a list move closes its time editor first, turns the row on and sorts it, all before the answer", async (t) => {
  const a = job("a", 1, { enabled: false }),
    b = job("b", 2);
  const f = fixture(t, [a, b]);
  const sent: unknown[] = [];
  await f.run(
    list(f, {
      reschedule: async (input) => {
        sent.push(input);
        f.log.push("rpc");
        assert.deepEqual(f.jobs(), [b, { ...a, dueAt: at(5), enabled: true }]);
        return { changed: true, dueAt: at(5) };
      },
    }).move,
    { job: a, dueAt: at(5) },
  );
  assert.deepEqual(sent, [{ ...pin(a), newDueAt: at(5) }]);
  assert.deepEqual(f.events, [{ type: "moved", reservation: a.id }]);
  assert.deepEqual(steps(f.log), [
    "dispatch moved",
    "cancel",
    "rpc",
    "invalidate history",
    "invalidate jobs",
    "wake",
  ]);
});

test("a list change waits for its jobs refresh but not for history", async (t) => {
  const a = job("a", 1);
  const f = fixture(t, [a]);
  const jobs = deferred<void>();
  f.refetch.jobs = jobs.promise;
  f.refetch.history = new Promise(() => {});
  let finished = false;
  const done = f
    .run(list(f, { setEnabled: async () => ({ changed: true }) }).toggle, {
      job: a,
      enabled: false,
    })
    .then(() => {
      finished = true;
    });
  await settle();
  assert.equal(finished, false);
  jobs.resolve();
  await done;
});

test("a failed list change undoes only its own row, whatever else changed meanwhile", async (t) => {
  const a = job("a", 1),
    b = job("b", 2),
    gone = job("gone", 3);
  const cases = [
    {
      name: "toggle",
      start: (edits: ReturnType<typeof list>) => f.run(edits.toggle, { job: a, enabled: false }),
    },
    {
      name: "move",
      start: (edits: ReturnType<typeof list>) => f.run(edits.move, { job: a, dueAt: at(9) }),
    },
  ];
  let f!: ReturnType<typeof fixture>;
  for (const { name, start } of cases) {
    f = fixture(t, [a, b, gone]);
    const answer = deferred<never>();
    const done = start(
      list(f, { setEnabled: () => answer.promise, reschedule: () => answer.promise }),
    );
    await settle();
    const added = job("added", 4);
    f.setJobs([
      ...f
        .jobs()!
        .filter((entry) => entry.id !== gone.id)
        .map((entry) =>
          entry.id === b.id
            ? { ...entry, enabled: false }
            : entry.id === a.id
              ? { ...entry, note: "later" }
              : entry,
        ),
      added,
    ]);
    answer.reject(new Error("offline"));
    await assert.rejects(done, /offline/);
    assert.deepEqual(f.jobs(), [{ ...a, note: "later" }, { ...b, enabled: false }, added], name);
    assert.deepEqual(
      steps(f.log).slice(-4),
      ["toast error: offline", "invalidate history", "invalidate jobs", "wake"],
      name,
    );
  }
});

test("a failed list change leaves a row that moved or was replaced since alone", async (t) => {
  const a = job("a", 1);
  for (const later of [
    { ...a, dueAt: at(7), enabled: false },
    { ...a, id: "a-2" },
    { ...a, enabled: true, dueAt: at(7) },
  ]) {
    const f = fixture(t, [a]);
    const answer = deferred<never>();
    const done = f.run(list(f, { setEnabled: () => answer.promise }).toggle, {
      job: a,
      enabled: false,
    });
    await settle();
    f.setJobs([later]);
    answer.reject(new Error("offline"));
    await assert.rejects(done);
    assert.deepEqual(f.jobs(), [later]);
  }
});

test("a failed list change keeps the waiting that a refresh brought meanwhile", async (t) => {
  const a = job("a", 1),
    b = job("b", 2);
  const waits = { ...a, enabled: false, waitingForYou: true, note: "new" };
  for (const change of ["toggle", "bulk"] as const) {
    const f = fixture(t, [a, b]);
    const answer = deferred<never>();
    const edits = list(f, {
      setEnabled: () => answer.promise,
      setAllEnabled: () => answer.promise,
    });
    const done =
      change === "toggle"
        ? f.run(edits.toggle, { job: a, enabled: false })
        : f.run(edits.bulk, { jobs: [a, b], enabled: false });
    await settle();
    const shown = f.jobs()!;
    assert.deepEqual(shown[0], { ...a, enabled: false }, change);
    f.setJobs([waits, shown[1]!]);
    answer.reject(new Error("offline"));
    await assert.rejects(done, /offline/);
    assert.deepEqual(f.jobs(), [waits, b], change);
    assert.ok(f.log.includes("toast error: offline"), change);
  }
});

test("a failed move of a waiting row brings back its time and waiting, unless a refresh changed either", async (t) => {
  const a = job("a", 1, { enabled: false, waitingForYou: true }),
    b = job("b", 2);
  const moved = { ...job("a", 5), note: "new" };
  const waitsThere = { ...a, dueAt: at(5) };
  for (const [refreshed, left] of [
    [
      [b, moved],
      [{ ...a, note: "new" }, b],
    ],
    [
      [b, waitsThere],
      [b, waitsThere],
    ],
  ] as const) {
    const f = fixture(t, [a, b]);
    const answer = deferred<never>();
    const done = f.run(list(f, { reschedule: () => answer.promise }).move, {
      job: a,
      dueAt: at(5),
    });
    await settle();
    assert.deepEqual(f.jobs(), [b, job("a", 5)]);
    f.setJobs([...refreshed]);
    answer.reject(new Error("offline"));
    await assert.rejects(done, /offline/);
    assert.deepEqual(f.jobs(), left);
  }
});

test("turning a waiting row on ends its waiting at once, and a failure brings it back", async (t) => {
  const a = job("a", 1, { enabled: false, waitingForYou: true });
  const f = fixture(t, [a]);
  const answer = deferred<never>();
  const done = f.run(list(f, { setEnabled: () => answer.promise }).toggle, {
    job: a,
    enabled: true,
  });
  await settle();
  const { waitingForYou: _waitingForYou, ...rest } = a;
  assert.deepEqual(f.jobs(), [{ ...rest, enabled: true }]);
  answer.reject(new Error("offline"));
  await assert.rejects(done);
  assert.deepEqual(f.jobs(), [a]);
});

test("a dismissed row leaves the list and closes the controls, and a refused one stays", async (t) => {
  const a = job("a", 1, { enabled: false, waitingForYou: true });
  for (const surface of ["list", "controls"] as const) {
    const f = fixture(t, [a]);
    const asked: unknown[] = [];
    let changed = false;
    const rpc = {
      dismiss: async (input: unknown) => {
        asked.push(input);
        return { changed };
      },
    };
    const { dismiss } = surface === "list" ? list(f, rpc) : controls(f, rpc);
    await assert.rejects(f.run(dismiss, a));
    assert.deepEqual(f.jobs(), [a]);
    assert.ok(f.log.includes(`toast error: ${CHANGED}`));
    changed = true;
    await f.run(dismiss, a);
    assert.deepEqual(f.jobs(), []);
    assert.deepEqual(asked, [pin(a), pin(a)]);
    assert.ok(f.log.includes("toast plain: Resume dismissed"));
    assert.equal(f.log.includes("close"), surface === "controls");
  }
});

test("a list that has not loaded stays unloaded through a change that fails", async (t) => {
  const f = fixture(t);
  await assert.rejects(
    f.run(list(f, { setEnabled: async () => ({ changed: false }) }).toggle, {
      job: job("a", 1),
      enabled: false,
    }),
  );
  assert.equal(f.jobs(), undefined);
});

test("a refused list change says why", async (t) => {
  const a = job("a", 1);
  const f = fixture(t, [a]);
  await assert.rejects(
    f.run(list(f, { setEnabled: async () => ({ changed: false }) }).toggle, {
      job: a,
      enabled: false,
    }),
  );
  assert.ok(f.log.includes(`toast error: ${CHANGED}`));
  await assert.rejects(
    f.run(list(f, { setEnabled: () => Promise.reject("text") }).toggle, { job: a, enabled: false }),
    (error) => error === "text",
  );
  assert.ok(f.log.includes("toast error: Could not update the schedule."));
  assert.deepEqual(f.jobs(), [a]);
});

test("a refused move says why, naming the earliest time the server gave", async (t) => {
  const local = (hour: number, minute: number) => new Date(2026, 9, 6, hour, minute).toISOString();
  t.mock.method(Date, "now", () => Date.parse(local(17, 1)));
  const open = job("a", 1),
    limited = job("a", 1, { resetAt: local(18, 51) });
  const cases: Array<[ScheduledJob, Extract<RescheduleResult, { changed: false }>, string]> = [
    [
      limited,
      { changed: false, reason: "too-early", earliest: local(18, 57) },
      "Too early — the limit resets at 18:51. Earliest is 18:57.",
    ],
    [
      open,
      { changed: false, reason: "too-early", earliest: local(18, 57) },
      "Too early — earliest is 18:57.",
    ],
    [open, { changed: false, reason: "too-early" }, "Too early — earliest is 17:01."],
    [open, { changed: false, reason: "too-late" }, "Pick a time within 7 days."],
    [open, { changed: false, reason: "sending" }, "This agent is continuing now."],
    [open, { changed: false, reason: "changed" }, CHANGED],
  ];
  for (const [shown, refusal, message] of cases) {
    const f = fixture(t, [shown]);
    await assert.rejects(
      f.run(list(f, { reschedule: async () => refusal }).move, { job: shown, dueAt: at(3) }),
      { message },
    );
    assert.ok(f.log.includes(`toast error: ${message}`), message);
    assert.deepEqual(f.jobs(), [shown]);
    const g = fixture(t, [shown]);
    await assert.rejects(
      g.run(controls(g, { reschedule: async () => refusal }).action, {
        kind: "move",
        job: shown,
        dueAt: at(3),
      }),
      { message },
    );
    assert.ok(g.log.includes(`toast error: ${message}`), message);
  }
});

test("a refused switch or move says that only Resume now sends it when the answer says so, whatever the row shows", async (t) => {
  const LATE = "Its time has passed. Only Resume now sends it.";
  const waits = { enabled: false, waitingForYou: true };
  const shown = [
    job("a", 1, { ...waits, dueAt: "2020-01-01T00:00:00.000Z" }),
    job("a", 1, { ...waits, dueAt: "2099-01-01T00:00:00.000Z" }),
  ];
  for (const row of shown) {
    for (const [late, message] of [
      [{ resumeNowOnly: true }, LATE],
      [{}, CHANGED],
    ] as const) {
      const rpc = {
        setEnabled: async () => ({ changed: false, ...late }) as const,
        reschedule: async () => ({ changed: false, reason: "changed", ...late }) as const,
      };
      for (const action of [
        { kind: "toggle", job: row, enabled: true },
        { kind: "move", job: row, dueAt: at(3) },
      ] as const) {
        const f = fixture(t, [row]);
        const edits = list(f, rpc);
        await assert.rejects(
          action.kind === "toggle" ? f.run(edits.toggle, action) : f.run(edits.move, action),
          { message },
        );
        const g = fixture(t, [row]);
        await assert.rejects(g.run(controls(g, rpc).action, action), { message });
        for (const surface of [f, g]) {
          assert.ok(surface.log.includes(`toast error: ${message}`), message);
          assert.ok(surface.log.includes("invalidate jobs"));
          assert.deepEqual(surface.jobs(), [row]);
        }
      }
    }
  }
});

test("a bulk switch sends the shown pins and reports the server's count, zero included", async (t) => {
  const a = job("a", 1),
    off = job("off", 2, { enabled: false }),
    late = job("late", 3),
    held = job("held", 4, { enabled: false, waitingForYou: true });
  for (const [changed, message] of [
    [0, "0 schedules turned off"],
    [1, "1 schedule turned off"],
    [2, "2 schedules turned off"],
  ] as const) {
    const f = fixture(t, [a, off, late, held]);
    const sent: unknown[] = [];
    await f.run(
      list(f, {
        setAllEnabled: async (input) => {
          assert.deepEqual(f.jobs(), [{ ...a, enabled: false }, off, late, held]);
          sent.push(input);
          return { changed };
        },
      }).bulk,
      { enabled: false, jobs: [a, off, held] },
    );
    assert.deepEqual(sent, [{ enabled: false, jobs: [pin(a), pin(off), pin(held)] }]);
    assert.deepEqual(f.jobs(), [{ ...a, enabled: false }, off, late, held]);
    assert.deepEqual(steps(f.log), [
      "cancel",
      `toast plain: ${message}`,
      "invalidate history",
      "invalidate jobs",
      "wake",
    ]);
  }
});

test("a failed bulk switch undoes only the rows it flipped", async (t) => {
  const a = job("a", 1),
    off = job("off", 2, { enabled: false }),
    c = job("c", 3);
  const f = fixture(t, [a, off, c]);
  const answer = deferred<never>();
  const done = f.run(list(f, { setAllEnabled: () => answer.promise }).bulk, {
    enabled: false,
    jobs: [a, off, c],
  });
  await settle();
  f.setJobs(f.jobs()!.map((entry) => (entry.id === c.id ? { ...entry, dueAt: at(8) } : entry)));
  answer.reject(new Error("offline"));
  await assert.rejects(done);
  assert.deepEqual(f.jobs(), [a, off, { ...c, enabled: false, dueAt: at(8) }]);
});

test("a stale list switch or move sends the time it showed and never previews on the row that moved", async (t) => {
  const shown = job("a", 1),
    moved = { ...shown, dueAt: at(2), title: "Renamed", note: "later" },
    b = job("b", 3);
  const cases = [
    {
      name: "toggle",
      start: (f: ReturnType<typeof fixture>, edits: ReturnType<typeof list>) =>
        f.run(edits.toggle, { job: shown, enabled: false }),
      events: [],
    },
    {
      name: "move",
      start: (f: ReturnType<typeof fixture>, edits: ReturnType<typeof list>) =>
        f.run(edits.move, { job: shown, dueAt: at(5) }),
      events: [{ type: "moved", reservation: shown.id }],
    },
  ];
  for (const { name, start, events } of cases) {
    const f = fixture(t, [moved, b]);
    const sent: unknown[] = [];
    const refuse =
      <R>(answer: R) =>
      async (input: unknown): Promise<R> => {
        sent.push(input);
        assert.deepEqual(f.jobs(), [moved, b], name);
        return answer;
      };
    await assert.rejects(
      start(
        f,
        list(f, {
          setEnabled: refuse({ changed: false }),
          reschedule: refuse({ changed: false, reason: "changed" } as const),
        }),
      ),
      { message: CHANGED },
    );
    assert.deepEqual(sent, [
      { ...pin(shown), ...(name === "toggle" ? { enabled: false } : { newDueAt: at(5) }) },
    ]);
    assert.deepEqual(f.jobs(), [moved, b], name);
    assert.deepEqual(f.events, events);
  }
});

test("a list change compares with the list as it is once refreshes are canceled, not as it was pressed", async (t) => {
  const a = job("a", 1),
    moved = { ...a, dueAt: at(2) };
  const f = fixture(t, [a]);
  const canceled = deferred<void>();
  const cancel = f.queryClient.cancelQueries;
  f.queryClient.cancelQueries = (async (...input: Parameters<typeof cancel>) => {
    await cancel(...input);
    await canceled.promise;
  }) as typeof cancel;
  let calls = 0;
  const done = f.run(
    list(f, {
      setEnabled: async () => {
        calls += 1;
        assert.deepEqual(f.jobs(), [moved]);
        return { changed: false };
      },
    }).toggle,
    { job: a, enabled: false },
  );
  await settle();
  f.setJobs([moved]);
  assert.equal(calls, 0);
  canceled.resolve();
  await assert.rejects(done, { message: CHANGED });
  assert.equal(calls, 1);
});

test("a bulk switch leaves a row that moved since it was shown as it is, whatever count comes back", async (t) => {
  const shown = job("a", 1),
    moved = { ...shown, dueAt: at(5) },
    b = job("b", 2),
    c = job("c", 3),
    off = job("off", 4, { enabled: false }),
    late = job("late", 6);
  for (const [changed, jobs, before, after] of [
    [0, [shown], [moved], [moved]],
    [
      1,
      [shown, b, c, off],
      [moved, b, c, off, late],
      [moved, { ...b, enabled: false }, { ...c, enabled: false }, off, late],
    ],
  ] as const) {
    const f = fixture(t, [...before]);
    const sent: unknown[] = [];
    await f.run(
      list(f, {
        setAllEnabled: async (input) => {
          sent.push(input);
          assert.deepEqual(f.jobs(), after);
          return { changed };
        },
      }).bulk,
      { enabled: false, jobs: [...jobs] },
    );
    assert.deepEqual(sent, [{ enabled: false, jobs: jobs.map(pin) }]);
    assert.deepEqual(f.jobs(), after);
    assert.ok(
      f.log.includes(
        `toast plain: ${changed} ${changed === 1 ? "schedule" : "schedules"} turned off`,
      ),
    );
  }
});

test("a popover change waits for the answer, then updates the shared list and confirms", async (t) => {
  const a = job("a", 1, { enabled: false }),
    b = job("b", 2);
  const f = fixture(t, [a, b]);
  const answer = deferred<{ changed: true; dueAt: string }>();
  const sent: unknown[] = [];
  const done = f.run(
    controls(f, {
      reschedule: (input) => {
        sent.push(input);
        return answer.promise;
      },
    }).action,
    { kind: "move", job: a, dueAt: at(5) },
  );
  await settle();
  assert.deepEqual(f.jobs(), [a, b]);
  assert.deepEqual(f.events, []);
  answer.resolve({ changed: true, dueAt: at(6) });
  await done;
  assert.deepEqual(sent, [{ ...pin(a), newDueAt: at(5) }]);
  assert.deepEqual(f.jobs(), [b, { ...a, dueAt: at(5), enabled: true }]);
  assert.deepEqual(steps(f.log), [
    "cancel",
    "dispatch moved",
    "toast plain: Resume time updated",
    "invalidate jobs",
    "wake",
  ]);

  const g = fixture(t, [a, b]);
  await g.run(controls(g, { setEnabled: async () => ({ changed: true }) }).action, {
    kind: "toggle",
    job: a,
    enabled: true,
  });
  assert.deepEqual(g.jobs(), [{ ...a, enabled: true }, b]);
  assert.deepEqual(steps(g.log), [
    "cancel",
    "toast plain: Auto Resume turned on",
    "invalidate jobs",
    "wake",
  ]);
});

test("an acknowledged popover change does not touch a row that moved or was replaced meanwhile", async (t) => {
  const a = job("a", 1);
  for (const later of [
    { ...a, dueAt: at(7) },
    { ...a, id: "a-2" },
  ]) {
    const f = fixture(t, [later]);
    await f.run(controls(f, { setEnabled: async () => ({ changed: true }) }).action, {
      kind: "toggle",
      job: a,
      enabled: false,
    });
    assert.deepEqual(f.jobs(), [later]);
    assert.ok(f.log.includes("toast plain: Auto Resume turned off"));
  }
});

test("a refused or failed popover change keeps the list and the open editor", async (t) => {
  const a = job("a", 1);
  const f = fixture(t, [a]);
  const refusal = { changed: false, reason: "sending" } as const;
  await assert.rejects(
    f.run(controls(f, { reschedule: async () => refusal }).action, {
      kind: "move",
      job: a,
      dueAt: at(5),
    }),
  );
  assert.deepEqual(f.jobs(), [a]);
  assert.deepEqual(f.events, []);
  assert.deepEqual(steps(f.log), [
    "cancel",
    "toast error: This agent is continuing now.",
    "invalidate jobs",
    "wake",
  ]);
});

test("only a sent continue leaves the list and closes the popover, after its toast", async (t) => {
  const a = job("a", 1),
    b = job("b", 2);
  const local = (day: number, hour: number, minute = 0) =>
    new Date(2026, 9, day, hour, minute).toISOString();
  t.mock.method(Date, "now", () => Date.parse(local(6, 17, 1)));
  const results: Array<[ResumeNowResult, string]> = [
    [{ result: "sent" }, "success: Continue sent"],
    [{ result: "used_up", until: local(6, 18, 53) }, "warning: Usage is still used up until 18:53"],
    [{ result: "used_up", until: local(7, 9) }, "warning: Usage is still used up until Tmr 09:00"],
    [{ result: "used_up", until: local(9, 9) }, "warning: Usage is still used up until Fri 09:00"],
    [{ result: "used_up", until: null }, "warning: Usage is still used up"],
    [
      { result: "unverified", waiting: "auth" },
      "warning: Couldn’t verify the account. Check the CLI login.",
    ],
    [
      { result: "unverified", waiting: "usage" },
      "warning: Couldn’t verify usage. Try again shortly.",
    ],
    [{ result: "canceled", reason: "new_message" }, "warning: Canceled · a newer message"],
    [{ result: "canceled", reason: "subagent" }, "warning: Canceled · subagent managed by parent"],
    [{ result: "send_failed" }, "error: Couldn’t send the continue"],
    [{ result: "busy" }, "info: The agent is still working. Try again when it stops."],
    [{ result: "sending" }, "info: This agent is continuing now."],
    [{ result: "changed" }, `info: ${CHANGED}`],
    [{ result: "unavailable" }, "error: Auto Resume settings couldn’t be read."],
  ];
  for (const [result, toast] of results) {
    const f = fixture(t, [{ ...a, dueAt: at(3) }, b]);
    const sent: unknown[] = [];
    const answer = await f.run(
      controls(f, {
        resumeNow: async (input) => {
          sent.push(input);
          return result;
        },
      }).resume,
      a,
    );
    assert.deepEqual(answer, result);
    assert.deepEqual(sent, [pin(a)]);
    assert.equal(f.jobs()!.length, result.result === "sent" ? 1 : 2);
    assert.deepEqual(steps(f.log), [
      "cancel",
      `toast ${toast}`,
      ...(result.result === "sent" ? ["close"] : []),
      "invalidate history",
      "invalidate jobs",
      "wake",
    ]);
  }
});

test("an open Resume now confirmation lasts only while the same reservation is shown at the same time", () => {
  const shown = job("a", 5);
  const key = resumeConfirmKey(shown);
  for (const same of [
    {},
    { enabled: false },
    { sending: true },
    { title: "Renamed" },
    { note: "Rerun the tests" },
  ]) {
    assert.equal(resumeConfirmKey({ ...shown, ...same }), key, JSON.stringify(same));
  }
  assert.notEqual(resumeConfirmKey({ ...shown, id: "a-2" }), key, "replaced at the same time");
  assert.notEqual(resumeConfirmKey({ ...shown, dueAt: at(6) }), key, "moved");
  assert.notEqual(resumeConfirmKey(job("b", 5, { id: shown.id })), key, "another conversation");
});

test("a Resume now without an answer says so, refreshes both lists and waits for them", async (t) => {
  for (const [first, last] of [
    ["jobs", "history"],
    ["history", "jobs"],
  ] as const) {
    const f = fixture(t, [job("a", 1)]);
    const refetches = { jobs: deferred<void>(), history: deferred<void>() };
    f.refetch.jobs = refetches.jobs.promise;
    f.refetch.history = refetches.history.promise;
    let finished = false;
    const done = f
      .run(
        controls(f, { resumeNow: () => Promise.reject(new Error("timeout")) }).resume,
        job("a", 1),
      )
      .catch(() => {
        finished = true;
      });
    await settle();
    assert.equal(finished, false);
    refetches[first].resolve();
    await settle();
    assert.equal(finished, false, `still waiting for ${last}`);
    refetches[last].resolve();
    await done;
    assert.deepEqual(steps(f.log), [
      "cancel",
      "toast error: Resume now didn’t finish. Refresh to see whether the continue was sent.",
      "invalidate history",
      "invalidate jobs",
      "wake",
    ]);
  }
});

test("a saved note follows its reservation wherever it moved and answers its own opening", async (t) => {
  const a = job("a", 1),
    opened = {};
  const f = fixture(t, [{ ...a, dueAt: at(6) }]);
  const sent: unknown[] = [];
  const edit = noteEdit({
    ...f.common,
    agentId: "a",
    setNote: async (input) => {
      sent.push(input);
      return { changed: true };
    },
  });
  await f.run(edit, { note: "  look at CI \n", reservation: a.id, opened });
  assert.deepEqual(sent, [{ agentId: "a", id: a.id, note: "  look at CI \n" }]);
  assert.deepEqual(f.jobs(), [{ ...a, dueAt: at(6), note: "look at CI" }]);
  assert.deepEqual(steps(f.log), [
    "cancel",
    "toast success: Extra instructions saved",
    "dispatch saved",
    "invalidate jobs",
    "wake",
  ]);
  const last = f.events.at(-1)!;
  assert.ok(last.type === "saved" && last.opened === opened);

  f.log.length = 0;
  await f.run(edit, { note: "  ", reservation: a.id, opened });
  assert.equal(f.jobs()![0]!.note, undefined);
  assert.ok(f.log.includes("toast success: Extra instructions removed"));
});

test("a refused or failed note keeps the list and tells the opening that sent it", async (t) => {
  const a = job("a", 1, { note: "old" }),
    opened = {};
  for (const [reason, problem] of [
    [
      "changed",
      "This reservation already ran, was canceled or was replaced, so these extra instructions can’t be saved.",
    ],
    ["sending", "This reservation is being sent, so its extra instructions can’t change."],
  ] as const) {
    const f = fixture(t, [a]);
    await f.run(
      noteEdit({ ...f.common, agentId: "a", setNote: async () => ({ changed: false, reason }) }),
      { note: "new", reservation: a.id, opened },
    );
    assert.deepEqual(f.jobs(), [a]);
    assert.deepEqual(f.events, [{ type: "refused", opened, problem }]);
    assert.deepEqual(steps(f.log), ["cancel", "dispatch refused", "invalidate jobs", "wake"]);
  }
  const f = fixture(t, [a]);
  await assert.rejects(
    f.run(
      noteEdit({ ...f.common, agentId: "a", setNote: () => Promise.reject(new Error("offline")) }),
      { note: "new", reservation: a.id, opened },
    ),
  );
  assert.deepEqual(f.jobs(), [a]);
  assert.deepEqual(f.events, [
    { type: "failed", opened, problem: "Couldn’t save the extra instructions. Try again." },
  ]);
  assert.deepEqual(steps(f.log), ["cancel", "dispatch failed", "invalidate jobs", "wake"]);
});

const NO_ACCESS = "You don’t have access to these controls.";
const refuses = async (): Promise<never> => {
  throw Object.assign(new Error("Request failed"), {
    code: "access_denied",
    requestId: "r",
    userMessage: "refused",
  });
};

test("a change refused for lack of access says so in plain words", async (t) => {
  const a = job("a", 1);
  const f = fixture(t, [a]);
  await assert.rejects(f.run(list(f, { setEnabled: refuses }).toggle, { job: a, enabled: false }));
  await assert.rejects(
    f.run(list(f, { setAllEnabled: refuses }).bulk, { jobs: [a], enabled: false }),
  );
  await assert.rejects(
    f.run(controls(f, { reschedule: refuses }).action, { kind: "move", job: a, dueAt: at(3) }),
  );
  assert.deepEqual(
    f.log.filter((step) => step.startsWith("toast")),
    Array(3).fill(`toast error: ${NO_ACCESS}`),
  );
  assert.deepEqual(f.jobs(), [a]);
  await assert.rejects(
    f.run(noteEdit({ ...f.common, agentId: "a", setNote: refuses }), {
      note: "go on",
      reservation: a.id,
      opened: a,
    }),
  );
  assert.deepEqual(f.events.at(-1), { type: "failed", opened: a, problem: NO_ACCESS });
});

test("a Resume now refused for lack of access does not claim that nothing was sent", async (t) => {
  // Paseo checks the account again after the plugin has answered, so the continue may have gone.
  const a = job("a", 1);
  const f = fixture(t, [a]);
  await assert.rejects(f.run(controls(f, { resumeNow: refuses }).resume, a));
  assert.deepEqual(
    f.log.filter((step) => step.startsWith("toast")),
    [`toast error: ${NO_ACCESS} Refresh to see whether the continue was sent.`],
  );
});

test("a change that ends after access was lost ends as it did, and brings no row back", async (t) => {
  const a = job("a", 1),
    denied = { denied: true };
  const f = fixture(t, [a]);
  const failing = deferred<{ changed: boolean }>(),
    working = deferred<{ changed: boolean }>();
  const inList = f.run(list(f, { setEnabled: () => failing.promise }).toggle, {
    job: a,
    enabled: false,
  });
  const inPopover = f.run(controls(f, { setEnabled: () => working.promise }).action, {
    kind: "toggle",
    job: a,
    enabled: false,
  });
  await settle();
  f.queryClient.setQueryData(jobsQueryKey(HOST), denied);
  const offline = new Error("offline");
  failing.reject(offline);
  working.resolve({ changed: true });
  await assert.rejects(inList, (error) => error === offline);
  await inPopover;
  assert.deepEqual(f.queryClient.getQueryData(jobsQueryKey(HOST)), denied);
  assert.deepEqual(f.log.filter((step) => step.startsWith("toast")).sort(), [
    "toast error: offline",
    "toast plain: Auto Resume turned off",
  ]);
});
