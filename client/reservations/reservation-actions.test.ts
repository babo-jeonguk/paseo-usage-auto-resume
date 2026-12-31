import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScheduledJob } from "../../shared/rpc";
import {
  conversationActions,
  listHeaderActions,
  listRowActions,
  reservationTime,
} from "./reservation-actions";

const job = (overrides: Partial<ScheduledJob>): ScheduledJob => ({
  id: "a-1",
  agentId: "a",
  provider: "codex",
  title: "Task",
  projectName: null,
  workspaceName: null,
  resetAt: null,
  dueAt: new Date(2026, 9, 6, 18, 53).toISOString(),
  enabled: true,
  sending: false,
  background: false,
  ...overrides,
});
const now = new Date(2026, 9, 6, 17, 1).getTime();

test("a new time before the reset or over a week out is explained before it is sent", () => {
  const problemAt = (row: ScheduledJob, target: string, at: number) => {
    const rule = reservationTime(row, at);
    if (rule.notice !== null) assert.fail(rule.notice);
    return rule.problemAt(target);
  };
  const limited = job({ resetAt: new Date(2026, 9, 6, 18, 51).toISOString() });
  assert.equal(
    problemAt(limited, new Date(2026, 9, 6, 18, 0).toISOString(), now),
    "Too early — the limit resets at 18:51. Earliest is 18:53.",
  );
  assert.equal(problemAt(limited, new Date(2026, 9, 6, 18, 53).toISOString(), now), null);
  assert.equal(
    problemAt(job({}), new Date(2026, 9, 6, 17, 1, 30).toISOString(), now),
    "Too early — earliest is 17:02.",
  );
  assert.equal(
    problemAt(job({}), new Date(2026, 9, 13, 18, 2).toISOString(), now),
    "Pick a time within 7 days.",
  );
  assert.equal(problemAt(job({}), new Date(2026, 9, 13, 18, 1).toISOString(), now), null);
  const seconds = job({ resetAt: new Date(2026, 9, 6, 18, 51, 27).toISOString() });
  assert.equal(
    problemAt(seconds, new Date(2026, 9, 6, 18, 53).toISOString(), now),
    "Too early — the limit resets at 18:51. Earliest is 18:54.",
  );
});

test("delay presets add to the reservation's time and are offered only within the allowed window", () => {
  const at = (day: number, hours: number, minutes: number) =>
    new Date(2026, 9, day, hours, minutes).toISOString();
  const delays = conversationActions(job({}), now).schedule;
  assert.ok(delays);
  assert.deepEqual(delays.delays(), [
    { label: "+10m", spoken: "Delay 10 minutes", dueAt: at(6, 19, 3), problem: null },
    { label: "+30m", spoken: "Delay 30 minutes", dueAt: at(6, 19, 23), problem: null },
    { label: "+1h", spoken: "Delay 1 hour", dueAt: at(6, 19, 53), problem: null },
  ]);
  assert.deepEqual(listRowActions(job({}), now).schedule?.bump, {
    label: "+10m",
    spoken: "Delay 10 minutes",
    dueAt: at(6, 19, 3),
    problem: null,
  });
  const nearLimit = conversationActions(job({ dueAt: at(13, 17, 30) }), now).schedule;
  assert.ok(nearLimit);
  assert.deepEqual(
    nearLimit.delays().map((choice) => choice.problem !== null),
    [false, false, true],
  );
  assert.equal(
    listRowActions(job({ dueAt: at(13, 17, 55) }), now).schedule?.bump.problem,
    "Pick a time within 7 days.",
  );
});

test("the two surfaces offer the actions of the shown account and waiting time", () => {
  const due = Date.parse("2026-10-06T18:53:00Z");
  const held = job({ enabled: false, waitingForYou: true, dueAt: "2026-10-06T18:53:00Z" });
  const notice = "Its time has passed. Only Resume now sends it.";
  for (const [name, row, at, instructions, schedule, dismiss, resume, message] of [
    ["legacy, just before", held, due - 1, "edit", true, true, true, null],
    ["writer, exactly due", { ...held, editable: true }, due, "edit", false, true, true, notice],
    ["writer, past", held, due + 3_600_000, "edit", false, true, true, notice],
    ["reader, before", { ...held, editable: false }, due - 1, "view", false, false, false, null],
    ["reader, due", { ...held, editable: false }, due, "view", false, false, false, notice],
    ["not held, off", { ...held, waitingForYou: false }, due, "edit", true, false, true, null],
    ["on, due", job({ dueAt: "2026-10-06T18:53:00Z" }), due, "edit", true, false, true, null],
    [
      "being sent",
      { ...held, enabled: true, waitingForYou: false, sending: true },
      due - 1,
      "edit",
      true,
      false,
      true,
      null,
    ],
    [
      "verification wait",
      { ...held, enabled: true, waitingForYou: undefined, waiting: "usage" },
      due,
      "edit",
      true,
      false,
      true,
      null,
    ],
  ] as const) {
    const list = listRowActions(row, at);
    const controls = conversationActions(row, at);
    assert.deepEqual(
      [list.instructions, !!list.schedule, list.dismiss, list.notice],
      [instructions, schedule, dismiss, message],
      name,
    );
    assert.deepEqual(
      [
        controls.instructions,
        !!controls.schedule,
        controls.dismiss,
        controls.resumeNow,
        controls.readOnly,
        controls.notice,
      ],
      [instructions, schedule, dismiss, resume, !resume, message],
      name,
    );
    if (row === held && at === due - 1) {
      assert.deepEqual(
        controls.schedule?.delays().map((delay) => delay.problem),
        [null, null, null],
      );
    }
    if (name === "not held, off" || name === "on, due") {
      assert.deepEqual(
        controls.schedule?.delays().map((delay) => delay.problem),
        [null, null, null],
      );
    }
  }
});

test("the bulk switch offers one direction and sends the whole shown eligible group in order", () => {
  const at = Date.parse("2026-10-06T17:00:00Z");
  const a = job({ id: "on", agentId: "a", dueAt: "2026-10-06T18:00:00Z" });
  const held = { ...a, id: "hold", agentId: "h", enabled: false, waitingForYou: true };
  const off = { ...a, id: "off", agentId: "o", enabled: false };
  const reader = { ...a, id: "read", editable: false };
  const sent = { ...a, id: "sending", sending: true };
  const passed = { ...held, id: "past", dueAt: "2026-10-06T17:00:00Z" };
  const toggle = listHeaderActions([held, reader, sent, a, passed, off], at);
  assert.equal(toggle.readOnly, false);
  assert.ok(toggle.bulk);
  assert.deepEqual(
    [toggle.bulk.enabled, toggle.bulk.label, toggle.bulk.shortLabel],
    [false, "Turn all off", "All off"],
  );
  assert.deepEqual(toggle.bulk.input(), { enabled: false, jobs: [held, a, off] });
  const other = listHeaderActions([sent, off, reader, passed, held], at).bulk;
  assert.ok(other);
  assert.deepEqual([other.enabled, other.label, other.shortLabel], [true, "Turn all on", "All on"]);
  assert.deepEqual(other.input(), { enabled: true, jobs: [off, held] });
});

test("a switch that has only sending rows is shown; no switchable row and no write access differ", () => {
  const at = Date.parse("2026-10-06T17:00:00Z");
  const held = job({ enabled: false, waitingForYou: true, dueAt: "2026-10-06T17:00:00Z" });
  assert.deepEqual(listHeaderActions([], at), { readOnly: true, bulk: null });
  assert.deepEqual(listHeaderActions([{ ...held, editable: false }], at), {
    readOnly: true,
    bulk: null,
  });
  assert.deepEqual(listHeaderActions([held], at), { readOnly: false, bulk: null });
  const allSending = listHeaderActions([job({ sending: true })], at);
  assert.equal(allSending.readOnly, false);
  assert.ok(allSending.bulk);
  assert.deepEqual(
    [allSending.bulk.label, allSending.bulk.shortLabel, allSending.bulk.input()],
    ["Turn all on", "All on", { enabled: true, jobs: [] }],
  );
});
