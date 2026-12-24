import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createJobStore } from "./store";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-store-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const row = (agentId: string) => ({
  agentId,
  provider: "codex",
  resetAt: null,
  dueAt: "2026-10-06T05:02:00.000Z",
  baseline: null,
  attempts: 0,
  state: "pending" as const,
  enabled: true,
  retries: 0,
});

test("a write announces a change and a no-op update does not", async () => {
  let changes = 0;
  const store = createJobStore(join(dir, "jobs.json"), () => { changes += 1; });

  // Removing a row that is not there writes nothing.
  await store.update("a1", () => null);
  assert.equal(changes, 0);
  // Keeping the row as it is writes nothing either.
  await store.update("a1", () => undefined);
  assert.equal(changes, 0);

  await store.update("a1", () => row("a1"));
  assert.equal(changes, 1);
  await store.update("a1", () => undefined);
  assert.equal(changes, 1);

  await store.update("a1", () => null);
  assert.equal(changes, 2);
});

test("a row saved before reservations had ids keeps one derived id until a change stores it", async () => {
  const path = join(dir, "jobs.json");
  await writeFile(path, JSON.stringify({ version: 1, jobs: [row("a1"), row("a2")] }));
  const store = createJobStore(path);
  assert.deepEqual((await store.list()).map((job) => job.id), ["a1@2026-10-06T05:02:00.000Z", "a2@2026-10-06T05:02:00.000Z"]);
  const next = await store.update("a1", (current) => ({ ...current!, dueAt: "2026-10-06T06:00:00.000Z" }));
  assert.equal(next?.id, "a1@2026-10-06T05:02:00.000Z");
  const saved = JSON.parse(await readFile(path, "utf8")) as { jobs: Array<{ id: string }> };
  assert.deepEqual(saved.jobs.map((job) => job.id), ["a2@2026-10-06T05:02:00.000Z", "a1@2026-10-06T05:02:00.000Z"], "the changed row goes last");
  assert.match((await store.update("a3", () => row("a3")))?.id ?? "", /^[0-9a-f-]{36}$/, "a new reservation gets its own");
});

test("a saved field this version cannot read is dropped or mapped alone, and reading writes nothing", async () => {
  const path = join(dir, "jobs.json");
  const text = JSON.stringify({ version: 1, jobs: [
    { ...row("a1"), id: "r1", waiting: "credits", note: "x".repeat(2000), addedLater: 1 },
    { ...row("a2"), id: "r2", waiting: "weather", claimId: 7, cli: "gemini", gatewayUrl: 7, userChosenTime: false },
  ] });
  await writeFile(path, text);
  const rows = await createJobStore(path).list();
  assert.equal(Object.hasOwn(rows[0]!, "addedLater"), false);
  // A dropped field may stay as a key without a value, which the file never shows.
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
    { ...row("a1"), id: "r1", waiting: "usage", note: "x".repeat(2000) },
    { ...row("a2"), id: "r2" },
  ]);
  assert.equal(await readFile(path, "utf8"), text);
});
