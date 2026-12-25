// The table of verdicts that comment-rules.test.ts runs.

export const historyTexts: Record<string, string> = {
  "an issue number": "This takes 30 seconds (#270).",
  "an issue number at the start": "#286 brought this form.",
  "a color of digits only": "The background is #000.",
  "a PR name": "Moved in PR 5b.",
  "a PR number": "Changed in PR #12.",
  "a review round": "외부 리뷰 2회차 지적.",
  "an English review round": "fixed in review round 2",
  "this repository's own issue": "This takes 30 seconds (babo-jeonguk/paseo-usage-auto-resume#270).",
  "this repository's own issue in other case":
    "See Babo-Jeonguk/Paseo-Usage-Auto-Resume#270.",
  "this repository's issue URL":
    "See https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/270.",
  "this repository's PR URL":
    "Changed in github.com/babo-jeonguk/paseo-usage-auto-resume/pull/12.",
};

export const historyLikeTexts: Record<string, string> = {
  "a color": "The background is #fff, the text #1e1e1e.",
  "an issue in another repository": "There is no openat (nodejs/node#31110).",
  "another repository's issue URL":
    "See https://github.com/nodejs/node/issues/31110.",
  "a URL fragment": "See https://example.com/guide#3.",
  "a word starting with PR": "Uses two PRNG 2 seeds.",
};

export const separatorTexts: Record<string, string> = {
  "a titled line": "---------- Lookup ----------",
  "a bare line": "==========",
  "a short bare line": "---",
  "a title glued to its symbols": "-----Title-----",
  "a bracketed title": "====[ Title ]====",
  scissors: "----8<----",
  "a heading glued to its symbols": "###Title",
  "a heading of three hashes": "### Title",
  "a short line before a title": "--- Title",
  "a split line": "---|---",
  "a line ending in a colon": "----:",
  "a line ending in a dot": "---.",
  "a slash line with a title": "////////// Title",
  "a semicolon line": ";;;;;;",
  "alternating symbols": "=-=-=-=-",
  "stars and dashes": "-*-*-*-",
  "hashes and dashes": "#-#-#-#",
  "spaced dashes": "- - - - -",
  "box drawing": "─────",
  "heavy box drawing": "━━━━",
  "double box drawing": "══════",
  "shaded blocks": "▓▓▓▓",
  "light shade": "░░░░",
  "black squares": "■■■■",
  stars: "★★★★",
  dots: "..........",
  ellipses: "………",
  colons: "::::::::",
  "em dashes": "—————",
  "minus signs": "−−−−",
  "full-width equals": "＝＝＝＝",
  "full-width hyphens": "－－－－",
  "full-width stars": "＊＊＊＊",
  "full-width lows": "＿＿＿＿",
  emoji: "🔥🔥🔥🔥",
  "angle brackets": ">>>>",
  "opening angle brackets": "<<<<",
  "exclamation marks": "!!!!",
  "at signs": "@@@@",
  "percent signs": "%%%%",
  ampersands: "&&&&",
  commas: ",,,,",
  "dollar signs": "$$$$",
  "question marks": "????",
  "a title before its line": "Title ----------",
  "a line between titles": "Title -------------------- Title",
  "a line between short words": "a ===== b",
  "a line in brackets": "[----------]",
  "a line in parentheses": "(==========)",
  "a line between angle brackets": "<---------->",
  "a quoted line": "'-----'",
  "a line in backticks": "`-----`",
  "a line after a pipe": "|==========",
  pipes: "|||||||||",
  "a line between pipes": "|----------|",
  "a pipe before a titled line": "| ============== Title",
  "a long arrow after a title": "Title <----------",
  "a long double arrow after a title": "Title <==========",
  "a titled line with words": "----- old notes -----",
  "a line around an English word": "----- helpers -----",
  "a short line around an English word": "--- Configuration ---",
  "a line around English words": "===== Section name =====",
  "a heading before a long title": "### A long title",
  "a line after a long title": "A long title ----------",
  "a line before a long title": "---------- A long title",
};

export const separatorLikeTexts: Record<string, string> = {
  "an arrow": "request --> answer",
  "a chain of arrows": "It goes a -> b -> c.",
  "a negative value": "-1 means there is none.",
  "an arrow function": "It looks like (a, b) => a + b.",
  "a sentence ending in an ellipsis": "It waits...",
  "a grammar rule": "foo ::= bar",
};

/** Shapes that cannot be told from a separator for sure, each with what the rule does. */
export const separatorTradeoffs: Record<
  string,
  { comment: string; caught: boolean }
> = {
  // Caught by the run at the start or end.
  "an operator before a word": { comment: "// === compares", caught: true },
  "a strikethrough": { comment: "// ~~~canceled~~~", caught: true },
  "a diff header": { comment: "// +++ b/file", caught: true },
  "an old diff header": { comment: "// --- a/file", caught: true },
  "a short run glued to a word": { comment: "// ---flag", caught: true },
  "a short run before a bracketed title": { comment: "// ---[ Title ]", caught: true },
  "a short arrow after a word": { comment: "// before <---", caught: true },
  "a caret pointer": { comment: "// ^^^ the line above", caught: true },
  "a code fence": { comment: "// ```ts", caught: true },
  "a triple slash before a short word": { comment: "/// Note", caught: true },
  // Caught by the share of runs.
  "an increment": { comment: "// x++;", caught: true },
  "a glob alone": { comment: "// ./**/*.md", caught: true },
  "a path alone": { comment: "// ../..", caught: true },
  "spaced stars": { comment: "// * * * *", caught: true },
  "a table row": { comment: "// | --- | --- |", caught: true },
  // Separators that pass.
  "a run of two around a title": { comment: "// -- Title --", caught: false },
  letters: { comment: "// xxxx", caught: false },
  digits: { comment: "// 0000", caught: false },
  // Text that passes.
  "an arrow at the end": { comment: "// on to -->", caught: false },
  "a flag": { comment: "// --flag turns it off.", caught: false },
  "a relative path": { comment: "// ../../a is read", caught: false },
  "an editor mode line": { comment: "// -*- mode: sh -*-", caught: false },
  "a glob in a sentence": { comment: "// **/*.md is read", caught: false },
};

/** A line of comment, a line of code between comments, or an empty line. */
export type CaseLine = string | { code: true } | { blank: true };
const code: CaseLine = { code: true };
const blank: CaseLine = { blank: true };
const numbered = (count: number) =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}`);

/** Runs over three lines, with their count. */
export const longRuns: Record<string, { lines: CaseLine[]; count: number }> = {
  "four line comments": { lines: numbered(4), count: 4 },
  "one line of 400 characters": { lines: ["a".repeat(400)], count: 4 },
  "two lines, one of them 250 characters": {
    lines: ["a short line", "a".repeat(250)],
    count: 4,
  },
};

export const shortRuns: Record<string, CaseLine[]> = {
  "three line comments": numbered(3),
  "two short comments apart": [...numbered(3), code, ...numbered(3)],
  "two short comments split by a blank line": [
    ...numbered(2),
    blank,
    ...numbered(2),
  ],
  "three lines of 120 characters": Array.from({ length: 3 }, () =>
    "a".repeat(120)
  ),
  "one line of 360 characters": ["a".repeat(360)],
};
