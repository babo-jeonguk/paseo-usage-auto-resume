import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import {
  historyLikeTexts,
  historyTexts,
  longRuns,
  separatorLikeTexts,
  separatorTexts,
  separatorTradeoffs,
  shortRuns,
  type CaseLine,
} from "./comment-cases";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({ cwd: root, ruleFilter: ({ ruleId }) => ruleId.startsWith("comments/") });

/** What the comment rules say about `code` as the content of `file`. */
async function reported(code: string, file: string) {
  const [result] = await eslint.lintText(code, { filePath: join(root, file) });
  assert.ok(result, `${file} is not linted`);
  assert.deepEqual(result.messages.filter(({ fatal }) => fatal), [], file);
  return result.messages;
}
const idsOf = async (code: string, file: string) => (await reported(code, file)).map(({ ruleId, messageId }) => `${ruleId} ${messageId}`);

// The rules read no file name, so every shape is tried once per parser and syntax.
const places = ["shared/lint-sample.test.ts", "shared/lint-sample.tsx", "shared/lint-sample.mjs"];

const folders = [
  "", "shared/", "server/", "server/accounts/", "server/paseo/", "server/reservations/", "server/session/", "server/stops/",
  "client/common/", "client/reservations/", "client/settings/", "scripts/", "e2e/", "a-folder-added-later/src/",
];

test("the rules hold in every folder and for every kind of file", async () => {
  const code = '// ---- Title ----\n// #270\n// 3\n// 4\ntest("saves (#270)", () => {});\n';
  const names = ["a.test.ts", "a.tsx", "a.mts", "a.d.mts", "a.cts", "a.mjs", "a.cjs", "a.js", "a.jsx"];
  for (const file of [...folders.map((folder) => `${folder}a.ts`), ...names.map((name) => `shared/${name}`)])
    assert.deepEqual((await idsOf(code, file)).sort(), [
      "comments/max-comment-lines tooLong", "comments/no-history-comment history", "comments/no-history-title history", "comments/no-separator-comment separator",
    ], file);
});

const asLineComments = (texts: Record<string, string>) =>
  Object.fromEntries(Object.entries(texts).flatMap(([shape, text]) => [
    [shape, `// ${text}\n`],
    [`${shape} written against //`, `//${text}\n`],
  ]));
const asCommentRun = (lines: CaseLine[], marker: string) =>
  `${lines.map((line) => (typeof line === "string" ? `${marker}${line}` : "code" in line ? "const b = 1;" : "")).join("\n")}\n`;
const asCommentRuns = (runs: Record<string, CaseLine[]>) =>
  Object.fromEntries(Object.entries(runs).flatMap(([shape, lines]) => [
    [shape, asCommentRun(lines, "// ")],
    [`${shape} written against //`, asCommentRun(lines, "//")],
  ]));

const historyComments = {
  ...asLineComments(historyTexts),
  "an issue number in a doc comment": "/** The relay (#148). */\n",
};
const historyLikeComments = {
  ...asLineComments(historyLikeTexts),
  "an issue number in a string": 'export const label = "#270";\n',
};

test("a comment may not carry work history", async () => {
  for (const [shape, code] of Object.entries(historyComments))
    for (const place of places)
      assert.deepEqual(await idsOf(`${code}export const a = 1;\n`, place), ["comments/no-history-comment history"], `${place}: ${shape}`);
});

test("a comment may name a color, another repository's issue, a URL fragment or a word starting with PR", async () => {
  for (const [shape, code] of Object.entries(historyLikeComments))
    for (const place of places)
      assert.deepEqual(await idsOf(`${code}export const a = 1;\n`, place), [], `${place}: ${shape}`);
});

const separatorComments = {
  ...asLineComments(separatorTexts),
  "a block": "/* ********** */\n",
  "a slash line": "////////////\n",
  "slashes glued to a title": "////Title\n",
  "dashes glued to the marker": "//--On\n",
  "equals glued to the marker": "//==On\n",
  "a block whose markers are glued to stars": "/*** On ***/\n",
  "a table rule in a doc comment": "/**\n * | Name | Value |\n * | --- | --- |\n */\n",
};
const separatorLikeComments = {
  ...asLineComments(separatorLikeTexts),
  "a doc comment": "/**\n * Text.\n * - item\n */\n",
  "a license header": "/*!\n * License MIT\n */\n",
  "an empty block": "/**/\n",
  "an empty doc block": "/***/\n",
  "a one-line license header": "/*! normalize.css v8.0.1 | MIT License */\n",
  "a one-line doc comment": "/** @type {string} */\n",
};

test("a comment may not be a line of symbols", async () => {
  for (const [shape, code] of Object.entries(separatorComments))
    for (const place of places)
      assert.deepEqual(await idsOf(`${code}export const a = 1;\n`, place), ["comments/no-separator-comment separator"], `${place}: ${shape}`);
});

test("a comment may hold an arrow, a negative value or a doc comment", async () => {
  for (const [shape, code] of Object.entries(separatorLikeComments))
    for (const place of places)
      assert.deepEqual(await idsOf(`${code}export const a = 1;\n`, place), [], `${place}: ${shape}`);
});

test("the shapes the separator share cannot tell apart are caught or passed as the table says", async () => {
  for (const [shape, { comment, caught }] of Object.entries(separatorTradeoffs))
    for (const place of places)
      assert.deepEqual(await idsOf(`${comment}\nexport const a = 1;\n`, place), caught ? ["comments/no-separator-comment separator"] : [], `${place}: ${shape}`);
});

const lines = (count: number, line: (n: number) => string) => Array.from({ length: count }, (_, index) => line(index + 1)).join("\n");
const longComments = {
  ...asCommentRuns(Object.fromEntries(Object.entries(longRuns).map(([shape, run]) => [shape, run.lines]))),
  "a doc comment of four lines": `/**\n${lines(4, (n) => ` * line ${n}`)}\n */\n`,
  "a block comment of four lines": `/* line 1\n${lines(3, (n) => `   line ${n + 1}`)} */\n`,
  "a line comment after code and three more": `const b = 1; // line 1\n${lines(3, (n) => `// line ${n + 1}`)}\n`,
  "a doc comment of two lines, one of them 250 characters": `/**\n * a short line\n * ${"a".repeat(250)}\n */\n`,
};
const shortComments = {
  ...asCommentRuns(shortRuns),
  "a doc comment of three lines": `/**\n${lines(3, (n) => ` * line ${n}`)}\n */\n`,
  "a doc comment of three lines and a blank one": "/**\n * line 1\n *\n * line 2\n * line 3\n */\n",
};

test("a comment may not run longer than three lines, and is reported where it starts", async () => {
  for (const [shape, code] of Object.entries(longComments)) for (const place of places) {
    const messages = await reported(`${code}export const a = 1;\n`, place);
    assert.deepEqual(messages.map(({ ruleId, messageId }) => `${ruleId} ${messageId}`), ["comments/max-comment-lines tooLong"], `${place}: ${shape}`);
    const before = code.slice(0, code.search(/\/\/|\/\*/)).split("\n");
    assert.deepEqual([messages[0]!.line, messages[0]!.column], [before.length, before.at(-1)!.length + 1], `${place}: ${shape}`);
  }
});

test("a comment may run up to three lines, and comments apart are counted apart", async () => {
  for (const [shape, code] of Object.entries(shortComments))
    for (const place of places)
      assert.deepEqual(await idsOf(`${code}export const a = 1;\n`, place), [], `${place}: ${shape}`);
});

test("a test, group or step title may not carry work history", async () => {
  const titled = {
    "an issue number in a test": 'test("saves (#270)", async () => {\n  await save();\n});\n',
    "a PR number in a group": 'describe("saving (PR #132 SPEC-01)", () => {});\n',
    "a review round": 'it("saves after review round 2", async () => {\n  await save();\n});\n',
    "this repository's own issue": 'test("saves (babo-jeonguk/paseo-usage-auto-resume#270)", async () => {\n  await save();\n});\n',
    "this repository's issue URL": 'test("saves as github.com/babo-jeonguk/paseo-usage-auto-resume/issues/270 asks", async () => {\n  await save();\n});\n',
    "a template title": "test(`saves ${name} (#270)`, async () => {\n  await save(name);\n});\n",
    "a test.each title": 'it.each([1, 2])("stores %s (#159)", async (n) => {\n  await store(n);\n});\n',
    "a describe.each title": 'describe.each([1, 2])("store %s (#159)", () => {});\n',
    "a skipIf title": 'it.skipIf(process.platform === "win32")("saves (#209)", async () => {\n  await save();\n});\n',
    "a Playwright serial group": 'import { test } from "@playwright/test";\ntest.describe.serial("saving (#61)", () => {});\n',
    "a Playwright step": 'import { test } from "@playwright/test";\ntest("saves", async () => {\n  await test.step("open (#61)", async () => {\n    await open();\n  });\n});\n',
    "a node:test title": 'import { test } from "node:test";\ntest("saves (#270)", async () => {\n  await save();\n});\n',
    "a test of a helper": 'import { settingsTest } from "./testing";\nsettingsTest("saves (#270)", async () => {\n  await save();\n});\n',
    "a tagged-template test.each": 'it.each`\n  n\n  ${1}\n`("stores $n (#159)", async ({ n }) => {\n  await store(n);\n});\n',
    "a tagged-template describe.each": 'describe.each`\n  n\n  ${1}\n`("store $n (#159)", () => {});\n',
    "a color of digits only": 'test("paints #000", async () => {\n  await paint();\n});\n',
    "an issue number after an interpolated repository": "test(`links ${owner}/${repo}#12`, async () => {\n  await link();\n});\n",
  };
  for (const [shape, code] of Object.entries(titled))
    for (const place of places)
      assert.deepEqual(await idsOf(code, place), ["comments/no-history-title history"], `${place}: ${shape}`);
});

test("a test title may name a color, another repository's issue or a word starting with PR, and other calls may take numbers", async () => {
  for (const code of [
    'test("paints #fff over #1e1e1e", async () => {\n  await paint();\n});\n',
    'test("works around nodejs/node#31110", async () => {\n  await open();\n});\n',
    'describe("PRNG seeds", () => {});\n',
    "test(name, async () => {\n  await save();\n});\n",
    'await save("#270");\nexpect(label).toBe("PR #12");\n',
  ])
    for (const place of places) assert.deepEqual(await idsOf(code, place), [], `${place}: ${code}`);
});

test("the title rule does not see an issue number split by interpolation", async () => {
  for (const place of places)
    assert.deepEqual(await idsOf("test(`fixes #${n}`, async () => {\n  await fix(n);\n});\n", place), [], place);
});
