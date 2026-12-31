import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../../shared/settings";
import { createHistoryStore } from "./history";
import type { AgentRead } from "../paseo/paseo";
import type { PaseoAgent } from "../paseo/paseo-types";
import { createSettingsRetirement } from "./settings-retirement";
import type { ResumeJob } from "./reservation-row";
import { createJobStore } from "./store";
import { createStoredReservations } from "./stored-reservations";
import { scriptedPaseo, unreadable } from "../paseo/test-paseo";

const AT = "2026-10-06T03:00:00.000Z";
const row = (agentId: string, extra: Partial<ResumeJob> = {}): ResumeJob => ({
  id: `${agentId}-1`,
  agentId,
  provider: "codex",
  resetAt: null,
  dueAt: "2026-10-06T05:00:00.000Z",
  baseline: null,
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  ...extra,
});
const settings = (extra: Partial<ProviderSettings> = {}): ProviderSettings => ({
  ...DEFAULT_PROVIDER_SETTINGS,
  resumeBackground: true,
  ...extra,
});

async function fixture(
  t: TestContext,
  jobs: ResumeJob[],
  given: {
    settings?: () => ProviderSettings | null;
    labs?: boolean | null;
    /** Whether the settings of this read, counted from 1, still hold. */
    current?: (read: number) => boolean;
    agent?: (agentId: string) => PaseoAgent | AgentRead | null;
    afterList?: () => Promise<unknown>;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), "settings-retirement-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, "log", (...line: unknown[]) => {
    logged.push(line.join(" "));
  });
  const logged: string[] = [],
    reads: string[] = [];
  const store = createJobStore(join(dir, "jobs.json"));
  const history = createHistoryStore({ path: join(dir, "history.json"), now: () => new Date(AT) });
  for (const job of jobs) await store.update(job.agentId, () => job);
  const rows = createStoredReservations({
    store,
    history,
    random: Math.random,
    now: () => new Date(AT),
  });
  const connection = (name = "") =>
    scriptedPaseo({ agent: [(agentId) => given.agent?.(agentId) ?? null] }, (_call, agentId) => {
      reads.push(name + agentId);
    });
  let paseo = connection();
  const retirement = createSettingsRetirement({
    rows: {
      ...rows,
      list: async () => {
        const listed = await rows.list();
        await given.afterList?.();
        return listed;
      },
    },
    readSettings: async () => {
      reads.push("settings");
      const read = reads.filter((name) => name === "settings").length;
      return {
        settings: given.settings ? given.settings() : settings(),
        current: () => given.current?.(read) ?? true,
      };
    },
    overloadRetry: async () => {
      reads.push("labs");
      return given.labs === undefined ? true : given.labs;
    },
    currentPaseo: () => paseo,
  });
  return {
    retirement,
    reads,
    logged,
    store,
    reconnect: (name: string) => {
      paseo = connection(name);
    },
    left: async () => (await store.list()).map((job) => job.id),
    recorded: async () =>
      (await history.list())
        .reverse()
        .map((entry) => `${entry.agentId} ${entry.outcome}/${entry.reason}`),
  };
}

test("a sweep judges a disabled provider without an agent, and background agents one by one until the daemon closes", async (t) => {
  const found = (labels = {}) => ({ labels }) as PaseoAgent;
  const f = await fixture(
    t,
    [
      row("missing", { background: true }),
      row("unreadable", { background: true }),
      row("subagent", { background: true }),
      row("live", { background: true }),
      row("foreground"),
      row("closed", { background: true }),
      row("after", { background: true }),
      row("off", { provider: "claude", background: true }),
    ],
    {
      settings: () => settings({ disabledProviders: ["claude"], resumeBackground: false }),
      agent: (agentId) => {
        if (agentId === "unreadable") return unreadable();
        if (agentId === "closed") throw new Error("Daemon client closed");
        return agentId === "missing"
          ? null
          : found(agentId === "subagent" ? { "paseo.parent-agent-id": "parent" } : {});
      },
    },
  );
  await f.retirement.reconcileProviders();
  assert.deepEqual(await f.recorded(), [
    "off canceled/provider_off",
    "missing canceled/background_off",
    "live canceled/background_off",
  ]);
  assert.deepEqual(await f.left(), [
    "unreadable-1",
    "subagent-1",
    "foreground-1",
    "closed-1",
    "after-1",
  ]);
  assert.deepEqual(f.reads, [
    "settings",
    "missing",
    "settings",
    "unreadable",
    "subagent",
    "live",
    "settings",
    "closed",
  ]);
  assert.equal(
    f.logged.filter((line) => line.includes("provider reconciliation stopped")).length,
    1,
  );
});

test("a background sweep reads each agent through the connection there is by then", async (t) => {
  const f = await fixture(t, [row("a", { background: true }), row("b", { background: true })], {
    settings: () => settings({ resumeBackground: false }),
    agent: () => {
      f.reconnect("second ");
      return null;
    },
  });
  await f.retirement.reconcileProviders();
  assert.deepEqual(f.reads, ["settings", "a", "settings", "second b", "settings"]);
});

test("a background sweep ends when the switch is found on again or unreadable", async (t) => {
  for (const later of [settings(), null]) {
    let reads = 0;
    const f = await fixture(t, [row("a", { background: true }), row("b", { background: true })], {
      settings: () => (reads++ === 0 ? settings({ resumeBackground: false }) : later),
      agent: () => null,
    });
    await f.retirement.reconcileProviders();
    assert.deepEqual(await f.left(), ["a-1", "b-1"]);
    assert.deepEqual(f.reads, ["settings", "a", "settings"]);
  }
});

test("a sweep applies Manual to every reservation from the settings it read once", async (t) => {
  const f = await fixture(t, [row("a"), row("b"), row("other", { provider: "claude" })], {
    settings: () => settings({ manualProviders: ["codex"] }),
  });
  await f.retirement.reconcileProviders();
  assert.deepEqual(
    (await f.store.list()).map((job) => [job.agentId, job.enabled, !!job.waitingForYou]).sort(),
    [
      ["a", false, true],
      ["b", false, true],
      ["other", true, false],
    ],
  );
  assert.deepEqual(f.reads, ["settings"]);
});

test("the check after a plan starts over when the settings change under it, and reads Labs once at the end", async (t) => {
  const automatic = settings(),
    manual = settings({ manualProviders: ["codex"] }),
    off = settings({ disabledProviders: ["codex"] });
  for (const [name, last, left, reads] of [
    ["to Manual", manual, [["a-1", false, true]], ["settings", "settings", "labs"]],
    ["to Off", off, [], ["settings", "settings"]],
    ["to unreadable", null, [["a-1", true, false]], ["settings", "settings", "labs"]],
  ] as const) {
    let reading = 0;
    const f = await fixture(t, [row("a")], {
      settings: () => (++reading === 1 ? automatic : last),
      current: (read) => read > 1,
    });
    await f.retirement.afterPlan({ row: row("a"), proposedId: "a-1" });
    assert.deepEqual(
      (await f.store.list()).map((job) => [job.id, job.enabled, !!job.waitingForYou]),
      left,
      name,
    );
    assert.deepEqual(f.reads, reads, name);
  }
});

test("a reservation just planned goes for the first switch that is off, and the rest are not read", async (t) => {
  const written = row("a", { background: true }),
    overload = row("a", { kind: "overload", overloadStep: 1 });
  const off = settings({ disabledProviders: ["codex"], resumeBackground: false });
  const cases: Array<
    [string, ResumeJob, ProviderSettings | null, boolean | null, string | null, string[]]
  > = [
    ["the provider", written, off, false, "provider_off", ["settings"]],
    [
      "the background switch",
      written,
      settings({ resumeBackground: false }),
      false,
      "background_off",
      ["settings"],
    ],
    [
      "the background switch, for a foreground agent",
      row("a"),
      settings({ resumeBackground: false }),
      true,
      null,
      ["settings", "labs"],
    ],
    ["Labs", overload, settings(), false, "overload_off", ["settings", "labs"]],
    [
      "Labs, with the provider settings unreadable",
      overload,
      null,
      false,
      "overload_off",
      ["settings", "labs"],
    ],
    ["Labs, for a limit reservation", row("a"), settings(), false, null, ["settings", "labs"]],
    ["nothing readable", overload, null, null, null, ["settings", "labs"]],
  ];
  for (const [name, job, current, labs, reason, reads] of cases) {
    const f = await fixture(t, [job], { settings: () => current, labs });
    await f.retirement.afterPlan({ row: job, proposedId: "candidate" });
    assert.deepEqual(await f.recorded(), reason ? [`a canceled/${reason}`] : [], name);
    assert.deepEqual(await f.left(), reason ? [] : ["a-1"], name);
    assert.deepEqual(f.reads, reads, name);
  }
});

test("a sweep takes the row stored when it writes; the check after a plan only the reservation it planned", async (t) => {
  const off = settings({ disabledProviders: ["codex"] });
  const planned = row("a", { kind: "overload", overloadStep: 1 });
  const replaced = { ...planned, id: "a-2" },
    moved = { ...planned, dueAt: "2026-10-06T09:00:00.000Z" };
  const sweeps: Array<["reconcileProviders" | "reconcileOverload", string]> = [
    ["reconcileProviders", "provider_off"],
    ["reconcileOverload", "overload_off"],
  ];
  for (const [sweep, reason] of sweeps) {
    const swept = await fixture(t, [planned], {
      settings: () => off,
      labs: false,
      afterList: () => swept.store.update("a", () => replaced),
    });
    await swept.retirement[sweep]();
    assert.deepEqual(await swept.recorded(), [`a canceled/${reason}`]);

    const other = await fixture(t, [planned], {
      settings: () => off,
      labs: false,
      afterList: () => other.store.update("a", () => row("a", { id: "a-2", provider: "claude" })),
    });
    await other.retirement[sweep]();
    assert.deepEqual(await other.left(), ["a-2"]);
  }

  const next = await fixture(t, [replaced], { settings: () => off, labs: false });
  await next.retirement.afterPlan({ row: planned, proposedId: "candidate" });
  assert.deepEqual(await next.left(), ["a-2"]);
  const same = await fixture(t, [moved], { settings: () => off, labs: false });
  await same.retirement.afterPlan({ row: planned, proposedId: "candidate" });
  assert.deepEqual(await same.recorded(), ["a canceled/provider_off"]);
});
