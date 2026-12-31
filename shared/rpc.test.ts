import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { rescheduleRpc, setEnabledRpc } from "./rpc";

// The app and the daemon update separately. These are the answers as an app without the marker reads them.
const olderSwitch = z.object({ changed: z.boolean() });
const olderMove = z.discriminatedUnion("changed", [
  z.object({ changed: z.literal(true), dueAt: z.string() }),
  z.object({
    changed: z.literal(false),
    reason: z.enum(["changed", "sending", "too-early", "too-late"]),
    earliest: z.string().optional(),
  }),
]);

test("a refusal marked for Resume now stays readable for an older app, and one without the mark for a newer app", () => {
  const lateSwitch = { changed: false, resumeNowOnly: true };
  const lateMove = { changed: false, reason: "changed", resumeNowOnly: true };
  assert.deepEqual(setEnabledRpc.output.parse(lateSwitch), lateSwitch);
  assert.deepEqual(rescheduleRpc.output.parse(lateMove), lateMove);
  assert.deepEqual(olderSwitch.parse(lateSwitch), { changed: false });
  assert.deepEqual(olderMove.parse(lateMove), { changed: false, reason: "changed" });
  for (const answer of [{ changed: true }, { changed: false }])
    assert.deepEqual(setEnabledRpc.output.parse(answer), answer);
  for (const answer of [
    { changed: true, dueAt: "2026-10-06T06:00:00.000Z" },
    { changed: false, reason: "changed" },
    { changed: false, reason: "sending" },
    { changed: false, reason: "too-early", earliest: "2026-10-06T06:00:00.000Z" },
    { changed: false, reason: "too-late" },
  ])
    assert.deepEqual(rescheduleRpc.output.parse(answer), answer);
});
