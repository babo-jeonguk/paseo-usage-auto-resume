import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { detectLimitStop, parseResetAt } from "./limit";
import { latestPromptEvidence } from "./timeline";

const observedAt = new Date("2026-10-06T03:00:00.000Z");
const prompt: AgentTimelineItem = { type: "user_message", text: "Implement the feature" };
const failed = (message: string) => ({ kind: "failed" as const, error: { message } });
const completed = { kind: "completed" as const };

test("Codex usage-limit failure carries a relative reset", () => {
  const stop = detectLimitStop(
    latestPromptEvidence(
      failed("You've hit your usage limit. Upgrade to Pro or try again in 2 hours 10 minutes."),
      [prompt],
    ),
    observedAt,
  );
  assert.deepEqual(stop, { resetAt: new Date("2026-10-06T05:10:00.000Z") });
});

test("gateway rate-limit wording is detected with its retry delay", () => {
  const retryAfter =
    "API Error: Request rejected (429) · This request would exceed your account's rate limit. Please try again later. (retry after 58m40s)";
  const stop = detectLimitStop(
    latestPromptEvidence(completed, [prompt, { type: "assistant_message", text: retryAfter }]),
    observedAt,
  );
  assert.deepEqual(stop, { resetAt: new Date("2026-10-06T03:58:40.000Z") });
  assert.equal(
    parseResetAt("This request would exceed your account's rate limit.", observedAt),
    null,
  );
  const cases: Array<[message: string, resetAt: string]> = [
    [
      "API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are cooling down (last error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.) (retry after 57m52s)",
      "2026-10-06T03:57:52.000Z",
    ],
    [retryAfter, "2026-10-06T03:58:40.000Z"],
    [
      "API Error: Request rejected (429) · [claude/claude-opus-5-5] This request would exceed your account's rate limit. Please try again later. (reset after 4h 57m 2s)",
      "2026-10-06T07:57:02.000Z",
    ],
  ];
  for (const [message, resetAt] of cases) {
    const coded = { kind: "failed" as const, error: { code: "rate_limit", message } };
    assert.deepEqual(
      detectLimitStop(latestPromptEvidence(coded, []), observedAt),
      { resetAt: new Date(resetAt) },
      message,
    );
  }
});

test("Codex wall-clock reset is the next such local time", () => {
  // Verbatim Codex CLI rollout error.
  const stop = detectLimitStop(
    latestPromptEvidence(
      failed(
        "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:13 AM.",
      ),
      [prompt],
    ),
    observedAt,
  );
  const expected = new Date(observedAt);
  expected.setHours(4, 13, 0, 0);
  if (expected <= observedAt) expected.setDate(expected.getDate() + 1);
  assert.equal(stop?.resetAt?.toISOString(), expected.toISOString());
});

test("Codex weekly reset with an ordinal date", () => {
  const resetAt = parseResetAt(
    "You've hit your usage limit. Try again at Oct 9th, 2026 4:13 AM.",
    observedAt,
  )!;
  assert.equal(resetAt.getTime(), new Date(2026, 9, 9, 4, 13).getTime());
});

test("Claude reports its 5-hour limit as the closing assistant message", () => {
  const stop = detectLimitStop(
    latestPromptEvidence(completed, [
      prompt,
      { type: "assistant_message", text: "You've hit your limit · resets 3pm (Asia/Seoul)" },
    ]),
    observedAt,
  );
  assert.deepEqual(stop, { resetAt: new Date("2026-10-06T06:00:00.000Z") });
});

test("Claude's separate limit notice is detected after a long ordinary answer", () => {
  // The 2026-10-10 stop had an 834-character answer and a separate 58-character notice.
  const at = new Date("2026-10-10T05:24:04.274Z");
  const notice = "You've hit your session limit · resets 2:30pm (Asia/Seoul)";
  for (const withIds of [true, false]) {
    const timeline: AgentTimelineItem[] = [
      prompt,
      {
        type: "assistant_message",
        text: "Research is still running. ".padEnd(834, "."),
        ...(withIds ? { messageId: "answer" } : {}),
      },
      { type: "assistant_message", text: notice, ...(withIds ? { messageId: "limit" } : {}) },
    ];
    assert.deepEqual(detectLimitStop(latestPromptEvidence(completed, timeline), at), {
      resetAt: new Date("2026-10-10T05:30:00.000Z"),
    });
  }
});

test("only chunks of the final message are joined, preserving a streamed reset time", () => {
  const timeline: AgentTimelineItem[] = [
    prompt,
    { type: "assistant_message", text: "Long ordinary answer. ".repeat(100), messageId: "answer" },
    { type: "assistant_message", text: "You've hit your session ", messageId: "limit" },
    { type: "assistant_message", text: "limit · resets 3", messageId: "limit" },
    { type: "assistant_message", text: "pm (Asia/Seoul)", messageId: "limit" },
  ];
  assert.deepEqual(detectLimitStop(latestPromptEvidence(completed, timeline), observedAt), {
    resetAt: new Date("2026-10-06T06:00:00.000Z"),
  });
});

test("rows another plugin appends do not hide Claude's closing limit notice", () => {
  const row = (id: string): AgentTimelineItem => ({
    type: "plugin",
    id,
    pluginId: "stats",
    kind: "turn-stats",
    version: 1,
    data: { ms: 42_000 },
  });
  const notice = "You've hit your 5-hour limit · resets 1:40am (Asia/Singapore)";
  const expected = { resetAt: new Date("2026-10-06T17:40:00.000Z") };
  for (const messageId of ["limit", undefined]) {
    const closing: AgentTimelineItem = { type: "assistant_message", text: notice, messageId };
    assert.deepEqual(
      detectLimitStop(latestPromptEvidence(completed, [prompt, closing, row("r1")]), observedAt),
      expected,
    );
    assert.deepEqual(
      detectLimitStop(
        latestPromptEvidence(completed, [prompt, closing, row("r1"), row("r2")]),
        observedAt,
      ),
      expected,
    );
  }
  assert.deepEqual(
    detectLimitStop(
      latestPromptEvidence(completed, [
        prompt,
        { type: "assistant_message", text: "You've hit your 5-hour limit · ", messageId: "limit" },
        row("r1"),
        { type: "assistant_message", text: "resets 1:40am (Asia/Singapore)", messageId: "limit" },
        row("r2"),
      ]),
      observedAt,
    ),
    expected,
    "a row between chunks of one message",
  );
});

test("a plugin row never joins separate messages or hides later activity", () => {
  const row: AgentTimelineItem = {
    type: "plugin",
    id: "r1",
    pluginId: "stats",
    kind: "turn-stats",
    version: 1,
    data: null,
  };
  const notice: AgentTimelineItem = {
    type: "assistant_message",
    text: "You've hit your session limit · resets 3pm (Asia/Seoul)",
    messageId: "limit",
  };
  for (const later of [
    {
      type: "assistant_message",
      text: "That was the old error; the task is now complete.",
      messageId: "done",
    },
    { type: "user_message", text: "Next task" },
    { type: "reasoning", text: "Checking the build." },
    {
      type: "tool_call",
      callId: "c1",
      name: "Bash",
      status: "completed",
      detail: { type: "unknown" },
    },
  ] as AgentTimelineItem[]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence(completed, [prompt, notice, row, later, row]),
        observedAt,
      ),
      null,
      later.type,
    );
  }
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(completed, [
        prompt,
        {
          type: "assistant_message",
          text: "You've hit your session limit · resets 3",
          messageId: "a",
        },
        row,
        { type: "assistant_message", text: "pm (Asia/Seoul)", messageId: "b" },
      ]),
      observedAt,
    ),
    null,
    "chunks with different IDs stay apart across a row",
  );
  assert.equal(detectLimitStop(latestPromptEvidence(completed, [prompt, row]), observedAt), null);
  assert.equal(detectLimitStop(latestPromptEvidence(completed, [row]), observedAt), null);
});

test("an earlier limit mention does not turn a subsequent normal message into a stop", () => {
  for (const withIds of [true, false]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence(completed, [
          prompt,
          {
            type: "assistant_message",
            text: "You've hit your session limit · resets 3pm (Asia/Seoul)",
            ...(withIds ? { messageId: "quote" } : {}),
          },
          {
            type: "assistant_message",
            text: "That was the old error; the task is now complete.",
            ...(withIds ? { messageId: "done" } : {}),
          },
        ]),
        observedAt,
      ),
      null,
    );
  }
});

test("a long discussion stays excluded even when its last chunk mentions a limit", () => {
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(completed, [
        prompt,
        {
          type: "assistant_message",
          text: "Parser implementation details. ".repeat(100),
          messageId: "essay",
        },
        {
          type: "assistant_message",
          text: "The example error says you've hit your session limit.",
          messageId: "essay",
        },
      ]),
      observedAt,
    ),
    null,
  );
});

test("Claude's temporary server throttle overrides the rate_limit code and other apparent notices", () => {
  const message =
    "API Error: Server is temporarily limiting requests (not your usage limit) · Request rejected";
  for (const code of ["rate_limit", undefined]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence({ kind: "failed", error: { code, message } }, [
          prompt,
          { type: "error", message: "You're out of usage credits" },
        ]),
        observedAt,
      ),
      null,
    );
  }
  assert.equal(
    detectLimitStop(latestPromptEvidence(failed(message + ": Too many requests"), []), observedAt),
    null,
  );
  assert.deepEqual(
    detectLimitStop(
      latestPromptEvidence(
        {
          kind: "failed",
          error: {
            code: "rate_limit",
            message: "You've hit your 5-hour limit · resets 3:27pm (Asia/Seoul)",
          },
        },
        [],
      ),
      observedAt,
    ),
    { resetAt: new Date("2026-10-06T06:27:00.000Z") },
  );
});

test("Codex distinguishes usage exhaustion from ambiguous rate limits and retry failures", () => {
  for (const code of [
    "rateLimitExceeded",
    "responseTooManyFailedAttempts",
    "apiKeySpendLimitExceeded",
    "otherUsageLimitExceeded",
  ]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence({ kind: "failed", error: { code, message: "Request rejected" } }, []),
        observedAt,
      ),
      null,
    );
  }
  assert.deepEqual(
    detectLimitStop(
      latestPromptEvidence(
        {
          kind: "failed",
          error: {
            code: "responseTooManyFailedAttempts",
            message:
              "exceeded retry limit, last status: 429 Too Many Requests. Try again later. If this keeps happening, check your provider's rate limits.",
          },
        },
        [],
      ),
      observedAt,
    ),
    { resetAt: null },
  );
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(
        {
          kind: "failed",
          error: {
            code: "usageLimitExceeded",
            message: "insufficient_quota: billing quota exhausted",
          },
        },
        [],
      ),
      observedAt,
    ),
    null,
  );
});

test("structured failures use stated renewals and ignore diagnostic timestamps", () => {
  const reset = (message: string) =>
    detectLimitStop(
      latestPromptEvidence(
        {
          kind: "failed",
          error: {
            code: "usageLimitExceeded",
            message,
          },
        },
        [],
      ),
      observedAt,
    );
  assert.deepEqual(reset("Request logged at 2026-10-06T07:00:00Z"), { resetAt: null });
  assert.deepEqual(reset("Last retry at 2026-10-06T07:00:00Z failed"), { resetAt: null });
  assert.deepEqual(reset("Usage limit reached. Resets at 3pm or 5pm."), { resetAt: null });
  assert.deepEqual(reset("Resets in 1 hour or resets in 60 minutes."), {
    resetAt: new Date("2026-10-06T04:00:00Z"),
  });
  assert.deepEqual(reset("Try again at Oct 9th, 2026 16:13."), {
    resetAt: new Date(2026, 9, 9, 16, 13),
  });
  assert.deepEqual(reset("Retry in 1 hour. Retry in 2 hours."), { resetAt: null });
  assert.deepEqual(reset("Retry in 1 hour 30 minutes. Request logged at 2026-10-06T07:00:00Z"), {
    resetAt: new Date("2026-10-06T04:30:00Z"),
  });
  assert.deepEqual(reset("Try again at Oct 9th, 2026 4:13 AM."), {
    resetAt: new Date(2026, 9, 9, 4, 13),
  });
});

test("explicit rate-limit failure codes work without matching provider wording", () => {
  for (const code of [
    "rate_limit",
    "rate_limit_exceeded",
    "rate_limit_error",
    "usage_limit_reached",
    "usage_limit_exceeded",
    "usageLimitExceeded",
  ]) {
    assert.deepEqual(
      detectLimitStop(
        latestPromptEvidence({ kind: "failed", error: { code, message: "Request rejected" } }, [
          prompt,
        ]),
        observedAt,
      ),
      { resetAt: null },
    );
  }
  assert.deepEqual(
    detectLimitStop(
      latestPromptEvidence(
        {
          kind: "failed",
          error: {
            code: "rate_limit_exceeded",
            message: `Diagnostic details. ${"detail ".repeat(150)} Retry in 2 hours.`,
          },
        },
        [prompt],
      ),
      observedAt,
    ),
    { resetAt: new Date("2026-10-06T05:00:00.000Z") },
  );
});

test("Antigravity Google quota refusal carries compact relative reset units", () => {
  const message =
    'Cloud Code Assist API error (429): {"error":{"code":429,"message":"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 6h53m44s.","status":"RESOURCE_EXHAUSTED"}}';
  const stop = detectLimitStop(latestPromptEvidence(failed(message), [prompt]), observedAt);
  const expectedMs = observedAt.getTime() + (6 * 3600 + 53 * 60 + 44) * 1000;
  assert.deepEqual(stop, { resetAt: new Date(expectedMs) });
});

test("Antigravity's real quota notice: Paseo passes agy's result error through unchanged", () => {
  const message =
    "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 97h9m49s.";
  const stop = detectLimitStop(latestPromptEvidence(failed(message), [prompt]), observedAt);
  assert.deepEqual(stop, {
    resetAt: new Date(observedAt.getTime() + (97 * 3600 + 9 * 60 + 49) * 1000),
  });
});

test("only the duration right after the marker counts, not digits in a later request ID", () => {
  const stop = detectLimitStop(
    latestPromptEvidence(
      failed("Rate limit reached. Try again in 20s. (request id: req_8h3kd5m2)"),
      [prompt],
    ),
    observedAt,
  );
  assert.deepEqual(stop, { resetAt: new Date(observedAt.getTime() + 20_000) });
});

test("generic failure codes and billing/context errors do not trigger code-based resumes", () => {
  for (const code of ["429", "error", "context_length_exceeded", "insufficient_quota"]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence({ kind: "failed", error: { code, message: "Request rejected" } }, [
          prompt,
        ]),
        observedAt,
      ),
      null,
    );
  }
  for (const message of [
    "insufficient_quota: billing quota exhausted",
    "context_length_exceeded: prompt is too long",
  ]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence({ kind: "failed", error: { code: "rate_limit_exceeded", message } }, [
          prompt,
        ]),
        observedAt,
      ),
      null,
    );
  }
});

test("Claude legacy epoch notice", () => {
  const stop = detectLimitStop(
    latestPromptEvidence(failed("Claude AI usage limit reached|1791266400"), [prompt]),
    observedAt,
  );
  assert.deepEqual(stop, { resetAt: new Date(1791266400 * 1000) });
});

test("a limit notice without a time is detected with an unknown reset", () => {
  assert.deepEqual(
    detectLimitStop(latestPromptEvidence(failed("Rate limit exceeded"), [prompt]), observedAt),
    { resetAt: null },
  );
});

test("workspace credit notices are limit stops without a guessed reset", () => {
  for (const message of [
    "Your workspace is out of credits. Ask your workspace owner to refill in order to continue.",
    "Your AI credits balance is too low to continue.",
    "You hit your spend cap set in your workspace. Increase your spend cap to continue.",
  ])
    assert.deepEqual(detectLimitStop(latestPromptEvidence(failed(message), []), observedAt), {
      resetAt: null,
    });
});

test("a synthetic credit notice with an explicit reset preserves that time", () => {
  assert.deepEqual(
    detectLimitStop(
      latestPromptEvidence(failed("Your workspace is out of credits. Try again in 2 hours."), []),
      observedAt,
    ),
    {
      resetAt: new Date("2026-10-06T05:00:00.000Z"),
    },
  );
});

test("API billing codes and prepaid exhaustion win over generic quota patterns", () => {
  for (const message of [
    "RESOURCE_EXHAUSTED: prepaid credits depleted",
    "Quota exceeded. Check your plan and billing details.",
  ]) {
    assert.equal(detectLimitStop(latestPromptEvidence(failed(message), []), observedAt), null);
  }
  for (const code of [
    "billing_error",
    "insufficient_quota",
    "credit_balance_exhausted",
    "payment_required",
  ]) {
    assert.equal(
      detectLimitStop(
        latestPromptEvidence(
          { kind: "failed", error: { code, message: "Rate limit exceeded" } },
          [],
        ),
        observedAt,
      ),
      null,
    );
  }
});

test("context-window overflow is not a usage limit", () => {
  for (const message of [
    "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    "prompt is too long: 212000 tokens > 200000 maximum",
    "context_length_exceeded: This model's maximum context length is 272000 tokens",
  ]) {
    assert.equal(
      detectLimitStop(latestPromptEvidence(failed(message), [prompt]), observedAt),
      null,
      message,
    );
  }
});

test("ordinary failures and normal turns are not usage limits", () => {
  assert.equal(
    detectLimitStop(latestPromptEvidence(failed("Claude run failed"), [prompt]), observedAt),
    null,
  );
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(failed("Codex app-server session is closed"), [prompt]),
      observedAt,
    ),
    null,
  );
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(completed, [
        prompt,
        { type: "assistant_message", text: "Done. All tests pass." },
      ]),
      observedAt,
    ),
    null,
  );
  assert.equal(
    detectLimitStop(
      latestPromptEvidence({ kind: "canceled", reason: "interrupted" }, [prompt]),
      observedAt,
    ),
    null,
  );
});

test("discussion of limits is not a limit stop", () => {
  const essay = `I added handling for when "you've hit your usage limit" appears. ${"Details. ".repeat(120)}`;
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(completed, [prompt, { type: "assistant_message", text: essay }]),
      observedAt,
    ),
    null,
  );
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(completed, [
        prompt,
        { type: "assistant_message", text: "You've hit your limit · resets 3pm (Asia/Seoul)" },
        { type: "reasoning", text: "That was a quote from the log." },
        { type: "assistant_message", text: "Fixed the parser." },
      ]),
      observedAt,
    ),
    null,
  );
  assert.equal(
    detectLimitStop(
      latestPromptEvidence(completed, [
        { type: "user_message", text: "old" },
        { type: "assistant_message", text: "You've hit your limit · resets 3pm" },
        prompt,
        { type: "assistant_message", text: "Continuing." },
      ]),
      observedAt,
    ),
    null,
  );
});

// OpenCode 2.2.2+ display messages, which Paseo 0.15 forwards as the turn's error message and
// stores in the timeline as "[System Error] <message>". None states a reset; the reader supplies it.
const OPENCODE_GO_LIMIT =
  "OpenCode Go 5 hour usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.";
const OPENCODE_GO_LIMIT_UNNAMED =
  "OpenCode Go usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.";
// Verbatim from the 2026-11-02 opencode v2.2.5 session records.
const OPENCODE_FREE_LIMIT =
  "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.";

test("OpenCode Go and free limit messages are limit stops without a stated reset", () => {
  for (const message of [OPENCODE_GO_LIMIT, OPENCODE_GO_LIMIT_UNNAMED, OPENCODE_FREE_LIMIT]) {
    assert.deepEqual(
      detectLimitStop(latestPromptEvidence(failed(message), [prompt]), observedAt),
      { resetAt: null },
      message,
    );
    assert.deepEqual(
      detectLimitStop(
        latestPromptEvidence(completed, [
          prompt,
          { type: "assistant_message", text: `[System Error] ${message}` },
        ]),
        observedAt,
      ),
      { resetAt: null },
      `stored timeline: ${message}`,
    );
  }
});

test("OpenCode credit and model spend messages are not limit stops", () => {
  for (const message of [
    "Credit limit exceeded.",
    "You've reached the spend limit for this model. Switch models to keep going.",
  ]) {
    assert.equal(
      detectLimitStop(latestPromptEvidence(failed(message), [prompt]), observedAt),
      null,
      message,
    );
  }
});

test("one notice read as a provider's structured error and as a notice in the turn", () => {
  const iso = (time: string) => new Date(`2026-10-06T${time}Z`);
  const local = (hour: number, minute = 0) => {
    const next = new Date(observedAt);
    next.setHours(hour, minute, 0, 0);
    if (next <= observedAt) next.setDate(next.getDate() + 1);
    return next;
  };
  const cases: Array<[notice: string, structured: Date | null, inTurn: Date | null]> = [
    ["Try again in 2 hours 13 minutes", iso("05:13:00"), iso("05:13:00")],
    ["Try again in 6h53m44s", iso("09:53:44"), iso("09:53:44")],
    ["Retry after 90 minutes", iso("04:30:00"), iso("04:30:00")],
    ["Try again in a few hours", null, null],
    ["Resets in 0 minutes", null, null],
    ["Resets in 2 hours. Resets in 120 minutes.", iso("05:00:00"), iso("05:00:00")],
    ["Resets in 2 hours. Try again in 3 hours.", null, iso("05:00:00")],
    ["Resets in 2 hours or 3 hours", null, iso("05:00:00")],
    ["Resets in 2 hours or later", null, iso("05:00:00")],
    ["Resets in 2 hours (request 9)", null, iso("05:00:00")],
    ["(Retry after 5m) only if capacity returns", null, iso("03:05:00")],
    ["(Retry after 5m) or 10m", null, iso("03:05:00")],
    ["(Retry after 1h) or 60m", iso("04:00:00"), iso("04:00:00")],
    ["Gateway (limit (retry after 5m )\t)", iso("03:05:00"), iso("03:05:00")],
    ["(Resets 3pm (Asia/Seoul))", iso("06:00:00"), iso("06:00:00")],
    ["Resets at 2026-10-06T05:30:00Z", iso("05:30:00"), iso("05:30:00")],
    ["Resets at 2026-10-06T01:00:00Z", iso("01:00:00"), iso("01:00:00")],
    ["Request at 2026-10-06T05:30:00Z failed", null, iso("05:30:00")],
    ["Retry at 2026-10-06T05:30:00Z", null, iso("05:30:00")],
    ["Resets 3pm (UTC)", iso("15:00:00"), iso("15:00:00")],
    ["Resets on 3pm (UTC)", iso("15:00:00"), null],
    ["Resets at 12:30 PM (Mars/Base)", null, local(12, 30)],
    ["Resets at 13:30 PM", null, local(13, 30)],
    [
      "Try again at Oct 9th, 2026 4:13 AM",
      new Date(2026, 9, 9, 4, 13),
      new Date(2026, 9, 9, 4, 13),
    ],
    ["Try again at Oct 1st, 2026 4:13 AM", new Date(2026, 9, 1, 4, 13), null],
    [
      "Claude AI usage limit reached|1791262800",
      new Date(1791262800_000),
      new Date(1791262800_000),
    ],
    ["Usage limit reached|1791262800", null, new Date(1791262800_000)],
  ];
  for (const [notice, structured, inTurn] of cases) {
    const text = notice.includes("|") ? notice : `Usage limit reached. ${notice}`;
    const coded = {
      kind: "failed" as const,
      error: { code: "rate_limit_exceeded", message: text },
    };
    assert.deepEqual(
      detectLimitStop(latestPromptEvidence(coded, [prompt]), observedAt),
      { resetAt: structured },
      `structured: ${notice}`,
    );
    assert.deepEqual(
      detectLimitStop(
        latestPromptEvidence(completed, [prompt, { type: "error", message: text }]),
        observedAt,
      ),
      { resetAt: inTurn },
      `in the turn: ${notice}`,
    );
  }
});
