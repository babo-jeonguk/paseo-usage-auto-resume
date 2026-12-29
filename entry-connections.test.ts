import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RawPaseo } from "./server/paseo/paseo-adapter";
import { rawPaseo } from "./server/paseo/test-paseo";
import { DEFAULT_PROVIDER_SETTINGS, DEFAULT_RESUME_SETTINGS, providerSettings } from "./shared/settings";
import { changesSubscription, discoverGatewayRpc, listHistoryRpc, listProvidersRpc, listScheduledRpc, rescheduleRpc, resumeNowRpc, setAllEnabledRpc, setEnabledRpc, setNoteRpc, type HistoryRow, type ScheduledJob } from "./shared/rpc";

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
  await writeFile(join(data, "history.json"), JSON.stringify({ version: 1, entries: [{ id: "result", at: new Date().toISOString(),
    agentId: row.agentId, provider: row.provider, outcome: "continued", title: null }] }));
  ({ default: contribute } = await import("./index.server"));
});
after(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  if (home) await rm(home, { recursive: true, force: true });
});

const READER = ["workspace.read"], COLLABORATOR = [...READER, "workspace.write", "daemon.read"], OWNER = [...COLLABORATOR, "daemon.manage"];
type Caller = { permissions?: readonly string[]; hides?: () => boolean; input?: object };
type Event = { revision: number };
type Request = (input: object, context: {
  paseo: RawPaseo; account?: { permissions: readonly string[] }; push: (event: Event) => Promise<void>; signal: AbortSignal;
}) => unknown;
const refusal = () => Object.assign(new Error("refused"), { code: "access_denied", requestId: "r", userMessage: "refused" });
const refused = (run: Promise<unknown>) => assert.rejects(run, (error) => error instanceof Error && "code" in error && error.code === "access_denied");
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
  const requests = new Map<string, { permissions?: readonly string[]; handler: Request }>();
  const scans = observed(), backgroundReads = observed();
  const agent = (id: string, title: string, background: boolean) => ({ id, provider: "claude", title, status: "idle", background,
    workspaceId: null, archivedAt: null, lastUserMessageAt: null, activeTurn: null, pendingPermissions: [],
    attentionReason: null, labels: {}, updatedAt: new Date().toISOString() });
  const connection = (name: string, { permissions = OWNER, hides = () => false }: Caller = {}, ended = () => false) => rawPaseo({
    access: () => ({ currentAccount: { permissions } }),
    config: () => ({ config: { providers: {} } }),
    list: () => { scans.add(name); return { entries: [{ agent: agent("background", "Background", true) }] }; },
    providers: () => ({ entries: [{ provider: "codex" }] }),
    agent: (id) => {
      if (hides() && id === row.agentId) throw refusal();
      if (id === "unknown") return null;
      return { agent: agent(String(id), name, false), project: null };
    },
    // A scan reads a background agent's timeline only while background agents are resumed.
    tail: () => { backgroundReads.add(name); return { entries: [], error: null }; },
  }, () => {
    if (ended()) {
      backgroundReads.add("ended caller");
      throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
    }
  });
  const own = connection(ownConnection ? "plugin" : "shared");
  const server = {
    ...(ownConnection ? { paseo: own } : {}),
    registerSettings: (schema: unknown) => schema === providerSettings ? {
      read: async () => ready(values),
      subscribe: (listener: typeof changed) => { changed = listener; return () => {}; },
    } : { read: async () => ready(DEFAULT_RESUME_SETTINGS), subscribe: () => () => {} },
    handle: ({ name, permissions }: { name: string; permissions?: readonly string[] }, handler: Request) => { requests.set(name, { permissions, handler }); },
    addHook: () => () => {},
  };
  t.after(contribute(server as unknown as PluginServerContext));
  /** Admits as Paseo does: any declared permission, or managing the host where none is declared. */
  function open(name: string, as: Caller, push: (event: Event) => Promise<void> = async () => {}) {
    const { permissions: declared = ["daemon.manage"], handler } = requests.get(name)!;
    const account = { permissions: as.permissions ?? OWNER };
    const released = new AbortController();
    let ended = false;
    const run = async () => {
      if (ownConnection && !declared.some((permission) => account.permissions.includes(permission))) throw refusal();
      try {
        return await handler(as.input ?? REQUESTS[name]!, {
          paseo: ownConnection ? connection("caller", as, () => ended) : own, ...(ownConnection ? { account } : {}), push, signal: released.signal,
        });
      } finally { ended = true; }
    };
    return { answer: run(), release: () => released.abort() };
  }
  return {
    requestNames: () => [...requests.keys()],
    declared: () => Object.fromEntries([...requests].map(([name, { permissions }]) => [name, permissions])),
    scannedOver: scans.next,
    backgroundReadOver: backgroundReads.next,
    request: async (name: string, as: Caller = {}) => {
      const { answer, release } = open(name, as);
      release();
      return answer;
    },
    subscribe: (as: Caller) => {
      const events: Event[] = [];
      let arrived = () => {};
      const { release } = open(changesSubscription.name, as, async (event) => { events.push(event); arrived(); });
      const pushed = async (count: number) => { while (events.length < count) await new Promise<void>((resolve) => { arrived = resolve; }); };
      return { events, pushed, release };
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

const list = async (host: ReturnType<typeof entry>, as: Caller) => (await host.request(listScheduledRpc.name, as) as { jobs: ScheduledJob[] }).jobs;

test("reading and changing reservations is open to the accounts that may read and change conversations, and nothing else is", (t) => {
  const read = ["workspace.read"], write = ["workspace.write"];
  assert.deepEqual(entry(t, { ownConnection: true }).declared(), {
    [changesSubscription.name]: read, [listScheduledRpc.name]: read, [listHistoryRpc.name]: read,
    [listProvidersRpc.name]: undefined, [discoverGatewayRpc.name]: undefined,
    [setEnabledRpc.name]: write, [setAllEnabledRpc.name]: write, [rescheduleRpc.name]: write, [setNoteRpc.name]: write, [resumeNowRpc.name]: write,
  });
});

// COMPAT(serverPaseo): added in v0.23.0, remove this case once floor >= v0.23.0.
test("a host that gives the plugin no connection is asked for no permission", (t) => {
  assert.deepEqual(Object.values(entry(t, { ownConnection: false }).declared()).filter(Boolean), []);
});

test("a reader sees the reservations and may do nothing else", async (t) => {
  const host = entry(t, { ownConnection: true }), as = { permissions: READER };
  assert.deepEqual((await list(host, as)).map(({ agentId, editable }) => [agentId, editable]), [["a1", false]]);
  const { entries } = await host.request(listHistoryRpc.name, as) as { entries: HistoryRow[] };
  assert.deepEqual(entries.map(({ id, agentId }) => [id, agentId]), [["result", "a1"]]);
  for (const { name } of [setEnabledRpc, setAllEnabledRpc, rescheduleRpc, setNoteRpc, resumeNowRpc, listProvidersRpc, discoverGatewayRpc]) {
    await refused(host.request(name, as));
  }
});

test("an account is shown only what it may read, and hears of no other change", { timeout: 5000 }, async (t) => {
  // A change is stored and announced before its request ends. What follows waits only on the fake connection, so after
  // one turn of the event loop nothing is left to run.
  const drained = () => new Promise<void>((resolve) => setImmediate(resolve));
  const host = entry(t, { ownConnection: true });
  let hidden = true;
  const as = { permissions: COLLABORATOR, hides: () => hidden };
  const subscription = host.subscribe(as);
  const note = (text: string) => host.request(setNoteRpc.name, { input: { agentId: row.agentId, id: row.id, note: text } });
  assert.deepEqual(await list(host, as), []);
  assert.deepEqual(await note("one"), { changed: true });
  await drained();
  assert.deepEqual(subscription.events, [{ revision: 0 }]);
  hidden = false;
  assert.deepEqual((await list(host, as)).map(({ agentId, editable, note: text }) => [agentId, editable, text]), [["a1", true, "one"]]);
  assert.deepEqual(await note(""), { changed: true });
  await subscription.pushed(2);
  await drained();
  assert.deepEqual(subscription.events, [{ revision: 0 }, { revision: 1 }]);
  subscription.release();
});

test("a change of a conversation the account may not read is refused like one that does not exist", async (t) => {
  const host = entry(t, { ownConnection: true });
  let hidden = false;
  const as = { permissions: COLLABORATOR, hides: () => hidden };
  const [shown] = await list(host, as);
  const { agentId, id, dueAt } = shown!, pin = { agentId, id, dueAt };
  const stored = () => readFile(join(home, "plugin-data", "usage-auto-resume", "jobs.json"), "utf8");
  const before = await stored();
  hidden = true;
  for (const [name, input] of [
    [setEnabledRpc.name, { ...pin, enabled: false }],
    [rescheduleRpc.name, { ...pin, newDueAt: "2099-01-01T01:00:00.000Z" }],
    [setNoteRpc.name, { agentId, id, note: "hidden" }],
    [resumeNowRpc.name, pin],
  ] as const) {
    for (const input_ of [input, { ...input, agentId: "unknown" }]) {
      await assert.rejects(host.request(name, { ...as, input: input_ }), { message: "USAGE_AUTO_RESUME_ACCESS_DENIED" }, name);
    }
  }
  const all = { enabled: false, jobs: [pin, { ...pin, agentId: "unknown" }] };
  assert.deepEqual(await host.request(setAllEnabledRpc.name, { ...as, input: all }), { changed: 0 });
  assert.equal(await stored(), before);
  hidden = false;
  assert.deepEqual(await host.request(setAllEnabledRpc.name, { ...as, input: all }), { changed: 1 });
  assert.deepEqual(await host.request(setEnabledRpc.name, { ...as, input: { ...pin, enabled: true } }), { changed: true });
});
