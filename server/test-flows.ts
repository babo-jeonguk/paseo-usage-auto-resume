import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookEvents } from "@getpaseo/plugin/server";
import {
  DEFAULT_PROVIDER_SETTINGS,
  DEFAULT_RESUME_SETTINGS,
  type ProviderSettings,
  type ResumeSettings,
} from "../shared/settings";
import type { AccountRequest } from "./accounts/account-request";
import { createHistoryStore } from "./reservations/history";
import { callerPaseo } from "./paseo/access";
import { createPaseoBinder } from "./paseo/paseo-adapter";
import type { ResumeJob } from "./reservations/reservation-row";
import { createResumer } from "./resumer";
import { createJobStore } from "./reservations/store";
import { createSubscriptionReader } from "./accounts/subscription";
import { rawPaseo } from "./paseo/test-paseo";

export const NOW = new Date("2026-10-06T03:00:00.000Z");
export const PROMPTED = "2026-10-06T02:00:00.000Z",
  STOPPED = "2026-10-06T02:30:00.000Z";

export interface World {
  agents: Record<string, Record<string, unknown>>;
  timelines: Record<string, AgentTimelineItem[]>;
  providers: Record<string, Record<string, unknown>>;
  settings: ProviderSettings | null;
  resume: ResumeSettings;
  codexConfig: Record<string, unknown>;
  codexAnswers: boolean;
  usage: () => unknown;
  send: () => unknown;
  during: (step: string) => unknown;
}

export async function world(t: TestContext, given: Partial<World> & { rows?: ResumeJob[] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "usage-auto-resume-flows-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const said: string[] = [],
    errors: string[] = [];
  t.mock.method(console, "log", (line: string) => {
    said.push(line);
  });
  t.mock.method(console, "error", (...line: unknown[]) => {
    errors.push(line.join(" "));
  });
  const now: World = {
    agents: { a1: { provider: "codex" } },
    timelines: {},
    providers: {},
    settings: DEFAULT_PROVIDER_SETTINGS,
    resume: DEFAULT_RESUME_SETTINGS,
    codexConfig: { model_provider: "openai" },
    codexAnswers: false,
    usage: () => ({}),
    send: () => undefined,
    during: () => {},
    ...given,
  };
  const trace: string[] = [];
  const step = async (name: string) => {
    trace.push(name);
    await now.during(name);
  };
  const snapshot = (id: string) => ({
    id,
    status: "idle",
    title: null,
    workspaceId: "w1",
    updatedAt: STOPPED,
    lastUserMessageAt: PROMPTED,
    activeTurn: null,
    pendingPermissions: [],
    attentionReason: null,
    archivedAt: null,
    labels: {},
    ...now.agents[id],
  });
  const bind = createPaseoBinder();
  const connection = (
    name: string,
    access: {
      permissions: readonly string[];
      refuses(request: string): boolean;
      answers?(): Promise<void>;
    } = { permissions: [], refuses: () => false },
  ) =>
    rawPaseo(
      {
        list: () => ({
          entries: Object.keys(now.agents).map((id) => ({ agent: snapshot(id), project: null })),
        }),
        agent: (id) =>
          now.agents[id as string] ? { agent: snapshot(id as string), project: null } : null,
        tail: (id) => ({
          error: null,
          entries: (now.timelines[id as string] ?? []).map((item, seqStart) => ({
            item,
            seqStart,
            timestamp: PROMPTED,
          })),
        }),
        workspace: () => {
          throw new Error("workspace is busy");
        },
        send: () => now.send(),
        config: () => ({ config: { providers: now.providers } }),
        providers: () => ({ entries: [] }),
        access: async () => {
          await access.answers?.();
          return { currentAccount: { permissions: access.permissions } };
        },
      },
      (request, args) => {
        trace.push(
          [
            name + request,
            ...(request.startsWith("send ") ? args.slice(1) : args).map((arg) =>
              JSON.stringify(arg),
            ),
          ].join(" "),
        );
        if (access.refuses(request))
          throw Object.assign(new Error("out of scope"), {
            code: "access_denied",
            requestId: "r",
            userMessage: "out of scope",
          });
      },
    );
  const host = (name = "") => bind(connection(name));
  /** A request of an account that may change conversations, until `refuses` says otherwise. `answers` runs before it learns its permissions. */
  const caller = (
    name: string,
    refuses: (request: string) => boolean = () => false,
    answers?: () => Promise<void>,
    elapsed?: () => number,
  ) => {
    const permissions = ["workspace.read", "workspace.write"];
    return callerPaseo(
      bind,
      { paseo: connection(name, { permissions, refuses, answers }), account: { permissions } },
      host("plugin "),
      elapsed,
    );
  };
  const files = createJobStore(join(dir, "jobs.json"));
  const save = async (rows: ResumeJob[] = []) => {
    for (const row of rows) await files.update(row.agentId, () => row);
  };
  await save(given.rows);
  const asked: AccountRequest[] = [];
  const launched: Array<{ cwd: string; env: NodeJS.ProcessEnv }> = [];
  const read = createSubscriptionReader({
    codex: async (_command, _args, options) => {
      launched.push(options);
      await step("account");
      if (!now.codexAnswers) throw new Error("not signed in");
      return { account: {}, config: { config: now.codexConfig }, authStatus: {} };
    },
    run: async () => {
      await step("account");
      throw new Error("not signed in");
    },
    fetch: async (url) => {
      await step(`usage ${String(url)}`);
      return new Response(JSON.stringify(now.usage()));
    },
  });
  const history = createHistoryStore({
    path: join(dir, "history.json"),
    now: () => NOW,
    onChange: () => {
      trace.push("history");
    },
  });
  const resumer = createResumer({
    now: () => NOW,
    random: () => 0.5,
    history,
    store: {
      ...files,
      list: async () => {
        const listed = await files.list();
        await step("rows");
        return listed;
      },
      update: async (agentId, change) => {
        await step(`write ${agentId}`);
        return files.update(agentId, change);
      },
    },
    readSettings: async () => {
      await step("settings");
      return now.settings;
    },
    readResumeSettings: async () => {
      await step("resume settings");
      return now.resume;
    },
    readSubscription: (request) => {
      asked.push(request);
      return read(request);
    },
    readCodexConfig: async () => {
      await step("codex config");
      return { config: now.codexConfig };
    },
  });
  return {
    now,
    trace,
    said,
    errors,
    asked,
    launched,
    snapshot,
    resumer,
    host,
    caller,
    save,
    rows: () => files.list(),
    clear: () => {
      trace.length = 0;
    },
    results: async () =>
      (await history.list()).map((entry) =>
        [entry.outcome, entry.reason].filter(Boolean).join("/"),
      ),
  };
}
export type Flow = Awaited<ReturnType<typeof world>>;

export const ended = (
  id: string,
  provider: string,
  outcome: PluginHookEvents["agent.turn.after"]["outcome"],
) =>
  ({
    agent: {
      id,
      workspaceId: "w1",
      parentAgentId: null,
      provider,
      cwd: "/repo",
      title: null,
      metadata: {},
      background: false,
    },
    turnId: null,
    outcome,
  }) as unknown as PluginHookEvents["agent.turn.after"];
export const failed = (message: string) => ({ kind: "failed", error: { message } }) as const;
