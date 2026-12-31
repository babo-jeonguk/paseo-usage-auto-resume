import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScheduledJob } from "../../shared/rpc";
import {
  bulkAction,
  byDueAt,
  groupByDay,
  notePreview,
  placeLabel,
  providerLabel,
  reservationStateLine,
  summaryLabels,
} from "./reservation-labels";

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

test("jobs are grouped by consecutive day", () => {
  const groups = groupByDay(
    [
      job({ agentId: "a" }),
      job({ agentId: "b" }),
      job({ agentId: "c", dueAt: new Date(2026, 9, 7, 9).toISOString() }),
    ],
    now,
  );
  assert.deepEqual(
    groups.map((group) => [group.label, group.jobs.length]),
    [
      ["Today", 2],
      ["Tomorrow", 1],
    ],
  );
});

test("summary counts agents that will continue and names the next time", () => {
  const later = job({ dueAt: new Date(2026, 9, 6, 20, 0).toISOString() });
  assert.deepEqual(summaryLabels([job({}), later]), {
    title: "2 agents will continue",
    detail: "Next at 18:53",
  });
  assert.deepEqual(summaryLabels([job({ enabled: false }), later]), {
    title: "1 agent will continue",
    detail: "Next at 20:00 · 1 skipped",
  });
  assert.deepEqual(summaryLabels([job({ enabled: false })]), {
    title: "All turned off",
    detail: null,
  });
});

test("verification checks are displayed separately from promised continues", () => {
  assert.deepEqual(summaryLabels([job({ waiting: "usage" })]), {
    title: "1 agent waiting for verification",
    detail: "Next check at 18:53",
  });
  assert.deepEqual(
    summaryLabels([
      job({ waiting: "auth" }),
      job({ dueAt: new Date(2026, 9, 6, 20, 0).toISOString() }),
    ]),
    {
      title: "1 agent will continue",
      detail: "Next check 18:53 · Next at 20:00",
    },
  );
});

test("the header names both the next check and the next continue in time order", () => {
  const at = (hours: number, minutes: number, seconds = 0) =>
    new Date(2026, 9, 6, hours, minutes, seconds).toISOString();
  assert.deepEqual(
    summaryLabels([job({ waiting: "usage", dueAt: at(19, 58) }), job({ dueAt: at(21, 45) })]),
    {
      title: "1 agent will continue",
      detail: "Next check 19:58 · Next at 21:45",
    },
  );
  assert.deepEqual(
    summaryLabels([job({ dueAt: at(20, 0) }), job({ waiting: "auth", dueAt: at(21, 0) })]),
    {
      title: "1 agent will continue",
      detail: "Next at 20:00 · Next check 21:00",
    },
  );
  assert.deepEqual(
    summaryLabels([
      job({ waiting: "usage", dueAt: at(21, 45, 0) }),
      job({ dueAt: at(21, 45, 30) }),
    ]),
    {
      title: "1 agent will continue",
      detail: "Next check and resume at 21:45",
    },
  );
  assert.deepEqual(
    summaryLabels([
      job({ waiting: "usage", dueAt: new Date(2026, 9, 6, 21, 45).toISOString() }),
      job({ dueAt: new Date(2026, 9, 8, 21, 45).toISOString() }),
    ]),
    {
      title: "1 agent will continue",
      detail: "Next check 21:45 · Next at 21:45",
    },
  );
  assert.deepEqual(
    summaryLabels([
      job({ enabled: false, dueAt: at(18, 53) }),
      job({ waiting: "usage", dueAt: at(19, 58) }),
      job({ dueAt: at(21, 45) }),
    ]),
    {
      title: "1 agent will continue",
      detail: "Next check 19:58 · Next at 21:45 · 1 skipped",
    },
  );
});

test("a turned-off check or a continue being sent does not add a misleading check time", () => {
  const at = (hours: number, minutes: number) => new Date(2026, 9, 6, hours, minutes).toISOString();
  assert.deepEqual(
    summaryLabels([
      job({ enabled: false, waiting: "usage", dueAt: at(18, 53) }),
      job({ dueAt: at(20, 0) }),
    ]),
    {
      title: "1 agent will continue",
      detail: "Next at 20:00 · 1 skipped",
    },
  );
  assert.deepEqual(
    summaryLabels([
      job({ sending: true, dueAt: at(18, 53) }),
      job({ waiting: "usage", dueAt: at(20, 0) }),
    ]),
    {
      title: "1 agent will continue",
      detail: "Next at 18:53 · Next check 20:00",
    },
  );
});

test("the header names the earliest check and continue whatever order the list arrives in", () => {
  const at = (hours: number, minutes: number) => new Date(2026, 9, 6, hours, minutes).toISOString();
  assert.deepEqual(summaryLabels([job({ dueAt: at(21, 0) }), job({ dueAt: at(20, 0) })]), {
    title: "2 agents will continue",
    detail: "Next at 20:00",
  });
  assert.deepEqual(
    summaryLabels([
      job({ waiting: "usage", dueAt: at(22, 0) }),
      job({ waiting: "auth", dueAt: at(19, 30) }),
    ]),
    {
      title: "2 agents waiting for verification",
      detail: "Next check at 19:30",
    },
  );
  assert.deepEqual(
    summaryLabels([
      job({ dueAt: at(21, 45) }),
      job({ waiting: "usage", dueAt: at(20, 30) }),
      job({ dueAt: at(20, 0) }),
      job({ waiting: "usage", dueAt: at(19, 58) }),
    ]),
    {
      title: "2 agents will continue",
      detail: "Next check 19:58 · Next at 20:00",
    },
  );
});

test("labels for place", () => {
  assert.equal(
    placeLabel(job({ projectName: "DoneFolio", workspaceName: "DoneFolio" })),
    "DoneFolio",
  );
  assert.equal(
    placeLabel(job({ projectName: "DoneFolio", workspaceName: "issue-233" })),
    "DoneFolio · issue-233",
  );
  assert.equal(placeLabel(job({})), null);
});

test("provider chips use Paseo's current name, then the built-in name, then the ID", () => {
  assert.equal(providerLabel({ provider: "claude" }), "Claude");
  assert.equal(providerLabel({ provider: "codex" }), "Codex");
  assert.equal(providerLabel({ provider: "antigravity" }), "Antigravity");
  assert.equal(providerLabel({ provider: "opencode" }), "OpenCode");
  assert.equal(providerLabel({ provider: "claude-main" }), "Claude Main");
  assert.equal(providerLabel({ provider: "antigravity-main" }), "Antigravity Main");
  assert.equal(
    providerLabel({ provider: "claude-sub", providerLabel: "Claude Sub" }),
    "Claude Sub",
  );
  assert.equal(
    providerLabel({ provider: "codex-reserve", providerLabel: "Codex Reserve" }),
    "Codex Reserve",
  );
  assert.equal(
    providerLabel({ provider: "codex-sub", providerLabel: "  Codex Sub  " }),
    "Codex Sub",
  );
  assert.equal(
    providerLabel({ provider: "claude-main", providerLabel: "Work account" }),
    "Work account",
  );
  assert.equal(providerLabel({ provider: "codex-reserve" }), "codex-reserve");
  assert.equal(providerLabel({ provider: "claude", providerLabel: "   " }), "Claude");
  assert.equal(providerLabel({ provider: "claude-sub", providerLabel: "" }), "claude-sub");
  assert.equal(providerLabel({ provider: "constructor" }), "constructor");
});

test("one bulk button turns everything off while anything is on", () => {
  assert.deepEqual(bulkAction([job({}), job({ enabled: false })]), {
    enabled: false,
    label: "Turn all off",
    shortLabel: "All off",
  });
  assert.deepEqual(bulkAction([job({ enabled: false }), job({ sending: true })]), {
    enabled: true,
    label: "Turn all on",
    shortLabel: "All on",
  });
});

test("a note preview is one line, cut with an ellipsis", () => {
  assert.equal(notePreview("Run the tests.", 40), "Run the tests.");
  assert.equal(notePreview("  Run the tests.\n\n  Then push.  ", 40), "Run the tests. Then push.");
  assert.equal(notePreview("Run the migration tests first", 12), "Run the mig…");
  assert.equal(notePreview("Run the tests first", 9), "Run the…", "no space before the ellipsis");
  assert.equal(notePreview("x".repeat(2000), 80).length, 80);
});

test("the list and the controls agree on a reservation's state, each in its own words", () => {
  const states: Array<[Partial<ScheduledJob>, string, string]> = [
    [{ sending: true, enabled: false, waiting: "usage" }, "Continuing…", "Continuing…"],
    [{ enabled: false, waiting: "usage", kind: "overload" }, "Skipped", "Off"],
    [
      { enabled: false, waitingForYou: true, waiting: "usage" },
      "Waiting for you",
      "Waiting for you",
    ],
    [
      { waiting: "auth", kind: "overload" },
      "Waiting for account verification",
      "Waiting for account verification",
    ],
    [{ waiting: "usage" }, "Waiting for usage verification", "Waiting for usage verification"],
    [{ kind: "overload" }, "Retry in 2h", "Retries in 2h"],
    [{ resetAt: new Date(2026, 9, 6, 18, 51).toISOString() }, "in 2h", "Continues in 2h"],
    [{}, "in 2h · reset unknown", "Continues in 2h"],
  ];
  for (const [state, list, controls] of states) {
    assert.equal(reservationStateLine("list", job(state), "in 2h"), list);
    assert.equal(reservationStateLine("controls", job(state), "in 2h"), controls);
  }
});

test("the header and the order by time leave the list they are given as it is", () => {
  const late = job({ agentId: "late", dueAt: new Date(2026, 9, 6, 21, 0).toISOString() }),
    early = job({ agentId: "early" });
  const jobs = [late, early];
  assert.deepEqual(byDueAt(jobs), [early, late]);
  assert.equal(summaryLabels(jobs).detail, "Next at 18:53");
  assert.deepEqual(jobs, [late, early]);
});

test("the header counts resumes that wait for the user apart from skipped ones", () => {
  const held = job({ agentId: "held", enabled: false, waitingForYou: true }),
    skipped = job({ agentId: "skipped", enabled: false }),
    on = job({ agentId: "on" });
  assert.deepEqual(summaryLabels([held]), { title: "1 agent waiting for you", detail: null });
  assert.deepEqual(summaryLabels([held, { ...held, agentId: "other" }, skipped]), {
    title: "2 agents waiting for you",
    detail: "1 skipped",
  });
  assert.deepEqual(summaryLabels([held, skipped, on]), {
    title: "1 agent will continue",
    detail: "Next at 18:53 · 1 waiting for you · 1 skipped",
  });
});
