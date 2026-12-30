import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONTINUE_PROMPT } from "./prompt";

test("the built-in prompt does not talk about the limit, so the agent's answer to it does not echo one", () => {
  assert.doesNotMatch(DEFAULT_CONTINUE_PROMPT, /limit|usage|reset/i);
});

test("the E2E harness counts continues by a phrase the built-in prompt still contains", () => {
  const harness = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "..", "e2e", "e2e.mjs"),
    "utf8",
  );
  const mark = /^const DEFAULT_MARK = (['"])(.+)\1;$/m.exec(harness)?.[2];
  assert.ok(mark, "e2e/e2e.mjs no longer declares DEFAULT_MARK as a string literal");
  assert.ok(
    DEFAULT_CONTINUE_PROMPT.includes(mark),
    `DEFAULT_MARK "${mark}" is not in the built-in continue prompt`,
  );
});
