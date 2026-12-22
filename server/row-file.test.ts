import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createRowFile } from "./row-file";

// One file of rows on a real disk: what is read back, what a change writes, and what a failure leaves.

type Row = { name: string };
const row = (name: string): Row => ({ name });
const stored = (...rows: unknown[]) => JSON.stringify({ version: 1, jobs: rows }, null, 2);

async function fixture(t: TestContext, contents?: string) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-file-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "data", "rows.json");
  mkdirSync(join(dir, "data"));
  if (contents !== undefined) await writeFile(path, contents);
  const said: string[] = [];
  t.mock.method(console, "error", (...message: unknown[]) => { said.push(message.join(" ")); });
  const changes: string[] = [];
  const file = createRowFile<Row>({
    path, noun: "job", field: "jobs",
    decode: (raw) => typeof (raw as Row | null)?.name === "string" ? { name: (raw as Row).name } : null,
    onChange: () => { changes.push("changed"); },
  });
  return {
    file, path, dir, said, changes,
    add: (name: string) => file.edit((rows) => ({ rows: [...rows, row(name)], result: rows.length })),
    names: async () => (await file.list()).map(({ name }) => name),
    beside: async () => (await readdir(join(dir, "data"))).sort(),
    /** Puts a directory in the file's place, so it can be neither read nor replaced; returns how to put the file back. */
    block: () => {
      renameSync(path, join(dir, "aside"));
      mkdirSync(join(path, "in the way"), { recursive: true });
      return async () => { await rm(path, { recursive: true }); await rename(join(dir, "aside"), path); };
    },
  };
}

test("a missing file is empty and quiet; the first change creates it with its folder", async (t) => {
  const f = await fixture(t);
  await rm(join(f.dir, "data"), { recursive: true });
  assert.deepEqual(await f.file.list(), []);
  assert.equal(await f.add("a"), 0);
  assert.equal(await readFile(f.path, "utf8"), stored(row("a")));
  assert.deepEqual(f.said, []);
  assert.deepEqual(await f.beside(), ["rows.json"]);
});

test("content that is not ours reads as empty, is reported once, and goes with the next change", async (t) => {
  for (const contents of ["{ not json", JSON.stringify({ version: 2, jobs: [row("a")] }), JSON.stringify({ version: 1, entries: [] }), "null"]) {
    const f = await fixture(t, contents);
    assert.deepEqual(await f.names(), [], contents);
    assert.deepEqual(await f.names(), [], contents);
    assert.equal(f.said.length, 1, contents);
    assert.match(f.said[0]!, /job file/);
    assert.equal(await readFile(f.path, "utf8"), contents, "reading changes nothing");
    await f.add("b");
    assert.equal(await readFile(f.path, "utf8"), stored(row("b")));
  }
});

test("a row this version cannot read costs only itself, once a change is written", async (t) => {
  const contents = JSON.stringify({ version: 1, jobs: [row("a"), { name: 7 }, null, row("b")] });
  const f = await fixture(t, contents);
  assert.deepEqual(await f.names(), ["a", "b"]);
  await f.names();
  assert.equal(await f.file.edit((rows) => ({ result: rows.length })), 2);
  assert.equal(await readFile(f.path, "utf8"), contents);
  assert.equal(f.said.length, 1, "one report per problem, not one per read");
  await f.add("c");
  assert.equal(await readFile(f.path, "utf8"), stored(row("a"), row("b"), row("c")));
});

test("changes made at once are applied one after another, each announced after it is stored", async (t) => {
  const f = await fixture(t);
  const names = Array.from({ length: 20 }, (_, index) => `r${index}`);
  assert.deepEqual(await Promise.all(names.map(f.add)), names.map((_, index) => index));
  assert.deepEqual(await f.names(), names);
  assert.equal(f.changes.length, 20);
  assert.deepEqual(await f.beside(), ["rows.json"]);
});

test("a change without rows writes and announces nothing; one that leaves none writes an empty file", async (t) => {
  const f = await fixture(t, stored(row("a")));
  assert.equal(await f.file.edit(() => ({ result: "kept" })), "kept");
  assert.deepEqual(f.changes, []);
  await f.file.edit(() => ({ rows: [], result: undefined }));
  assert.equal(await readFile(f.path, "utf8"), stored());
  assert.deepEqual(f.changes, ["changed"]);
});

test("a change that throws or cannot be stored fails alone and announces nothing", async (t) => {
  const f = await fixture(t, stored(row("a")));
  await assert.rejects(f.file.edit(() => { throw new Error("refused"); }), /refused/);
  let unblock!: () => Promise<void>;
  await assert.rejects(f.file.edit((rows) => { unblock = f.block(); return { rows: [...rows, row("lost")], result: undefined }; }));
  await unblock();
  assert.deepEqual(f.changes, []);
  assert.equal(await f.add("b"), 1);
  assert.deepEqual(await f.names(), ["a", "b"]);
});
