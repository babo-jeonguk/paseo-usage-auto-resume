import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryReasonSchema, type HistoryOutcome, type HistoryReason } from "../../shared/rpc";
import { historyDateLabel, historyLabel, historySummary } from "./reservation-history";

test("every recorded result reads as one line", () => {
  const cases: Array<[HistoryOutcome, HistoryReason | undefined, string]> = [
    ["continued", undefined, "Continued"],
    ["send_failed", undefined, "Couldn’t send the continue"],
    ["skipped", undefined, "Skipped · turned off"],
    ["interrupted", undefined, "Dropped · interrupted by a restart"],
    ["gave_up", "attempts", "Gave up · stopped 24 times in a row"],
    ["gave_up", "retries", "Gave up · stopped again after 3 retries"],
    ["gave_up", "overload_retries", "Gave up · overload retries exhausted"],
    ["canceled", "overload_off", "Canceled · overload retry turned off"],
    ["gave_up", undefined, "Gave up"],
    ["canceled", "turn_started", "Canceled · turn started"],
    ["canceled", "new_message", "Canceled · a newer message"],
    ["canceled", "turn_finished", "Canceled · turn finished"],
    ["canceled", "agent_missing", "Canceled · agent not found"],
    ["canceled", "archived", "Canceled · agent archived"],
    ["canceled", "provider_changed", "Canceled · provider changed"],
    ["canceled", "model_changed", "Canceled · model changed"],
    ["canceled", "agent_busy", "Canceled · agent was busy"],
    ["canceled", "permission", "Canceled · waiting for permission"],
    ["canceled", "account_changed", "Canceled · account changed"],
    ["canceled", "api_route", "Canceled · API billing route"],
    ["canceled", "provider_off", "Canceled · provider turned off"],
    ["canceled", "background_off", "Canceled · background agents turned off"],
    ["canceled", "subagent", "Canceled · subagent managed by parent"],
    ["canceled", "unsupported_cli", "Canceled · unsupported CLI"],
    ["canceled", undefined, "Canceled"],
  ];
  for (const [outcome, reason, label] of cases)
    assert.equal(historyLabel({ outcome, reason }), label, `${outcome}/${reason}`);
  const canceledReasons = new Set(
    cases
      .filter(([outcome, reason]) => outcome === "canceled" && reason)
      .map(([, reason]) => reason),
  );
  const gaveUpReasons = new Set(["attempts", "retries", "overload_retries"]);
  for (const reason of HistoryReasonSchema.options) {
    assert.ok(canceledReasons.has(reason) || gaveUpReasons.has(reason), `${reason} has a label`);
  }
});

test("a result Resume now started says so", () => {
  assert.equal(historyLabel({ outcome: "continued", trigger: "manual" }), "Continued · Resume now");
  assert.equal(
    historyLabel({ outcome: "canceled", reason: "new_message", trigger: "manual" }),
    "Canceled · a newer message · Resume now",
  );
  assert.equal(
    historyLabel({ outcome: "canceled", reason: "subagent", trigger: "manual" }),
    "Canceled · subagent managed by parent · Resume now",
  );
  assert.equal(
    historyLabel({ outcome: "send_failed", trigger: "manual" }),
    "Couldn’t send the continue · Resume now",
  );
});

test("a continue Resume now sent after an overload says both", () => {
  assert.equal(
    historyLabel({ kind: "overload", outcome: "continued", trigger: "manual" }),
    "Continued · after overload · Resume now",
  );
});

test("the collapsed header counts results by kind", () => {
  const outcomes: HistoryOutcome[] = [
    "continued",
    "canceled",
    "continued",
    "send_failed",
    "interrupted",
    "gave_up",
    "skipped",
  ];
  assert.equal(
    historySummary(outcomes.map((outcome) => ({ outcome }))),
    "2 continued · 1 canceled · 1 skipped · 1 gave up · 1 failed · 1 dropped",
  );
  assert.equal(historySummary([{ outcome: "canceled" }]), "1 canceled");
});

test("every history row is dated in local time", () => {
  assert.equal(historyDateLabel(new Date(2026, 9, 6, 0, 5).toISOString()), "Oct 6");
  assert.equal(historyDateLabel(new Date(2026, 9, 5, 23, 10).toISOString()), "Oct 5");
});

test("a dismissed resume is told apart from a switched-off one", () => {
  assert.equal(historyLabel({ outcome: "skipped", dismissed: true }), "Dismissed");
  assert.equal(historyLabel({ outcome: "skipped" }), "Skipped · turned off");
});
