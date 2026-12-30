import assert from "node:assert/strict";
import { test } from "node:test";
import { continueEvidence } from "../../e2e/continue-evidence.mjs";
import { scenarios } from "../../e2e/support/scenarios.mjs";

const MARK = "Continue the work.";

// A plugin that cancels the reservation when its provider is turned off, and sends a continue at `sends`, if any.
function plugin(sends) {
  const requests = [],
    history = [];
  const send = (when) => {
    if (when === sends)
      requests.push({ api: "codex", counted: true, url: "/v1/responses", last: MARK });
  };
  return scenarios({
    mkAgent: async () => ({ id: "a" }),
    hit: async () => ({ id: "job" }),
    jobOf: async () => undefined,
    editJob: async () => {},
    readHistory: async () => history,
    writeSettings: async (_id, _version, { disabledProviders }) => {
      if (!disabledProviders.length) return;
      send("before the cancellation");
      history.push({ agentId: "a", reason: "provider_off" });
    },
    newContinues: continueEvidence({
      requests: () => requests,
      apis: { codex: "codex" },
      defaultMark: MARK,
      sleep: async () => send("after the cancellation"),
    }),
  });
}

test("a provider turned off passes only when no continue was sent, however the reservation ended", async () => {
  assert.match(await plugin().providerOff("codex", "codex", "Off"), /nothing sent/);
  for (const when of ["before the cancellation", "after the cancellation"])
    await assert.rejects(
      plugin(when).providerOff("codex", "codex", "Off"),
      /a continue to codex was sent/,
      when,
    );
});
