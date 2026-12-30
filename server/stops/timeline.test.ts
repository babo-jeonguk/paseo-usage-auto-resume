import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { continuePrompt } from "../reservations/continue-prompt";
import { detectLimitStop } from "./limit";
import { detectOverloadStop } from "./overload";
import type { AgentTimelineEntry, AgentTimelineItem } from "../paseo/paseo-types";
import { latestPromptEvidence, liveTurnView } from "./timeline";

const AT = new Date("2026-10-06T03:00:00.000Z");
const RESET = { resetAt: new Date("2026-10-06T06:00:00.000Z") };
const NOTICE = "You've hit your limit · resets 3pm (Asia/Seoul)";
const completed: PluginTurnOutcome = { kind: "completed" };
const coded = (message: string): PluginTurnOutcome => ({
  kind: "failed",
  error: { code: "rate_limit_exceeded", message },
});

const said = (text: string, messageId?: string): AgentTimelineItem => ({
  type: "assistant_message",
  text,
  ...(messageId ? { messageId } : {}),
});
const asked = (text: string): AgentTimelineItem => ({ type: "user_message", text });
const warned = (message: string, level: "warning" | "info" = "warning"): AgentTimelineItem => ({
  type: "notification",
  level,
  message,
});
const plugin: AgentTimelineItem = {
  type: "plugin",
  id: "r1",
  pluginId: "stats",
  kind: "turn-stats",
  version: 1,
  data: {},
};
const tail = (...rows: Array<[string | null, AgentTimelineItem]>): AgentTimelineEntry[] =>
  rows.map(
    ([turnId, item], seqStart) =>
      ({ item, seqStart, ...(turnId === null ? {} : { turnId }) }) as unknown as AgentTimelineEntry,
  );
const items = (entries: AgentTimelineEntry[]) => entries.map(({ item }) => item);

const live = (
  entries: AgentTimelineEntry[],
  turnId: string | null,
  outcome: PluginTurnOutcome = completed,
) => detectLimitStop(liveTurnView(entries, turnId, outcome), AT);
const scanned = (entries: AgentTimelineEntry[], outcome: PluginTurnOutcome = completed) =>
  detectLimitStop(latestPromptEvidence(outcome, items(entries)), AT);

test("a tail that names turns is judged by its latest prompt only when no turn is asked for", () => {
  const entries = tail(
    ["old", asked("First")],
    ["old", { type: "error", message: "You've hit your usage limit. Try again in 9 hours." }],
    ["new", asked("Second")],
    ["new", said(NOTICE)],
  );
  assert.deepEqual(scanned(entries), RESET);
  assert.deepEqual(live(entries, "new"), RESET);
  for (const turnId of [null, " ", "elsewhere"])
    assert.equal(live(entries, turnId), null, `asked for ${turnId}`);
  assert.equal(live(entries, "old"), null);
});

test("a tail without turn IDs is judged by its latest prompt on both paths", () => {
  const entries = tail(
    [null, said(NOTICE)],
    [null, asked("Next")],
    [null, warned(NOTICE)],
    [null, plugin],
  );
  assert.deepEqual(scanned(entries), RESET);
  assert.deepEqual(live(entries, "turn-1"), RESET);
  const answered = tail([null, said(NOTICE)], [null, asked("Next")], [null, said("Done.")]);
  assert.equal(scanned(answered), null);
  assert.equal(live(answered, "turn-1"), null);
});

test("only rows of the exact turn fill in a coded failure's missing reset, never a conflicting or qualified one", () => {
  const missing = coded("Request rejected");
  const own = tail(
    ["turn-0", said("Earlier")],
    ["turn-1", asked("Go")],
    ["turn-1", warned(NOTICE)],
  );
  const unnamed = tail([null, asked("Go")], [null, warned(NOTICE)]);
  assert.deepEqual(live(own, "turn-1", missing), RESET);
  assert.deepEqual(live(unnamed, "turn-1", missing), { resetAt: null });
  assert.deepEqual(scanned(own, missing), { resetAt: null });
  assert.deepEqual(
    detectLimitStop(latestPromptEvidence(missing), AT),
    { resetAt: null },
    "the error alone",
  );
  assert.deepEqual(live(own, "turn-1", coded("Limit resets in 2 hours. Try again in 5 hours.")), {
    resetAt: null,
  });
  assert.deepEqual(
    live(own, "turn-1", coded("(Retry after 5m) only if capacity returns")),
    { resetAt: null },
    "a qualified time",
  );
  const others = tail(
    ["turn-0", warned(NOTICE)],
    ["turn-1", asked("Go")],
    ["turn-1", warned(NOTICE, "info")],
    ["turn-2", warned(NOTICE)],
  );
  assert.deepEqual(
    live(others, "turn-1", missing),
    { resetAt: null },
    "another turn's warning and an info row",
  );
});

test("an unnamed provider row interrupts the closing message of an exact turn; a plugin row does not", () => {
  const overloaded = (
    between: AgentTimelineItem,
    ...after: Array<[string | null, AgentTimelineItem]>
  ) =>
    detectOverloadStop(
      liveTurnView(
        tail(
          ["turn-1", asked("Go")],
          ["turn-1", said("API Er", "m")],
          [null, between],
          ["turn-1", said("ror: 529 Overloaded.", "m")],
          ...after,
        ),
        "turn-1",
        completed,
      ),
      "claude",
    );
  assert.equal(overloaded(plugin), true);
  assert.equal(overloaded(plugin, [null, plugin]), true);
  assert.equal(overloaded({ type: "reasoning", text: "Hm." }), false);
  assert.equal(overloaded(plugin, ["turn-1", { type: "reasoning", text: "Hm." }]), false);
});

test("neither built-in prompt, nor an answer that quotes it, reads as another stop", () => {
  for (const text of [
    continuePrompt({ custom: null }),
    continuePrompt({ custom: null, kind: "overload" }),
  ]) {
    assert.doesNotMatch(text, /overload|capacity|529|503|limit|quota|error/i);
    for (const summary of [text, `I followed these instructions: ${text}`]) {
      const timeline = [{ type: "assistant_message" as const, text: summary }];
      for (const outcome of [
        { kind: "completed" as const },
        { kind: "failed" as const, error: { message: summary } },
      ]) {
        const turn = latestPromptEvidence(outcome, timeline);
        assert.equal(detectLimitStop(turn, new Date()), null);
        for (const source of ["codex", "claude", "antigravity"] as const)
          assert.equal(detectOverloadStop(turn, source), false);
      }
    }
  }
});
