import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScheduledJob } from "../../shared/rpc";
import { delayChoices, rescheduleProblem } from "./reservation-time";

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
  const limited = job({ resetAt: new Date(2026, 9, 6, 18, 51).toISOString() });
  assert.equal(
    rescheduleProblem(limited, new Date(2026, 9, 6, 18, 0).toISOString(), now),
    "Too early — the limit resets at 18:51. Earliest is 18:53.",
  );
  assert.equal(rescheduleProblem(limited, new Date(2026, 9, 6, 18, 53).toISOString(), now), null);
  assert.equal(
    rescheduleProblem(job({}), new Date(2026, 9, 6, 17, 1, 30).toISOString(), now),
    "Too early — earliest is 17:02.",
  );
  assert.equal(rescheduleProblem(job({}), new Date(2026, 9, 13, 18, 2).toISOString(), now), "Pick a time within 7 days.");
  assert.equal(rescheduleProblem(job({}), new Date(2026, 9, 13, 18, 1).toISOString(), now), null);
  // A reset with seconds: the first whole minute after it is the earliest a user can type.
  const seconds = job({ resetAt: new Date(2026, 9, 6, 18, 51, 27).toISOString() });
  assert.equal(
    rescheduleProblem(seconds, new Date(2026, 9, 6, 18, 53).toISOString(), now),
    "Too early — the limit resets at 18:51. Earliest is 18:54.",
  );
});

test("delay presets add to the reservation's time and are offered only within the allowed window", () => {
  const at = (day: number, hours: number, minutes: number) => new Date(2026, 9, day, hours, minutes).toISOString();
  assert.deepEqual(delayChoices(job({}), now), [
    { label: "+10m", spoken: "Delay 10 minutes", dueAt: at(6, 19, 3), problem: null },
    { label: "+30m", spoken: "Delay 30 minutes", dueAt: at(6, 19, 23), problem: null },
    { label: "+1h", spoken: "Delay 1 hour", dueAt: at(6, 19, 53), problem: null },
  ]);
  const nearLimit = delayChoices(job({ dueAt: at(13, 17, 30) }), now);
  assert.deepEqual(nearLimit.map((choice) => choice.problem !== null), [false, false, true]);
});
