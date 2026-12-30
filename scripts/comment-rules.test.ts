import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const eslint = new ESLint({
  cwd: root,
  ruleFilter: ({ ruleId }) => ruleId.startsWith("comments/"),
});

async function reported(code: string, file = "shared/lint-sample.ts") {
  const [result] = await eslint.lintText(code, { filePath: join(root, file) });
  assert.ok(result, `${file} is not linted`);
  assert.deepEqual(
    result.messages.filter(({ fatal }) => fatal),
    [],
    file,
  );
  return result.messages.map(({ ruleId, line }) => `${ruleId?.replace("comments/", "")} ${line}`);
}

test("the rules hold in every folder and for every kind of file", async () => {
  const code = '// ---- Title ----\n// #270\n// 3\n// 4\ntest("saves (#270)", () => {});\n';
  const files = [
    "a.ts",
    "server/stops/a.test.ts",
    "client/settings/a.tsx",
    "scripts/a.mts",
    "e2e/a.mjs",
    "a-folder-added-later/a.cts",
    "shared/a.js",
    "shared/a.jsx",
    "shared/a.cjs",
  ];
  for (const file of files)
    assert.deepEqual(
      (await reported(code, file)).sort(),
      [
        "max-comment-lines 1",
        "no-history-comment 2",
        "no-history-title 5",
        "no-separator-comment 1",
      ],
      file,
    );
});

test("a comment may not carry work history, but may name a color or another repository's issue", async () => {
  for (const text of [
    "Takes 30 seconds (#270).",
    "Moved in PR 5b.",
    "Changed in PR #12.",
    "외부 리뷰 2회차 지적.",
    "Fixed in review round 2.",
    "See babo-jeonguk/paseo-usage-auto-resume#270.",
    "See https://github.com/babo-jeonguk/paseo-usage-auto-resume/pull/12.",
  ])
    assert.deepEqual(await reported(`// ${text}\n`), ["no-history-comment 1"], text);
  for (const text of [
    "The background is #fff.",
    "There is no openat (nodejs/node#31110).",
    "See https://github.com/nodejs/node/issues/31110.",
    "See https://example.com/guide#3.",
    "Uses two PRNG 2 seeds.",
  ])
    assert.deepEqual(await reported(`// ${text}\n`), [], text);
  assert.deepEqual(await reported('export const label = "#270";\n'), []);
});

test("a comment may not be a line of symbols, but may hold an arrow, an ellipsis or a list", async () => {
  for (const code of [
    "// ---- Lookup ----",
    "// --- Lookup",
    "// Lookup ---",
    "// ==========",
    "//////////",
    "// - - - - -",
    "// ─────",
    "/* ********** */",
    "// ──── Lookup",
    "// Lookup ────",
  ])
    assert.deepEqual(await reported(`${code}\n`), ["no-separator-comment 1"], code);
  for (const code of [
    "// request --> answer",
    "// It waits...",
    "// -1 means there is none.",
    "// The log replaces each credential with **** before printing it.",
    "// --flag turns it off.",
    "// ../../a is read",
    "// **/*.md is read",
    "/**\n * Text.\n * - item\n */",
    "/***/",
  ])
    assert.deepEqual(await reported(`${code}\n`), [], code);
});

test("a run of comments may take three lines, a long line counting once per 120 characters", async () => {
  const run = (count: number) => "// a line\n".repeat(count);
  for (const code of [
    run(4),
    `// ${"a".repeat(400)}\n`,
    "/**\n * 1\n * 2\n * 3\n * 4\n */\n",
    `const a = 1; // a line\n${run(3)}`,
  ])
    assert.deepEqual(await reported(code), ["max-comment-lines 1"], code);
  for (const code of [
    run(3),
    `${run(3)}const a = 1;\n${run(3)}`,
    `${run(2)}\n${run(2)}`,
    `// ${"a".repeat(360)}\n`,
    "/**\n * 1\n *\n * 2\n * 3\n */\n",
  ])
    assert.deepEqual(await reported(code), [], code);
});

test("a test title may not carry work history, but other calls may take numbers", async () => {
  for (const code of [
    'test("saves (#270)", () => {});',
    'test.skip("saves (PR #12)", () => {});',
    "test(`saves ${name} (#270)`, () => {});",
    'describe("saving, review round 2", () => {});',
    'it.each([1])("stores %s (#159)", () => {});',
  ])
    assert.deepEqual(await reported(`${code}\n`), ["no-history-title 1"], code);
  for (const code of [
    'test("paints #fff", () => {});',
    'test("works around nodejs/node#31110", () => {});',
    'await save("#270");',
    '/#\\d+/.test("#270");',
    'test.name.includes("#270");',
  ])
    assert.deepEqual(await reported(`${code}\n`), [], code);
});
