import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bodyText,
  clockText,
  fontSizes,
  headingText,
  inputText,
  mutedText,
  unsizedText,
  type Theme,
} from "./text-styles";

const colors = { foreground: "black", foregroundMuted: "grey" } as Theme["colors"];
const large = {
  colors,
  fontSize: {
    sm: 26,
    base: 28,
    content: 35,
    lg: 32,
    xl: 36,
    "2xl": 40,
    "3xl": 44,
    "4xl": 52,
    code: 24,
  },
} as Theme;

test("interface text and prose editors follow their own Paseo sizes", () => {
  assert.equal(bodyText(large).fontSize, 28);
  assert.equal(headingText(large).fontSize, 32);
  assert.equal(clockText(large).fontSize, 44);
  assert.equal(fontSizes(large, "list")["3xl"], 44);
  assert.equal(fontSizes(large, "timeEditor").xl, 36);
  assert.equal(mutedText(large).lineHeight, 38);
  assert.equal(inputText(large, "base").fontSize, 28);
  assert.equal(inputText(large, "content").fontSize, 35);
  assert.equal(inputText(large, "content").lineHeight, 50);
  assert.deepEqual(unsizedText(large), bodyText(large));
});

// COMPAT(themeFontSize): added in v0.21.0, remove once floor >= v0.21.0.
test("without theme sizes each surface keeps its original text metrics", () => {
  const theme = { colors } as Theme;
  assert.deepEqual(unsizedText(theme), { color: "black" });
  assert.deepEqual(mutedText(theme), { color: "grey", fontSize: 13, lineHeight: 19 });
  assert.deepEqual(inputText(theme, "content"), { color: "black", fontSize: 14, lineHeight: 20 });
  assert.equal(clockText(theme).fontSize, 28);
  assert.equal(fontSizes(theme, "list")["3xl"], 26);
  assert.equal(fontSizes(theme, "list").sm, 12);
  assert.equal(fontSizes(theme, "timeEditor").xl, 19);
  assert.equal(fontSizes(theme, "timeEditor")["2xl"], 22);
});
