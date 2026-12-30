import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createJobStore } from "./store";
import { edited } from "./test-pins";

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

test("a write announces its conversation and a no-op update does not", async () => {
  const changes: string[] = [];
  const store = createJobStore(join(dir, "jobs.json"), (agentId) => {
    changes.push(agentId);
  });

  await store.update("a1", () => null);
  assert.deepEqual(changes, []);
  await store.update("a1", () => undefined);
  assert.deepEqual(changes, []);

  await store.update("a1", () => row("a1"));
  assert.deepEqual(changes, ["a1"]);
  await store.update("a1", () => undefined);
  assert.deepEqual(changes, ["a1"]);

  await store.update("a2", () => row("a2"));
  await store.update("a1", () => null);
  assert.deepEqual(changes, ["a1", "a2", "a1"]);
});

test("a row saved before reservations had ids keeps one derived id until a change stores it", async () => {
  const path = join(dir, "jobs.json");
  await writeFile(path, JSON.stringify({ version: 1, jobs: [row("a1"), row("a2")] }));
  const store = createJobStore(path);
  assert.deepEqual(
    (await store.list()).map((job) => job.id),
    ["a1@2026-10-06T05:02:00.000Z", "a2@2026-10-06T05:02:00.000Z"],
  );
  const next = await store.update("a1", edited({ dueAt: "2026-10-06T06:00:00.000Z" }));
  assert.equal(next?.id, "a1@2026-10-06T05:02:00.000Z");
  const saved = JSON.parse(await readFile(path, "utf8")) as { jobs: Array<{ id: string }> };
  assert.deepEqual(
    saved.jobs.map((job) => job.id),
    ["a2@2026-10-06T05:02:00.000Z", "a1@2026-10-06T05:02:00.000Z"],
    "the changed row goes last",
  );
  assert.match(
    (await store.update("a3", () => row("a3")))?.id ?? "",
    /^[0-9a-f-]{36}$/,
    "a new reservation gets its own",
  );
});

test("a saved field this version cannot read is dropped or mapped alone, and reading writes nothing", async () => {
  const path = join(dir, "jobs.json");
  const text = JSON.stringify({
    version: 1,
    jobs: [
      { ...row("a1"), id: "r1", waiting: "credits", note: "x".repeat(2000), addedLater: 1 },
      {
        ...row("a2"),
        id: "r2",
        waiting: "weather",
        claimId: 7,
        cli: "gemini",
        gatewayUrl: 7,
        userChosenTime: false,
      },
    ],
  });
  await writeFile(path, text);
  const rows = await createJobStore(path).list();
  assert.equal(Object.hasOwn(rows[0]!, "addedLater"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [
    { ...row("a1"), id: "r1", waiting: "usage", note: "x".repeat(2000) },
    { ...row("a2"), id: "r2" },
  ]);
  assert.equal(await readFile(path, "utf8"), text);
});

test("a settled stop is no reservation, and stays through other changes until its agent has a new one", async () => {
  const store = createJobStore(join(dir, "jobs.json"));
  const settled = (agentId: string, through: string) => ({
    state: "settled" as const,
    agentId,
    provider: "codex",
    through,
  });
  const first = settled("a1", "2026-10-06T05:02:00.000Z");
  await store.update("a1", () => first);
  assert.equal(
    await store.update("a1", (current) => {
      assert.deepEqual(current, first);
      return undefined;
    }),
    null,
  );
  await store.update("a2", () => row("a2"));
  await store.update("a3", () => settled("a3", "2027-10-06T05:02:00.000Z"));
  assert.deepEqual(
    (await store.list()).map((job) => job.agentId),
    ["a2"],
  );
  assert.deepEqual(await createJobStore(join(dir, "jobs.json")).row("a1"), first);

  await store.update("a1", () => row("a1"));
  assert.equal((await store.row("a1"))?.state, "pending");
  await store.update("a1", () => null);
  assert.equal(await store.row("a1"), null, "the new job left no settled stop behind it");
});
