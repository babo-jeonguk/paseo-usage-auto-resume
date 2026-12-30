import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { RawPaseo } from "./server/paseo/paseo-adapter";
import { rawPaseo } from "./server/paseo/test-paseo";
import {
  DEFAULT_PROVIDER_SETTINGS,
  DEFAULT_RESUME_SETTINGS,
  providerSettings,
} from "./shared/settings";
import {
  changesSubscription,
  discoverGatewayRpc,
  dismissRpc,
  listHistoryRpc,
  listProvidersRpc,
  listScheduledRpc,
  rescheduleRpc,
  resumeNowRpc,
  setAllEnabledRpc,
  setEnabledRpc,
  setNoteRpc,
  type HistoryRow,
  type ScheduledJob,
} from "./shared/rpc";
import { changes } from "./tests/support/changes";
import { settleable } from "./tests/support/gate";
import { idle, runCase, runChild, type Cleanup } from "./tests/support/idle-child";

let contribute: typeof import("./index.server").default;
const row = {
  id: "connection-row",
  agentId: "a1",
  provider: "codex",
  resetAt: null,
  dueAt: "2099-01-01T00:00:00.000Z",
  baseline: null,
  stoppedAt: "2026-01-01T00:00:00.000Z",
  attempts: 0,
  retries: 0,
  state: "pending",
  enabled: true,
  background: false,
};

const absent = { agentId: "absent", id: "absent", dueAt: row.dueAt };
const REQUESTS: Record<string, object> = {
  [changesSubscription.name]: {},
  [listScheduledRpc.name]: {},
  [listHistoryRpc.name]: {},
  [listProvidersRpc.name]: {},
  [discoverGatewayRpc.name]: { id: "codex", cli: "codex" },
  [setEnabledRpc.name]: { ...absent, enabled: true },
  [dismissRpc.name]: absent,
  [setAllEnabledRpc.name]: { enabled: true, jobs: [absent] },
  [rescheduleRpc.name]: { ...absent, newDueAt: row.dueAt },
  [setNoteRpc.name]: { ...absent, note: "" },
  [resumeNowRpc.name]: absent,
};

/** Seeds a home of its own and only then loads the contribution, which reads its files from there. */
async function seedHome(cleanup: Cleanup): Promise<string> {
  const previousHome = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "uar-connections-"));
  cleanup(async () => {
    if (previousHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  process.env.PASEO_HOME = home;
  const data = join(home, "plugin-data", "usage-auto-resume");
  await mkdir(data, { recursive: true });
  await writeFile(join(data, "jobs.json"), JSON.stringify({ version: 1, jobs: [row] }));
  await writeFile(
    join(data, "history.json"),
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: "result",
          at: new Date().toISOString(),
          agentId: row.agentId,
          provider: row.provider,
          outcome: "continued",
          title: null,
        },
      ],
    }),
  );
  ({ default: contribute } = await import("./index.server"));
  return home;
}

const READER = ["workspace.read"],
  COLLABORATOR = [...READER, "workspace.write", "daemon.read"],
  OWNER = [...COLLABORATOR, "daemon.manage"];
type Caller = { permissions?: readonly string[]; hides?: () => boolean; input?: object };
type Event = { revision: number };
type Request = (
  input: object,
  context: {
    paseo: RawPaseo;
    account?: { permissions: readonly string[] };
    push: (event: Event) => Promise<void>;
    signal: AbortSignal;
  },
) => unknown;
const refusal = () =>
  Object.assign(new Error("refused"), {
    code: "access_denied",
    requestId: "r",
    userMessage: "refused",
  });
const ready = <T>(values: T) => ({ status: "ready" as const, revision: "1", values });

function observed() {
  const seen: string[] = [],
    heard = changes();
  return {
    add: (who: string) => {
      seen.push(who);
      heard.changed();
    },
    next: async () => {
      await heard.until(() => seen.length > 0);
      return seen.shift();
    },
  };
}

// COMPAT(serverPaseo): added in v0.23.0, remove `ownConnection` once floor >= v0.23.0 and keep its true branches.
function entry(cleanup: Cleanup, { ownConnection }: { ownConnection: boolean }) {
  let values = { ...DEFAULT_PROVIDER_SETTINGS, resumeBackground: false };
  let changed!: (current: ReturnType<typeof ready<typeof values>>) => void;
  const requests = new Map<string, { permissions?: readonly string[]; handler: Request }>();
  const scans = observed(),
    backgroundReads = observed();
  const agent = (id: string, title: string, background: boolean) => ({
    id,
    provider: "claude",
    title,
    status: "idle",
    background,
    workspaceId: null,
    archivedAt: null,
    lastUserMessageAt: null,
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    labels: {},
    updatedAt: new Date().toISOString(),
  });
  const connection = (
    name: string,
    {
      permissions = OWNER,
      hides = () => false,
      onRefused,
    }: Caller & { onRefused?: (id: string) => void } = {},
    ended = () => false,
  ) =>
    rawPaseo(
      {
        access: () => ({ currentAccount: { permissions } }),
        config: () => ({ config: { providers: {} } }),
        list: () => {
          scans.add(name);
          return { entries: [{ agent: agent("background", "Background", true) }] };
        },
        providers: () => ({ entries: [{ provider: "codex" }] }),
        agent: (id) => {
          if (hides() && id === row.agentId) {
            onRefused?.(id);
            throw refusal();
          }
          if (id === "unknown") return null;
          return { agent: agent(String(id), name, false), project: null };
        },
        // A scan reads a background agent's timeline only while background agents are resumed.
        tail: () => {
          backgroundReads.add(name);
          return { entries: [], error: null };
        },
      },
      () => {
        if (ended()) {
          backgroundReads.add("ended caller");
          throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
        }
      },
    );
  const own = connection(ownConnection ? "plugin" : "shared");
  const server = {
    ...(ownConnection ? { paseo: own } : {}),
    registerSettings: (schema: unknown) =>
      schema === providerSettings
        ? {
            read: async () => ready(values),
            subscribe: (listener: typeof changed) => {
              changed = listener;
              return () => {};
            },
          }
        : { read: async () => ready(DEFAULT_RESUME_SETTINGS), subscribe: () => () => {} },
    handle: (
      { name, permissions }: { name: string; permissions?: readonly string[] },
      handler: Request,
    ) => {
      requests.set(name, { permissions, handler });
    },
    addHook: () => () => {},
  };
  cleanup(contribute(server as unknown as PluginServerContext));
  /** Admits as Paseo does: any declared permission, or managing the host where none is declared. */
  function open(
    name: string,
    as: Caller & { onRefused?: (id: string) => void },
    push: (event: Event) => Promise<void> = async () => {},
  ) {
    const { permissions: declared = ["daemon.manage"], handler } = requests.get(name)!;
    const account = { permissions: as.permissions ?? OWNER };
    const released = new AbortController();
    let ended = false;
    const run = async () => {
      if (ownConnection && !declared.some((permission) => account.permissions.includes(permission)))
        throw refusal();
      try {
        return await handler(as.input ?? REQUESTS[name]!, {
          paseo: ownConnection ? connection("caller", as, () => ended) : own,
          ...(ownConnection ? { account } : {}),
          push,
          signal: released.signal,
        });
      } finally {
        ended = true;
      }
    };
    return { answer: run(), release: () => released.abort() };
  }
  return {
    requestNames: () => [...requests.keys()],
    declared: () =>
      Object.fromEntries([...requests].map(([name, { permissions }]) => [name, permissions])),
    scannedOver: scans.next,
    backgroundReadOver: backgroundReads.next,
    request: async (name: string, as: Caller = {}) => {
      const { answer, release } = open(name, as);
      release();
      return answer;
    },
    subscribe: (as: Caller) => {
      const events: Event[] = [],
        heard = changes(),
        refusedRead = settleable<string>();
      const { answer, release } = open(
        changesSubscription.name,
        { ...as, onRefused: refusedRead.resolve },
        async (event) => {
          events.push(event);
          heard.changed();
        },
      );
      let pending = true;
      const ended = () => {
        pending = false;
      };
      answer.then(ended, ended);
      return {
        events,
        answer,
        release,
        refused: refusedRead.promise,
        pending: () => pending,
        pushed: (count: number) => heard.until(() => events.length >= count),
      };
    },
    includeBackground: () => {
      values = { ...values, resumeBackground: true };
      changed(ready(values));
    },
  };
}

const list = async (host: ReturnType<typeof entry>, as: Caller) =>
  ((await host.request(listScheduledRpc.name, as)) as { jobs: ScheduledJob[] }).jobs;

/** The contribution installs one interval, which would keep this process from ever running out of work. */
function withoutTick<T>(start: () => T): T {
  const install = globalThis.setInterval;
  const ticks: NodeJS.Timeout[] = [];
  globalThis.setInterval = ((...args: Parameters<typeof install>) => {
    const tick = install(...args);
    ticks.push(tick);
    return tick;
  }) as typeof setInterval;
  let started: T;
  try {
    started = start();
  } finally {
    globalThis.setInterval = install;
    for (const tick of ticks) clearInterval(tick);
  }
  assert.equal(ticks.length, 1);
  return started;
}

async function readableChanges(cleanup: Cleanup): Promise<void> {
  await seedHome(cleanup);
  const host = withoutTick(() => entry(cleanup, { ownConnection: true }));
  let hidden = true;
  const as = { permissions: COLLABORATOR, hides: () => hidden };
  const note = (text: string) =>
    host.request(setNoteRpc.name, { input: { agentId: row.agentId, id: row.id, note: text } });
  const subscription = host.subscribe(as);
  await subscription.pushed(1);
  assert.deepEqual(subscription.events, [{ revision: 0 }]);
  assert.deepEqual(await list(host, as), []);
  assert.deepEqual(await note("one"), { changed: true });
  assert.equal(await subscription.refused, "a1");
  await idle();
  assert.deepEqual(subscription.events, [{ revision: 0 }]);
  hidden = false;
  assert.deepEqual(
    (await list(host, as)).map(({ agentId, editable, note: text }) => [agentId, editable, text]),
    [["a1", true, "one"]],
  );
  assert.deepEqual(await note(""), { changed: true });
  await subscription.pushed(2);
  await idle();
  assert.deepEqual(subscription.events, [{ revision: 0 }, { revision: 1 }]);
  assert.equal(subscription.pending(), true);
  subscription.release();
  assert.equal(await subscription.answer, undefined);
}

const refused = (run: Promise<unknown>) =>
  assert.rejects(
    run,
    (error) => error instanceof Error && "code" in error && error.code === "access_denied",
  );

if (!runChild({ readableChanges })) {
  let home: string,
    removeHome: () => unknown = () => {};
  before(async () => {
    home = await seedHome((run) => {
      removeHome = run;
    });
  });
  after(() => removeHome());

  const entryForTest = (t: TestContext, options: Parameters<typeof entry>[1]) =>
    entry((run) => {
      t.after(run);
    }, options);

  test(
    "startup reads the plugin's scan candidates before a hook or request",
    { timeout: 5000 },
    async (t) => {
      assert.equal(await entryForTest(t, { ownConnection: true }).scannedOver(), "plugin");
    },
  );

  test("a request reads over the connection it came with", { timeout: 5000 }, async (t) => {
    const { jobs } = (await entryForTest(t, { ownConnection: true }).request(
      listScheduledRpc.name,
    )) as { jobs: ScheduledJob[] };
    assert.equal(jobs.find((job) => job.id === row.id)?.title, "caller");
  });

  test("every request the plugin answers is checked for the connection it leaves behind", (t) => {
    assert.deepEqual(
      entryForTest(t, { ownConnection: true }).requestNames().sort(),
      Object.keys(REQUESTS).sort(),
    );
  });

  for (const name of Object.keys(REQUESTS)) {
    test(
      `after ${name} ends, background work still uses the plugin's connection`,
      { timeout: 5000 },
      async (t) => {
        const host = entryForTest(t, { ownConnection: true });
        // Startup has sampled resumeBackground=false by the time it lists candidates.
        await host.scannedOver();
        await host.request(name);
        host.includeBackground();
        assert.equal(await host.backgroundReadOver(), "plugin");
      },
    );

    // COMPAT(serverPaseo): added in v0.23.0, remove this case once floor >= v0.23.0.
    test(
      `on a host that gives the plugin no connection, ${name} supplies the one background work uses`,
      { timeout: 5000 },
      async (t) => {
        const host = entryForTest(t, { ownConnection: false });
        await host.request(name);
        assert.equal(await host.scannedOver(), "shared");
        host.includeBackground();
        assert.equal(await host.backgroundReadOver(), "shared");
      },
    );
  }

  test("reading and changing reservations is open to the accounts that may read and change conversations, and nothing else is", (t) => {
    const read = ["workspace.read"],
      write = ["workspace.write"];
    assert.deepEqual(entryForTest(t, { ownConnection: true }).declared(), {
      [changesSubscription.name]: read,
      [listScheduledRpc.name]: read,
      [listHistoryRpc.name]: read,
      [listProvidersRpc.name]: undefined,
      [discoverGatewayRpc.name]: undefined,
      [setEnabledRpc.name]: write,
      [dismissRpc.name]: write,
      [setAllEnabledRpc.name]: write,
      [rescheduleRpc.name]: write,
      [setNoteRpc.name]: write,
      [resumeNowRpc.name]: write,
    });
  });

  // COMPAT(serverPaseo): added in v0.23.0, remove this case once floor >= v0.23.0.
  test("a host that gives the plugin no connection is asked for no permission", (t) => {
    assert.deepEqual(
      Object.values(entryForTest(t, { ownConnection: false }).declared()).filter(Boolean),
      [],
    );
  });

  test("a reader sees the reservations and may do nothing else", async (t) => {
    const host = entryForTest(t, { ownConnection: true }),
      as = { permissions: READER };
    assert.deepEqual(
      (await list(host, as)).map(({ agentId, editable }) => [agentId, editable]),
      [["a1", false]],
    );
    const { entries } = (await host.request(listHistoryRpc.name, as)) as { entries: HistoryRow[] };
    assert.deepEqual(
      entries.map(({ id, agentId }) => [id, agentId]),
      [["result", "a1"]],
    );
    for (const { name } of [
      setEnabledRpc,
      dismissRpc,
      setAllEnabledRpc,
      rescheduleRpc,
      setNoteRpc,
      resumeNowRpc,
      listProvidersRpc,
      discoverGatewayRpc,
    ]) {
      await refused(host.request(name, as));
    }
  });

  test("an account is shown only what it may read, and hears of no other change", () =>
    runCase(import.meta.url, "readableChanges"));

  test("a change of a conversation the account may not read is refused like one that does not exist", async (t) => {
    const host = entryForTest(t, { ownConnection: true });
    let hidden = false;
    const as = { permissions: COLLABORATOR, hides: () => hidden };
    const [shown] = await list(host, as);
    const { agentId, id, dueAt } = shown!,
      pin = { agentId, id, dueAt };
    const stored = () =>
      readFile(join(home, "plugin-data", "usage-auto-resume", "jobs.json"), "utf8");
    const before = await stored();
    hidden = true;
    for (const [name, input] of [
      [setEnabledRpc.name, { ...pin, enabled: false }],
      [dismissRpc.name, pin],
      [rescheduleRpc.name, { ...pin, newDueAt: "2099-01-01T01:00:00.000Z" }],
      [setNoteRpc.name, { agentId, id, note: "hidden" }],
      [resumeNowRpc.name, pin],
    ] as const) {
      for (const input_ of [input, { ...input, agentId: "unknown" }]) {
        await assert.rejects(
          host.request(name, { ...as, input: input_ }),
          { message: "USAGE_AUTO_RESUME_ACCESS_DENIED" },
          name,
        );
      }
    }
    const all = { enabled: false, jobs: [pin, { ...pin, agentId: "unknown" }] };
    assert.deepEqual(await host.request(setAllEnabledRpc.name, { ...as, input: all }), {
      changed: 0,
    });
    assert.equal(await stored(), before);
    hidden = false;
    assert.deepEqual(await host.request(setAllEnabledRpc.name, { ...as, input: all }), {
      changed: 1,
    });
    assert.deepEqual(
      await host.request(setEnabledRpc.name, { ...as, input: { ...pin, enabled: true } }),
      { changed: true },
    );
  });
}
