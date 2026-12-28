import assert from "node:assert/strict";
import { test } from "node:test";
import { agentOpener } from "./open-agent";

test("opening a conversation asks a capable host to focus the destination", () => {
  const calls: unknown[] = [];
  const open = agentOpener({
    supportsFocusHost: true,
    openAgent(input) { calls.push(input); },
  });
  assert.ok(open);
  open("scheduled");
  assert.deepEqual(calls, [{ agentId: "scheduled", focusHost: true }]);
});

// COMPAT(focusHost): added in v0.17.0, remove once floor >= v0.17.0.
test("older hosts receive only the agent ID", () => {
  for (const capability of [{}, { supportsFocusHost: false }]) {
    const calls: unknown[] = [];
    const open = agentOpener({ ...capability, openAgent(input) { calls.push(input); } });
    assert.ok(open);
    open("scheduled");
    assert.deepEqual(calls, [{ agentId: "scheduled" }]);
  }
});

test("hosts without navigation have no open action", () => {
  assert.equal(agentOpener(undefined), undefined);
});
