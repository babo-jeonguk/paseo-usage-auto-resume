import assert from "node:assert/strict";
import { test } from "node:test";
import { agentOpener } from "./open-agent";

test("opening a conversation asks the host to focus the destination", () => {
  const calls: unknown[] = [];
  const open = agentOpener({ openAgent(input) { calls.push(input); } });
  assert.ok(open);
  open("scheduled");
  assert.deepEqual(calls, [{ agentId: "scheduled", focusHost: true }]);
});

test("hosts without navigation have no open action", () => {
  assert.equal(agentOpener(undefined), undefined);
});
