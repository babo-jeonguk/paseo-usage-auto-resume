import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDocs } from "../../scripts/check-docs.mjs";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "docs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("local paths, duplicate Korean headings, inline and fenced examples", (t) => {
  const root = temp(t);
  writeFileSync(join(root, "ref.md"), "# 문서 제목\n# 문서 제목\n");
  writeFileSync(
    join(root, "guide.md"),
    [
      "[valid](ref.md#문서-제목-1)",
      "[other](https://example.org)",
      "`[inline](bad)`",
      "<!--",
      "[placeholder](url)",
      "-->",
      "~~~",
      "[example](missing)",
      "~~~",
      "[missing](absent.md)",
      "[bad](ref.md#wrong)",
    ].join("\n"),
  );
  const errors = checkDocs(root, ["guide.md"]);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /absent.md/);
  assert.match(errors[1], /#wrong/);
});

test("a GitHub link into the same tree reaches a document and closes a cycle", (t) => {
  const root = temp(t);
  mkdirSync(join(root, "docs"));
  writeFileSync(
    join(root, "README.md"),
    "[docs](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/index.md)",
  );
  writeFileSync(join(root, "docs/index.md"), "[back](../README.md)");
  writeFileSync(join(root, "docs/unused.md"), "~~~\n/home/example/private\n~~~");
  const errors = checkDocs(root, ["README.md", "docs/index.md", "docs/unused.md"]);
  assert.equal(errors.length, 3);
  assert(errors.some((e) => /cycle.*README.md/.test(e)));
  assert(errors.some((e) => /unused.md.*unreachable/.test(e)));
  assert(errors.some((e) => /unused.md:2.*home/.test(e)));
});

test("language switches and in-page fragments are allowed, private and stale references fail", (t) => {
  const root = temp(t);
  writeFileSync(join(root, "README.md"), "# Intro\n[한국어](README.ko.md) [section](#intro)");
  writeFileSync(join(root, "README.ko.md"), "[English](README.md)");
  const guides = ["README.md", "README.ko.md"];
  assert.deepEqual(checkDocs(root, guides), []);
  writeFileSync(
    join(root, "README.ko.md"),
    "[outside](../README.md) [gone](README.md#missing)\n`C:\\Users\\dev\\test`",
  );
  const errors = checkDocs(root, guides);
  assert.equal(errors.length, 3);
  assert(errors.some((e) => e.includes("missing path")));
  assert(errors.some((e) => e.includes("missing heading")));
  assert(errors.some((e) => e.includes("absolute home path")));
});
