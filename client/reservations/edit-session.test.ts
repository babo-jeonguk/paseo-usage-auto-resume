import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ScheduledJob } from "../../shared/rpc";
import {
  editorLocks,
  editSession,
  openEditor,
  readTimeField,
  type EditEvent,
  type EditSession,
} from "./edit-session";

const DUE = "2026-10-06T05:02:00.000Z";
const job = (fields: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: `${fields.agentId ?? "a"}-1`,
  agentId: "a",
  provider: "codex",
  title: "Task",
  projectName: null,
  workspaceName: null,
  resetAt: null,
  dueAt: DUE,
  enabled: true,
  sending: false,
  background: false,
  ...fields,
});
const run = (...events: EditEvent[]) => events.reduce<EditSession | null>(editSession, null);
const NOW = new Date(2026, 9, 6, 17, 1).getTime();
const open = (kind: "time" | "note", fields: Partial<ScheduledJob> = {}): EditEvent => ({
  type: "open",
  kind,
  job: job(fields),
  now: NOW,
});
const kind = (state: EditSession | null) => state && `${state.agentId}:${state.kind}`;

test("extra instructions open with the saved note and the reservation's time", () => {
  const { opened, ...rest } = run(open("note", { note: "Rerun the tests" }))!;
  assert.equal(typeof opened, "object");
  assert.deepEqual(rest, {
    agentId: "a",
    reservation: "a-1",
    kind: "note",
    pin: DUE,
    draft: "Rerun the tests",
    initial: "Rerun the tests",
    saving: false,
    problem: null,
    time: null,
  });
});

test("a time editor opens on the reservation's own minute and day, as of when it opened", () => {
  const state = run(open("time", { dueAt: new Date(2026, 9, 6, 18, 53, 27).toISOString() }));
  assert.deepEqual(state?.time, {
    start: { text: "18:53", day: 0, openedAt: NOW },
    entry: { text: "18:53", day: 0 },
  });
});

test("a typed time and day live with the surface, so a row drawn again under another day heading keeps them", () => {
  const opened = new Date(2026, 9, 6, 23, 59, 55).getTime();
  const row = job({ dueAt: new Date(2026, 9, 7, 0, 30, 27).toISOString() });
  const typed = run(
    { type: "open", kind: "time", job: row, now: opened },
    { type: "set-time", entry: { text: "00:45", day: 1 } },
    { type: "sync", jobs: [row] },
  );
  assert.deepEqual(typed?.time, {
    start: { text: "00:30", day: 1, openedAt: opened },
    entry: { text: "00:45", day: 1 },
  });
});

test("a time entry changes only an open time editor, and typed extra instructions never touch it", () => {
  const entry = { text: "07:30", day: 1 };
  assert.equal(run({ type: "set-time", entry }), null);
  const note = run(open("note", { note: "Rerun the tests" }), { type: "set-time", entry });
  assert.equal(note?.time, null);
  assert.equal(note?.draft, "Rerun the tests");
  const time = run(open("time"), { type: "type", text: "draft" });
  assert.equal(time?.draft, "");
  assert.deepEqual(time?.time?.entry, run(open("time"))?.time?.entry);
});

test("while extra instructions are open nothing else opens, in this row or another", () => {
  const writing = [open("note"), { type: "type", text: "draft" }] as EditEvent[];
  assert.equal(kind(run(...writing, open("time"))), "a:note");
  assert.equal(kind(run(...writing, open("time", { agentId: "b" }))), "a:note");
  assert.equal(kind(run(...writing, open("note", { agentId: "b" }))), "a:note");
  assert.equal(run(...writing, open("time", { agentId: "b" }))?.draft, "draft");
});

test("while a time is open no extra instructions open, but another time replaces it", () => {
  assert.equal(kind(run(open("time"), open("note"))), "a:time");
  assert.equal(kind(run(open("time"), open("note", { agentId: "b" }))), "a:time");
  assert.equal(kind(run(open("time"), open("time", { agentId: "b" }))), "b:time");
});

test("nothing opens on a reservation being sent", () => {
  assert.equal(run(open("note", { sending: true })), null);
  assert.equal(run(open("time", { sending: true })), null);
});

test("an editor whose reservation is gone closes, so a later one opens without it", () => {
  for (const editor of ["time", "note"] as const) {
    const gone = run(open(editor), { type: "sync", jobs: [job({ agentId: "b" })] });
    assert.equal(gone, null, editor);
    assert.deepEqual(
      editorLocks(gone),
      { time: false, note: false },
      "the other rows are free again",
    );
    assert.equal(
      editSession(gone, { type: "sync", jobs: [job({ dueAt: "2026-10-06T09:00:00.000Z" })] }),
      null,
    );
  }
});

test("an editor closes when another reservation for the same agent replaces its own", () => {
  for (const editor of ["time", "note"] as const) {
    assert.equal(run(open(editor), { type: "sync", jobs: [job({ id: "a-2" })] }), null, editor);
  }
});

test("a time editor closes when its reservation moves or starts sending; extra instructions stay with the reservation", () => {
  const moved = [job({ dueAt: "2026-10-07T00:10:00.000Z" })];
  assert.equal(run(open("time"), { type: "sync", jobs: moved }), null);
  assert.equal(run(open("time"), { type: "sync", jobs: [job({ sending: true })] }), null);
  const note = run(open("note"), { type: "type", text: "keep me" }, { type: "sync", jobs: moved });
  assert.deepEqual(
    [note?.draft, note?.reservation],
    ["keep me", "a-1"],
    "the save goes to the same reservation at its new time",
  );
  assert.equal(kind(run(open("note"), { type: "sync", jobs: [job({ sending: true })] })), "a:note");
});

test("Cancel and Escape wait for a save in flight", () => {
  const saving = [open("note"), { type: "save" }] as EditEvent[];
  assert.equal(kind(run(...saving, { type: "cancel" })), "a:note");
  assert.equal(kind(run(...saving, { type: "escape" })), "a:note");
  assert.equal(
    run(...saving, { type: "type", text: "late" })?.draft,
    "",
    "the text is locked while saving",
  );
});

test("Escape closes only an untouched editor, ignoring spaces at either end", () => {
  assert.equal(run(open("note", { note: "x" }), { type: "escape" }), null);
  assert.equal(
    run(open("note", { note: "x" }), { type: "type", text: "  x " }, { type: "escape" }),
    null,
  );
  assert.equal(
    kind(run(open("note", { note: "x" }), { type: "type", text: "xy" }, { type: "escape" })),
    "a:note",
  );
  assert.equal(
    kind(run(open("time"), { type: "escape" })),
    "a:time",
    "the time editor handles its own keys",
  );
});

test("a save's result reaches only the editor that made it", () => {
  const first = run(open("note"), { type: "save" })!;
  assert.equal(editSession(first, { type: "saved", opened: first.opened }), null);
  const gone = editSession(first, { type: "sync", jobs: [] });
  const again = editSession(
    editSession(gone, open("note", { id: "a-2", dueAt: "2026-10-06T10:02:00.000Z" })),
    { type: "save" },
  );
  for (const late of [
    { type: "saved", opened: first.opened },
    { type: "refused", opened: first.opened, problem: "x" },
    { type: "failed", opened: first.opened, problem: "x" },
  ] as EditEvent[]) {
    assert.equal(editSession(again, late), again, late.type);
  }
  const idle = run(open("note"))!;
  assert.equal(
    editSession(idle, { type: "saved", opened: idle.opened }),
    idle,
    "no save was in flight",
  );
});

test("a refused or failed save keeps the text and says why", () => {
  const saving = run(open("note"), { type: "type", text: "draft" }, { type: "save" })!;
  const refused = editSession(saving, {
    type: "refused",
    opened: saving.opened,
    problem: "sending",
  });
  assert.deepEqual(
    [refused?.draft, refused?.saving, refused?.problem],
    ["draft", false, "sending"],
  );
  const failed = editSession(saving, { type: "failed", opened: saving.opened, problem: "retry" });
  assert.deepEqual(
    [failed?.draft, failed?.pin, failed?.saving, failed?.problem],
    ["draft", DUE, false, "retry"],
  );
  assert.equal(
    editSession(failed, { type: "save" })?.problem,
    null,
    "a new save clears the last problem",
  );
});

test("a time saved for a reservation closes only that reservation's time editor", () => {
  assert.equal(run(open("time"), { type: "moved", reservation: "a-1" }), null);
  assert.equal(
    kind(run(open("time"), { type: "moved", reservation: "b-1" })),
    "a:time",
    "another row's +10m leaves it open",
  );
  assert.equal(kind(run(open("note"), { type: "moved", reservation: "a-1" })), "a:note");
});

test("an open editor's locks", () => {
  assert.deepEqual(editorLocks(null), { time: false, note: false });
  assert.deepEqual(editorLocks(run(open("time"))), { time: false, note: true });
  assert.deepEqual(editorLocks(run(open("note"))), { time: true, note: true });
});

const on = (day: number, hours: number, minutes: number, seconds = 0, ms = 0) =>
  new Date(2026, 9, day, hours, minutes, seconds, ms);
function timeEditor(t: TestContext, row: ScheduledJob, opened = NOW) {
  let clock = opened;
  t.mock.method(Date, "now", () => clock);
  let state = editSession(null, openEditor("time", row));
  let shown = row;
  return {
    at: (time: Date) => {
      clock = time.getTime();
    },
    type: (text: string, day: number) => {
      state = editSession(state, { type: "set-time", entry: { text, day } });
    },
    refresh: (fields: Partial<ScheduledJob>) => {
      shown = { ...shown, ...fields };
      state = editSession(state, { type: "sync", jobs: [shown] });
    },
    entry: () => state!.time!.entry,
    read: (locked = false) => readTimeField(state!.time!, shown, locked),
  };
}
const EARLY = (time: string) => ({ kind: "problem", message: `Too early — earliest is ${time}.` });
const time = (date: Date) => ({ kind: "time", dueAt: date.toISOString() });
const move = (date: Date) => ({ kind: "move", dueAt: date.toISOString() });

test("a typed time is read on the chosen day in local time, and moves the reservation there", (t) => {
  const editor = timeEditor(t, job({ dueAt: on(9, 4, 13).toISOString() }));
  for (const [text, day, expected] of [
    ["07:30", 1, on(7, 7, 30)],
    ["7:35", 1, on(7, 7, 35)],
    ["2215", 0, on(6, 22, 15)],
    ["705", 1, on(7, 7, 5)],
    [" 23:59 ", 3, on(9, 23, 59)],
  ] as const) {
    editor.type(text, day);
    const field = editor.read();
    assert.deepEqual(
      [field.feedback, field.disabled, field.save()],
      [time(expected), false, move(expected)],
      text,
    );
  }
  for (const bad of ["", "24:00", "12:60", "noon", "1:2", "12:345", "7.30"]) {
    editor.type(bad, 0);
    const field = editor.read();
    assert.deepEqual(
      [field.feedback, field.disabled, field.save()],
      [{ kind: "problem", message: "Enter a time like 07:30." }, true, { kind: "stay" }],
      bad,
    );
    assert.equal(editor.entry().text, bad, "what was typed stays");
  }
});

test("the days offered are today and tomorrow, plus the reservation's own day when it is later", (t) => {
  const near = [
    { offset: 0, label: "Today" },
    { offset: 1, label: "Tomorrow" },
  ];
  assert.deepEqual(timeEditor(t, job({ dueAt: on(6, 18, 53).toISOString() })).read().choices, near);
  t.mock.restoreAll();
  const weekly = timeEditor(t, job({ dueAt: on(9, 4, 13, 9).toISOString() }));
  assert.deepEqual(weekly.read().choices, [...near, { offset: 3, label: "Fri, Oct 9" }]);
  assert.deepEqual(weekly.entry(), { text: "04:13", day: 3 }, "it opens on that day");
});

test("the reservation's own minute only closes the editor, however it is spelled and whatever the range", (t) => {
  for (const [name, row, spellings] of [
    [
      "a reset with seconds",
      job({ resetAt: on(6, 18, 51, 27).toISOString(), dueAt: on(6, 18, 53, 27).toISOString() }),
      ["18:53", "1853", " 18:53"],
    ],
    [
      "a jittered overload retry",
      job({ kind: "overload", dueAt: on(6, 17, 1, 41, 512).toISOString() }),
      ["17:01"],
    ],
    [
      "a check within the minute",
      job({ waiting: "usage", dueAt: on(6, 17, 1, 30).toISOString() }),
      ["17:01"],
    ],
    [
      "turned off",
      job({ enabled: false, dueAt: on(6, 9, 5).toISOString() }),
      ["09:05", "9:05", "905"],
    ],
    ["due yesterday", job({ dueAt: on(5, 18, 53, 27).toISOString() }), ["18:53"]],
  ] as const) {
    const editor = timeEditor(t, row);
    assert.equal(editor.entry().day, 0, name);
    editor.at(on(6, 19, 0));
    for (const text of spellings) {
      editor.type(text, 0);
      const field = editor.read();
      assert.deepEqual(
        [field.feedback, field.disabled, field.save()],
        [{ kind: "time", dueAt: row.dueAt }, false, { kind: "close" }],
        `${name}: ${text}`,
      );
    }
    const [hours, minutes] = [new Date(row.dueAt).getHours(), new Date(row.dueAt).getMinutes()];
    editor.type(spellings[0], 1);
    assert.deepEqual(editor.read().save(), move(on(7, hours, minutes)), `${name}: tomorrow`);
    t.mock.restoreAll();
  }
});

test("a reservation due yesterday opens on today, so a changed minute is today's", (t) => {
  const editor = timeEditor(t, job({ dueAt: on(5, 18, 53, 27).toISOString() }));
  editor.type("18:54", 0);
  assert.deepEqual(editor.read().save(), move(on(6, 18, 54)));
});

test("a changed minute is checked against the reservation's reset as last refreshed", (t) => {
  const editor = timeEditor(
    t,
    job({ resetAt: on(6, 18, 51, 27).toISOString(), dueAt: on(6, 18, 53, 27).toISOString() }),
  );
  editor.type("18:52", 0);
  assert.deepEqual(editor.read().feedback, {
    kind: "problem",
    message: "Too early — the limit resets at 18:51. Earliest is 18:54.",
  });
  editor.type("18:54", 0);
  assert.deepEqual(editor.read().save(), move(on(6, 18, 54)), "the earliest it names saves");
  editor.refresh({ resetAt: on(6, 19, 0).toISOString() });
  assert.deepEqual(editor.read().feedback, {
    kind: "problem",
    message: "Too early — the limit resets at 19:00. Earliest is 19:02.",
  });
});

test("an editor open across midnight keeps the days it offered when it opened", (t) => {
  const row = job({ dueAt: on(7, 0, 30, 27).toISOString() });
  const editor = timeEditor(t, row, on(6, 23, 59, 55).getTime());
  const { choices } = editor.read();
  editor.at(on(7, 0, 0, 5));
  editor.refresh({});
  assert.deepEqual(editor.read().choices, choices);
  assert.deepEqual(
    [editor.read().feedback, editor.read().save()],
    [{ kind: "time", dueAt: row.dueAt }, { kind: "close" }],
  );
  editor.type("00:45", 1);
  assert.deepEqual(editor.read().save(), move(on(7, 0, 45)), "Tomorrow is still October 7");
  editor.type("23:59", 0);
  assert.deepEqual(editor.read().feedback, EARLY("00:02"), "Today is October 6, now past");
  t.mock.restoreAll();
  const further = timeEditor(
    t,
    job({ dueAt: on(8, 4, 13).toISOString() }),
    on(6, 23, 59, 55).getTime(),
  );
  further.at(on(7, 0, 0, 5));
  assert.deepEqual(
    further.read().choices.map(({ offset }) => offset),
    [0, 1, 2],
  );
});

test("a time that falls out of the range before Save is pressed is not sent", (t) => {
  const editor = timeEditor(
    t,
    job({ waiting: "usage", dueAt: on(6, 17, 30).toISOString() }),
    on(6, 17, 0, 59).getTime(),
  );
  editor.type("17:02", 0);
  const shown = editor.read();
  assert.deepEqual([shown.feedback, shown.disabled], [time(on(6, 17, 2)), false]);
  editor.at(on(6, 17, 1, 5));
  assert.deepEqual(shown.save(), { kind: "stay" }, "the button drawn before");
  assert.deepEqual(
    [editor.read().feedback, editor.read().disabled],
    [EARLY("17:03"), true],
    "drawn again, it says why",
  );
  editor.type("17:03", 0);
  assert.deepEqual(editor.read().save(), move(on(6, 17, 3)));
});

test("a waiting reservation whose time comes keeps its editor open, and only Resume now sends it", (t) => {
  const waits = { enabled: false, waitingForYou: true, dueAt: on(6, 17, 30).toISOString() };
  const late = {
    kind: "problem",
    message: "Its time has passed. Only Resume now sends it.",
  };
  for (const [text, before] of [
    ["18:00", move(on(6, 18, 0))],
    ["17:30", { kind: "close" }],
    ["noon", { kind: "stay" }],
  ] as const) {
    const editor = timeEditor(t, job(waits), on(6, 17, 0).getTime());
    editor.type(text, 0);
    editor.at(on(6, 17, 29, 59, 999));
    const shown = editor.read();
    assert.deepEqual(shown.save(), before, text);
    editor.at(on(6, 17, 30));
    editor.refresh({ title: "Renamed" });
    assert.deepEqual(shown.save(), { kind: "stay" }, `${text}: the button drawn before`);
    const field = editor.read();
    assert.deepEqual(
      [field.feedback, field.disabled, field.save()],
      [late, true, { kind: "stay" }],
      text,
    );
    assert.deepEqual(editor.entry(), { text, day: 0 }, "what was typed stays");
    t.mock.restoreAll();
  }

  const other = timeEditor(t, job({ dueAt: waits.dueAt }), on(6, 17, 0).getTime());
  other.at(on(6, 17, 30));
  assert.deepEqual(other.read().save(), { kind: "close" });
  other.type("18:00", 0);
  assert.deepEqual(other.read().save(), move(on(6, 18, 0)));
});

test("a locked time editor saves nothing and keeps showing the time typed", (t) => {
  const editor = timeEditor(t, job({ dueAt: on(6, 18, 53).toISOString() }));
  assert.deepEqual(
    [editor.read(true).disabled, editor.read(true).save()],
    [true, { kind: "stay" }],
    "not even an unchanged one closes",
  );
  editor.type("19:30", 0);
  const field = editor.read(true);
  assert.deepEqual(
    [field.feedback, field.disabled, field.save()],
    [time(on(6, 19, 30)), true, { kind: "stay" }],
  );
});
