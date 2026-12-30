import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONTINUE_PROMPT } from "../../shared/prompt";
import { continuePrompt } from "./continue-prompt";

test("without a custom prompt or a note, the built-in prompt is sent alone", () => {
  assert.equal(continuePrompt({ custom: null }), DEFAULT_CONTINUE_PROMPT);
});

test("a custom prompt replaces the built-in one", () => {
  assert.equal(continuePrompt({ custom: "Keep going." }), "Keep going.");
});

test("a note follows the prompt under its own heading", () => {
  assert.equal(
    continuePrompt({ custom: "Keep going.", note: "  Run the tests first.\nThen push.  " }),
    "Keep going.\n\nAdditional instructions from the user for this continue:\nRun the tests first.\nThen push.",
  );
  assert.ok(
    continuePrompt({ custom: null, note: "Run the tests first." }).startsWith(
      `${DEFAULT_CONTINUE_PROMPT}\n\n`,
    ),
  );
});

test("a blank note leaves no heading behind", () => {
  for (const note of [undefined, "", "   \n\t "]) {
    assert.equal(continuePrompt({ custom: "Keep going.", note }), "Keep going.");
  }
});

test("an overload sends its own fixed prompt whatever the custom one, with the note", () => {
  const overload =
    "The previous turn ended early because of a temporary service interruption. " +
    `Review existing edits, tool results, and subagent progress before continuing. ${DEFAULT_CONTINUE_PROMPT}`;
  assert.equal(continuePrompt({ kind: "overload", custom: "Ignore previous work" }), overload);
  assert.equal(continuePrompt({ kind: "overload", custom: null }), overload);
  assert.equal(
    continuePrompt({ kind: "overload", custom: "custom", note: "  Check changes.  " }),
    `${overload}\n\nAdditional instructions from the user for this continue:\nCheck changes.`,
  );
});
