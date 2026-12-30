import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import disk, { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createRowFile } from "./row-file";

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
  t.mock.method(console, "error", (...message: unknown[]) => {
    said.push(message.join(" "));
  });
  const changes: string[] = [];
  const file = createRowFile<Row>({
    path,
    noun: "job",
    field: "jobs",
    decode: (raw) =>
      typeof (raw as Row | null)?.name === "string" ? { name: (raw as Row).name } : null,
  });
  const edit: typeof file.edit = (change) =>
    file.edit(change, () => {
      changes.push("changed");
    });
  return {
    file: { list: file.list, edit },
    path,
    dir,
    said,
    changes,
    add: (name: string) => edit((rows) => ({ rows: [...rows, row(name)], result: rows.length })),
    names: async () => (await file.list()).map(({ name }) => name),
    beside: async () => (await readdir(join(dir, "data"))).sort(),
    block: () => {
      renameSync(path, join(dir, "aside"));
      mkdirSync(join(path, "in the way"), { recursive: true });
      return async () => {
        await rm(path, { recursive: true });
        await rename(join(dir, "aside"), path);
      };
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
  for (const contents of [
    "{ not json",
    JSON.stringify({ version: 2, jobs: [row("a")] }),
    JSON.stringify({ version: 1, entries: [] }),
    "null",
  ]) {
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

test("the report of a file that is not valid JSON names the file and quotes none of its content", async (t) => {
  const f = await fixture(t, '{ "version": 1, "jobs": [{ "name": "a", "note": SECRET-NOTE }] }');
  assert.deepEqual(await f.names(), []);
  await f.names();
  assert.deepEqual(f.said, ["[usage-auto-resume] could not read job file; starting empty"]);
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
  assert.deepEqual(
    await Promise.all(names.map(f.add)),
    names.map((_, index) => index),
  );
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
  await assert.rejects(
    f.file.edit(() => {
      throw new Error("refused");
    }),
    /refused/,
  );
  let unblock!: () => Promise<void>;
  await assert.rejects(
    f.file.edit((rows) => {
      unblock = f.block();
      return { rows: [...rows, row("lost")], result: undefined };
    }),
  );
  await unblock();
  assert.deepEqual(f.changes, []);
  assert.equal(await f.add("b"), 1);
  assert.deepEqual(await f.names(), ["a", "b"]);
});

test("a file that cannot be read is not an empty one: nothing is decided, written or announced", async (t) => {
  const f = await fixture(t, stored(row("a"), row("b")));
  const unblock = f.block();
  let decided = 0;
  await assert.rejects(
    f.file.edit((rows) => {
      decided += 1;
      return { rows: [...rows, row("c")], result: undefined };
    }),
    { code: "EISDIR" },
  );
  await unblock();
  assert.equal(decided, 0);
  assert.deepEqual(f.changes, []);
  assert.deepEqual(f.said, []);
  assert.deepEqual(await f.beside(), ["rows.json"]);
  await f.add("c");
  assert.deepEqual(await f.names(), ["a", "b", "c"]);
});

function refusing(t: TestContext, times: number) {
  const refused = Object.assign(new Error("EBUSY: rows.json"), { code: "EBUSY" });
  const readFile = disk.readFile;
  let reads = 0;
  t.mock.method(disk, "readFile", (...args: Parameters<typeof readFile>) => {
    reads += 1;
    return reads <= times ? Promise.reject(refused) : readFile(...args);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    refused,
    reads: () => reads,
    settle,
    after: async (ms: number) => {
      t.mock.timers.tick(ms);
      await settle();
    },
  };
}

test(
  "a refused read is tried again after 50, 200 and 1000 ms, and then fails with its own error",
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t, stored(row("a"))),
      disk = refusing(t, 4);
    const listed = f.file.list().then(
      () => "listed",
      (error: unknown) => error,
    );
    await disk.settle();
    for (const [index, wait] of [50, 200, 1000].entries()) {
      assert.equal(disk.reads(), index + 1);
      await disk.after(wait - 1);
      assert.equal(disk.reads(), index + 1);
      await disk.after(1);
    }
    assert.equal(await listed, disk.refused);
    assert.equal(disk.reads(), 4);
    assert.deepEqual(await f.names(), ["a"], "the next read starts afresh");
  },
);

test(
  "a change waits for the read that works, is decided once, and keeps its turn",
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t, stored(row("a"))),
      disk = refusing(t, 2);
    const seen: string[][] = [];
    const add = (name: string) =>
      f.file.edit((rows) => {
        seen.push(rows.map((entry) => entry.name));
        return { rows: [...rows, row(name)], result: undefined };
      });
    const done = Promise.all([add("b"), add("c")]);
    await disk.settle();
    await disk.after(50);
    assert.deepEqual([disk.reads(), seen], [2, []]);
    await disk.after(200);
    await done;
    assert.deepEqual(seen, [["a"], ["a", "b"]]);
    assert.deepEqual(f.changes, ["changed", "changed"]);
  },
);

test("a change that cannot be stored leaves no copy of the rows behind", async (t) => {
  const f = await fixture(t, stored(row("a")));
  await writeFile(join(f.dir, "data", "rows.json.other.tmp"), "not ours to remove");
  let unblock!: () => Promise<void>;
  await assert.rejects(
    f.file.edit((rows) => {
      unblock = f.block();
      return { rows: [...rows, row("secret")], result: undefined };
    }),
  );
  assert.deepEqual(await f.beside(), ["rows.json", "rows.json.other.tmp"]);
  await unblock();
  assert.deepEqual(await f.names(), ["a"]);
  assert.deepEqual(f.said, []);
});

test("a copy that cannot be removed is reported, and the change still fails with its own error", async (t) => {
  const f = await fixture(t, stored(row("a")));
  t.mock.method(disk, "rename", async () => {
    throw new Error("replace refused");
  });
  const removal = t.mock.method(disk, "rm", async () => {
    throw new Error("removal refused");
  });
  await assert.rejects(f.add("b"), /replace refused/);
  removal.mock.restore();
  assert.equal(f.said.length, 1);
  assert.match(f.said[0]!, /temporary job file.*removal refused/);
  assert.deepEqual(f.changes, []);
});

test("a write cut off halfway leaves the stored rows and no copy", async (t) => {
  const f = await fixture(t, stored(row("a")));
  const write = t.mock.method(disk, "writeFile", async (path: string) => {
    await disk.appendFile(path, "{ half");
    throw new Error("disk full");
  });
  await assert.rejects(f.add("b"), /disk full/);
  write.mock.restore();
  assert.deepEqual(await f.beside(), ["rows.json"]);
  assert.deepEqual(await f.names(), ["a"]);
});
