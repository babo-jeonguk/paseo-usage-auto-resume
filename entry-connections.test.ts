import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RawPaseo } from "./server/paseo/paseo-adapter";
import { rawPaseo } from "./server/paseo/test-paseo";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, providerSettings } from "./shared/settings";
import { listScheduledRpc, type ScheduledJob } from "./shared/rpc";

let contribute: typeof import("./index.server").default;
let home: string;
const previousHome = process.env.PASEO_HOME;
const row = { id: "connection-row", agentId: "a1", provider: "codex", resetAt: null,
  dueAt: "2099-01-01T00:00:00.000Z", baseline: null, stoppedAt: "2026-01-01T00:00:00.000Z",
  attempts: 0, retries: 0, state: "pending", enabled: true, background: false };

before(async () => {
  home = await mkdtemp(join(tmpdir(), "uar-connections-"));
  process.env.PASEO_HOME = home;
  const data = join(home, "plugin-data", "usage-auto-resume");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "jobs.json"), JSON.stringify({ version: 1, jobs: [row] }));
  ({ default: contribute } = await import("./index.server"));
});
after(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
});

type List = (input: object, context: { paseo: RawPaseo }) => Promise<{ jobs: ScheduledJob[] }>;
type Close = (event: { agent: { id: string } }, context: { paseo: RawPaseo }) => Promise<void>;
const ready = <T,>(values: T) => ({ status: "ready" as const, revision: "1", values });

function entry(t: TestContext, modern: boolean) {
  let values = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: false };
  let changed!: (current: ReturnType<typeof ready<typeof values>>) => void;
  let list!: List, closeHook!: Close;
  let callerOpen = true;
  const scans: string[] = [];
  let wake: (() => void) | undefined;
  const scanned = (who: string) => { scans.push(who); wake?.(); };
  const nextScan = async () => {
    if (!scans.length) await new Promise<void>((resolve) => { wake = resolve; });
    wake = undefined;
    return scans.shift();
  };
  const connection = (name: string) => rawPaseo({
    config: () => ({ config: { providers: {} } }),
    list: () => { scanned(name); return { entries: [] }; },
    providers: () => ({ entries: [] }),
    agent: (id) => ({ agent: { id, provider: "codex", title: name, status: "idle", background: false,
      workspaceId: null, archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
      attentionReason: null, labels: {}, updatedAt: row.stoppedAt }, project: null }),
  }, () => {
    if (name === "caller" && !callerOpen) {
      scanned("expired caller");
      throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
    }
  });
  const shared = connection(modern ? "plugin" : "shared");
  const caller = modern ? connection("caller") : shared;
  const server = {
    ...(modern ? { paseo: shared } : {}),
    registerSettings: (schema: unknown) => schema === providerSettings ? {
      read: async () => ready(values),
      subscribe: (listener: typeof changed) => { changed = listener; return () => {}; },
    } : { read: async () => ready(DEFAULT_RESUME_SETTINGS), subscribe: () => () => {} },
    handle: (contract: unknown, handler: List) => { if (contract === listScheduledRpc) list = handler; },
    addHook: (name: string, handler: Close) => {
      if (name === "agent.close.after") closeHook = handler;
      return () => {};
    },
  };
  t.after(contribute(server as unknown as PluginServerContext));
  return {
    nextScan,
    closeAnotherAgent: () => closeHook({ agent: { id: "another" } }, { paseo: shared }),
    openList: async () => {
      try { return (await list({}, { paseo: caller })).jobs.find((job) => job.id === row.id)?.title; }
      finally { if (modern) callerOpen = false; }
    },
    includeBackground: () => { values = { ...values, resumeBackground: true }; changed(ready(values)); },
  };
}

test("startup reads the plugin's scan candidates before a hook or request", { timeout: 5000 }, async (t) => {
  const host = entry(t, true);
  assert.equal(await host.nextScan(), "plugin");
});

test("the caller sees its own title; after the request the rescan uses the plugin connection", { timeout: 5000 }, async (t) => {
  const host = entry(t, true);
  await host.closeAnotherAgent();
  assert.equal(await host.nextScan(), "plugin");
  assert.equal(await host.openList(), "caller");
  host.includeBackground();
  assert.equal(await host.nextScan(), "plugin");
});

// COMPAT(serverPaseo): added in v0.23.0; remove this shared-connection case once floor >= v0.23.0.
test("on a host without a startup connection, opening the list lets the missed-stop scan run", { timeout: 5000 }, async (t) => {
  const host = entry(t, false);
  assert.equal(await host.openList(), "shared");
  assert.equal(await host.nextScan(), "shared");
  host.includeBackground();
  assert.equal(await host.nextScan(), "shared");
});
