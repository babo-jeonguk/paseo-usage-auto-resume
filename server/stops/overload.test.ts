import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { UsageSource } from "../../shared/settings";
import type { AgentTimelineItem } from "../paseo/paseo-types";
import { detectLimitStop } from "./limit";
import { detectOverloadStop } from "./overload";
import { latestPromptEvidence } from "./timeline";

const sources: UsageSource[] = ["codex", "claude", "antigravity"];
const dir = new URL("./fixtures/", import.meta.url);
const fixtures = readdirSync(dir)
  .filter((name) => /^overload-.*\.json$/.test(name))
  .map(
    (name) =>
      JSON.parse(readFileSync(new URL(name, dir), "utf8")) as {
        source: UsageSource;
        outcome: PluginTurnOutcome;
        timeline: AgentTimelineItem[];
      },
  );

test("every provider has a captured final result", () => {
  assert.deepEqual([...new Set(fixtures.map((f) => f.source))].sort(), [...sources].sort());
});

test("real CLI final results match only their provider, including completed notices", () => {
  for (const f of fixtures) {
    const turn = latestPromptEvidence(f.outcome, f.timeline);
    assert.equal(detectLimitStop(turn, new Date()), null, `${f.source} as a limit`);
    for (const source of sources)
      assert.equal(
        detectOverloadStop(turn, source),
        source === f.source,
        `${f.source} as ${source}`,
      );
    assert.equal(
      detectOverloadStop(
        latestPromptEvidence({ kind: "canceled", reason: "user" }, f.timeline),
        f.source,
      ),
      false,
    );
    if (f.outcome.kind === "failed") {
      assert.equal(
        detectOverloadStop(
          latestPromptEvidence(f.outcome, [
            { type: "assistant_message", text: "Partial work finished" },
          ]),
          f.source,
        ),
        true,
      );
      for (const suffix of [
        " billing_error",
        " context_length_exceeded",
        " authentication failed",
      ]) {
        assert.equal(
          detectOverloadStop(
            latestPromptEvidence(
              { kind: "failed", error: { message: f.outcome.error.message + suffix } },
              [],
            ),
            f.source,
          ),
          false,
        );
      }
    }
  }
});

test("ordinary output, generic unavailable errors and other capacity products never match", () => {
  for (const text of [
    "The server was overloaded",
    "503 UNAVAILABLE",
    "500 overloaded_error",
    "502 Bad Gateway",
    "504 timeout",
    "stream was interrupted",
    "Policy-restricted capacity is unavailable. Please try again later.",
    "Flex capacity unavailable.",
  ]) {
    const failed = latestPromptEvidence({ kind: "failed", error: { message: text } });
    const completed = latestPromptEvidence({ kind: "completed" }, [
      { type: "assistant_message", text },
    ]);
    for (const source of sources) {
      assert.equal(detectOverloadStop(failed, source), false, text);
      assert.equal(detectOverloadStop(completed, source), false, text);
    }
  }
});

test("Claude matches its CLI's own overload classes and nothing that only mentions them", () => {
  const completed = { kind: "completed" } as const;
  const notice = (text: string) =>
    detectOverloadStop(
      latestPromptEvidence(completed, [{ type: "assistant_message", text }]),
      "claude",
    );
  for (const text of [
    "API Error: 529 Overloaded. This is a server-side issue, usually temporary — try again in a moment.",
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    "API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment.",
    'API Error: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  ])
    assert.equal(notice(text), true, text);
  for (const text of [
    "API Error: 5290 Overloaded.",
    "API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment.",
    "Opus is experiencing high load, please use /model to switch to Sonnet",
    "The run hit API Error: 529 Overloaded earlier, and I retried.",
  ])
    assert.equal(notice(text), false, text);
});

test("Claude reads only the short final synthetic notice", () => {
  const notice = "API Error: 529 Overloaded.";
  const assistant = (text: string, messageId?: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    messageId,
  });
  const completed = { kind: "completed" } as const;
  assert.equal(
    detectOverloadStop(latestPromptEvidence(completed, [assistant(notice)]), "claude"),
    true,
  );
  for (const text of [`Earlier: ${notice}`, notice + "x".repeat(300), notice + " billing"]) {
    assert.equal(
      detectOverloadStop(latestPromptEvidence(completed, [assistant(text)]), "claude"),
      false,
    );
  }
  assert.equal(
    detectOverloadStop(
      latestPromptEvidence(completed, [
        assistant(notice),
        { type: "user_message", text: "Next task" },
      ]),
      "claude",
    ),
    false,
  );
  assert.equal(
    detectOverloadStop(
      latestPromptEvidence(completed, [assistant(notice), assistant("Done")]),
      "claude",
    ),
    false,
  );
});

test("Claude's closing notice joins the chunks of one message, also with another plugin's row between them", () => {
  const chunk = (text: string, messageId: string): AgentTimelineItem => ({
    type: "assistant_message",
    text,
    messageId,
  });
  const row: AgentTimelineItem = {
    type: "plugin",
    id: "r1",
    pluginId: "stats",
    kind: "turn-stats",
    version: 1,
    data: {},
  };
  for (const [last, stops] of [
    ["m", true],
    ["other", false],
  ] as const) {
    const items: AgentTimelineItem[] = [
      chunk("API Error: 529 ", "m"),
      row,
      chunk("Overloaded.", last),
    ];
    assert.equal(
      detectOverloadStop(latestPromptEvidence({ kind: "completed" }, items), "claude"),
      stops,
      last,
    );
  }
});

test("Antigravity's completed form is only its CLI's whole one-line notice", () => {
  const closing = (text: string) =>
    latestPromptEvidence({ kind: "completed" }, [{ type: "assistant_message", text }]);
  const executor =
    "agent executor error: generating and executing: Error 503, Message: No capacity available for model on the server, Status: UNAVAILABLE, Details: [map[reason:MODEL_CAPACITY_EXHAUSTED]]";
  const notice = `⚠ Our servers are experiencing high traffic right now, please try again in a minute. (${executor})`;
  for (const text of [notice, `\n${notice}\n`, `⚠ ${executor}`])
    assert.equal(detectOverloadStop(closing(text), "antigravity"), true, text);
  for (const text of [
    notice.replace("⚠ ", ""),
    `The run stopped with "${notice}"`,
    `${notice} means the model had no capacity.`,
    `The run stopped with:\n${notice}`,
    `${notice}\nDone.`,
    `⚠ The run stopped.\n(${executor})`,
    notice.replace("reason:MODEL_CAPACITY_EXHAUSTED", ""),
    notice.replace("Error 503", "Error 500"),
    notice.replace("right now", "x".repeat(800)),
    notice.replace("right now", "billing"),
    notice.replace("right now", "authentication"),
  ])
    assert.equal(detectOverloadStop(closing(text), "antigravity"), false, text);
  assert.equal(
    detectOverloadStop(
      { ...closing(notice), outcome: { kind: "failed", error: { message: "agent exited" } } },
      "antigravity",
    ),
    false,
  );
});
