import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RawPaseo } from "./server/paseo/paseo-adapter";
import { rawPaseo } from "./server/paseo/test-paseo";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, providerSettings } from "./shared/settings";
import { changesSubscription, discoverGatewayRpc, listHistoryRpc, listProvidersRpc, listScheduledRpc, rescheduleRpc, resumeNowRpc, setAllEnabledRpc, setEnabledRpc, setNoteRpc, type ScheduledJob } from "./shared/rpc";

let contribute: typeof import("./index.server").default;
let home: string;
const previousHome = process.env.PASEO_HOME;
const row = { id: "connection-row", agentId: "a1", provider: "codex", resetAt: null,
  dueAt: "2099-01-01T00:00:00.000Z", baseline: null, stoppedAt: "2026-01-01T00:00:00.000Z",
  attempts: 0, retries: 0, state: "pending", enabled: true, background: false };

const absent = { agentId: "absent", id: "absent", dueAt: row.dueAt };
const REQUESTS: Record<string, object> = {
  [changesSubscription.name]: {},
  [listScheduledRpc.name]: {},
  [listHistoryRpc.name]: {},
  [listProvidersRpc.name]: {},
  [discoverGatewayRpc.name]: { id: "codex", cli: "codex" },
  [setEnabledRpc.name]: { ...absent, enabled: true },
  [setAllEnabledRpc.name]: { enabled: true, jobs: [absent] },
  [rescheduleRpc.name]: { ...absent, newDueAt: row.dueAt },
  [setNoteRpc.name]: { ...absent, note: "" },
  [resumeNowRpc.name]: absent,
};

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

type Request = (input: object, context: { paseo: RawPaseo; push: () => Promise<void>; signal: AbortSignal }) => unknown;
const ready = <T,>(values: T) => ({ status: "ready" as const, revision: "1", values });

function observed() {
  const seen: string[] = [];
  let wake: (() => void) | undefined;
  return {
    add: (who: string) => { seen.push(who); wake?.(); },
    next: async () => {
      if (!seen.length) await new Promise<void>((resolve) => { wake = resolve; });
      return seen.shift();
    },
  };
}

// COMPAT(serverPaseo): added in v0.23.0, remove `ownConnection` once floor >= v0.23.0 and keep its true branches.
function entry(t: TestContext, { ownConnection }: { ownConnection: boolean }) {
  let values = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: false };
  let changed!: (current: ReturnType<typeof ready<typeof values>>) => void;
  let requestEnded = false;
  const requests = new Map<string, Request>();
  const scans = observed(), backgroundReads = observed();
  const agent = (id: string, title: string, background: boolean) => ({ id, provider: "claude", title, status: "idle", background,
    workspaceId: null, archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
    attentionReason: null, labels: {}, updatedAt: new Date().toISOString() });
  const connection = (name: string) => rawPaseo({
    config: () => ({ config: { providers: {} } }),
    list: () => { scans.add(name); return { entries: [{ agent: agent("background", "Background", true) }] }; },
    providers: () => ({ entries: [{ provider: "codex" }] }),
    agent: (id) => ({ agent: agent(String(id), name, false), project: null }),
    // A scan reads a background agent's timeline only while background agents are resumed.
    tail: () => { backgroundReads.add(name); return { entries: [], error: null }; },
  }, () => {
    if (name === "caller" && requestEnded) {
      backgroundReads.add("ended caller");
      throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
    }
  });
  const own = connection(ownConnection ? "plugin" : "shared");
  const caller = ownConnection ? connection("caller") : own;
  const server = {
    ...(ownConnection ? { paseo: own } : {}),
    registerSettings: (schema: unknown) => schema === providerSettings ? {
      read: async () => ready(values),
      subscribe: (listener: typeof changed) => { changed = listener; return () => {}; },
    } : { read: async () => ready(DEFAULT_RESUME_SETTINGS), subscribe: () => () => {} },
    handle: (contract: { name: string }, handler: Request) => { requests.set(contract.name, handler); },
    addHook: () => () => {},
  };
  t.after(contribute(server as unknown as PluginServerContext));
  return {
    requestNames: () => [...requests.keys()],
    scannedOver: scans.next,
    backgroundReadOver: backgroundReads.next,
    request: async (name: string) => {
      const released = new AbortController();
      try { return await requests.get(name)!(REQUESTS[name]!, { paseo: caller, push: async () => {}, signal: released.signal }); }
      finally { released.abort(); requestEnded = true; }
    },
    includeBackground: () => { values = { ...values, resumeBackground: true }; changed(ready(values)); },
  };
}

test("startup reads the plugin's scan candidates before a hook or request", { timeout: 5000 }, async (t) => {
  assert.equal(await entry(t, { ownConnection: true }).scannedOver(), "plugin");
});

test("a request reads over the connection it came with", { timeout: 5000 }, async (t) => {
  const { jobs } = await entry(t, { ownConnection: true }).request(listScheduledRpc.name) as { jobs: ScheduledJob[] };
  assert.equal(jobs.find((job) => job.id === row.id)?.title, "caller");
});

test("every request the plugin answers is checked for the connection it leaves behind", (t) => {
  assert.deepEqual(entry(t, { ownConnection: true }).requestNames().sort(), Object.keys(REQUESTS).sort());
});

for (const name of Object.keys(REQUESTS)) {
  test(`after ${name} ends, background work still uses the plugin's connection`, { timeout: 5000 }, async (t) => {
    const host = entry(t, { ownConnection: true });
    // Startup has sampled resumeBackground=false by the time it lists candidates.
    await host.scannedOver();
    await host.request(name);
    host.includeBackground();
    assert.equal(await host.backgroundReadOver(), "plugin");
  });

  // COMPAT(serverPaseo): added in v0.23.0, remove this case once floor >= v0.23.0.
  test(`on a host that gives the plugin no connection, ${name} supplies the one background work uses`, { timeout: 5000 }, async (t) => {
    const host = entry(t, { ownConnection: false });
    await host.request(name);
    assert.equal(await host.scannedOver(), "shared");
    host.includeBackground();
    assert.equal(await host.backgroundReadOver(), "shared");
  });
}
