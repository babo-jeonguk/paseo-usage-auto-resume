import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentRead } from "../paseo/paseo";
import { isSubagent } from "../paseo/subagent";
import {
  captureLaunch,
  captureTokens,
  withRoute,
  type LaunchContext,
  type LaunchTokens,
  type RouteReading,
} from "./session-launch";
import {
  certain,
  transition,
  unknownSession,
  verifiesRoute,
  type SessionEffect,
  type SessionEvent,
  type SessionState,
} from "./session-state";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { UsageSource } from "../../shared/settings";

const ROUTE_WAIT_MS = 2_000;

/**
 * Must stay synchronous: it is called inside a store change, where an `await` would let the session change between the
 * check and the write.
 */
export type AtWrite = () => boolean;

export interface RouteConflicts {
  list(): Promise<Array<{ agentId: string; provider: string }>>;
  mark(agentId: string, provider: string, current: AtWrite): Promise<void>;
  clear(agentId: string): Promise<void>;
}

export type RouteOpened = (
  agentId: string,
  provider: string,
  launch: LaunchContext,
  current: AtWrite,
) => Promise<unknown>;

type SavedRoute = { provider: string; launch?: LaunchContext };

export interface SessionRoute {
  launch: LaunchContext | undefined;
  tokens: LaunchTokens | undefined;
  /**
   * Must not become part of `launch`, which is saved with the reservation: the route may be unknown only for this
   * check, and a later check may know it.
   */
  uncertain?: true;
}

export interface AssessedRoute extends SessionRoute {
  holds: AtWrite;
}

export interface Observation {
  bindFirst(agent: PaseoAgent | null | undefined): void;
  route(provider: string, saved: SavedRoute | null | undefined): SessionRoute;
  stopped(provider: string, cli: UsageSource | null): Promise<void>;
  noted(): Promise<void>;
  settledRoute(
    provider: string,
    saved: SavedRoute | null | undefined,
    source: UsageSource,
  ): Promise<AssessedRoute>;
  saw(provider: string): boolean;
  current: AtWrite;
  against(agent: PaseoAgent | null | undefined): AtWrite;
  admit(provider: string, read: AgentRead, unreadable: "allow" | "deny"): AtWrite | null;
  beforeEarlyResult(provider: string, read: () => Promise<AgentRead>): Promise<boolean>;
}

export interface SessionFreshness {
  opened(
    request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & {
      reason?: PluginSessionOpenRequest["reason"];
      labels?: PluginSessionOpenRequest["labels"] | null;
    },
    evidence?: Promise<RouteReading>,
  ): Promise<void>;
  awaitsSaved(agentId: string): boolean;
  recalled(saved: SavedRoute & { agentId: string; cli?: UsageSource }): void;
  closed(agentId: string): void;
  forgotten(agentId: string): Promise<void>;
  saveAgain(): Promise<void>;
  begin(agentId: string): Observation;
}

export function eligibleFor(
  agent: PaseoAgent | null | undefined,
  provider: string,
): agent is PaseoAgent {
  return !!agent && !agent.archivedAt && agent.provider === provider;
}

/**
 * A real reopening must replace the whole `Session` object, never change it: a read or a check that began in the old
 * session still holds the old object and must not change the new session's state.
 */
interface Session {
  state: SessionState;
  reading: Promise<unknown>;
}

interface Agent {
  session: Session;
  version: number;
}

async function bounded(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ROUTE_WAIT_MS);
  });
  try {
    await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

const runtimeSessionId = (agent: PaseoAgent | null | undefined): string | null => {
  const id = agent?.runtimeInfo?.sessionId;
  return typeof id === "string" && id.trim() ? id : null;
};

export function createSessionFreshness(
  conflicts?: RouteConflicts,
  routeOpened?: RouteOpened,
): SessionFreshness {
  /** This map holds the values of automation tokens (`tokens`), which must never be saved or logged. */
  const agents = new Map<string, Agent>();
  const newSession = (): Session => ({
    state: { ...unknownSession, restored: !conflicts },
    reading: Promise.resolve(),
  });
  const agentOf = (agentId: string): Agent => {
    const known = agents.get(agentId);
    if (known) return known;
    const agent = { session: newSession(), version: 0 };
    agents.set(agentId, agent);
    return agent;
  };

  const reported = new Set<string>();
  const report = (problem: string, error: unknown) => {
    const text = `${problem}: ${String(error)}`;
    if (reported.has(text)) return;
    reported.add(text);
    console.error(`[usage-auto-resume] ${text}`);
  };
  const unsaved = new Map<string, () => Promise<void>>();
  const store = async (agentId: string, change: () => Promise<void>): Promise<boolean> => {
    try {
      await change();
      if (unsaved.get(agentId) === change) unsaved.delete(agentId);
      return true;
    } catch (error) {
      report("could not save a session's route conflict", error);
      return false;
    }
  };
  const save = async (agentId: string, change: () => Promise<void>): Promise<void> => {
    unsaved.set(agentId, change);
    await store(agentId, change);
  };
  const run = async (agentId: string, effect: SessionEffect, current: AtWrite): Promise<void> => {
    if (effect.kind === "saveRoute") {
      await routeOpened?.(agentId, effect.provider, effect.launch, current).catch((error) =>
        report("could not save a session's route", error),
      );
    } else if (conflicts) {
      await save(agentId, () =>
        effect.kind === "clearConflict"
          ? conflicts.clear(agentId)
          : conflicts.mark(agentId, effect.provider, current),
      );
    }
  };
  const apply = (agentId: string, session: Session, event: SessionEvent): Promise<unknown> => {
    const { state, effects } = transition(session.state, event);
    session.state = state;
    const current = () => agentOf(agentId).session === session;
    return Promise.all(current() ? effects.map((effect) => run(agentId, effect, current)) : []);
  };
  const start = (
    agentId: string,
    event: SessionEvent,
  ): { session: Session; saves: Promise<unknown> } => {
    const session = newSession();
    agentOf(agentId).session = session;
    return { session, saves: apply(agentId, session, event) };
  };

  let saved: ReadonlySet<string> | null = null;
  let loading: Promise<void> | null = null;
  const restore = async (agentId: string, session: Session): Promise<void> => {
    if (!conflicts || session.state.started || session.state.restored) return;
    if (!saved) {
      await (loading ??= conflicts
        .list()
        .then((rows) => {
          saved = new Set(rows.map((row) => row.agentId));
        })
        .catch((error) =>
          report("could not read saved route conflicts; sessions not seen opening wait", error),
        )
        .finally(() => {
          loading = null;
        }));
    }
    if (saved) await apply(agentId, session, { kind: "restored", conflict: saved.has(agentId) });
  };
  let savingAgain = false;

  return {
    async opened(request, evidence) {
      if (request.purpose !== "interactive" || isSubagent(request)) return;
      const { agentId, provider } = request;
      const agent = agentOf(agentId);
      agent.version += 1;
      const launched = {
        provider,
        launch: captureLaunch(request),
        tokens: captureTokens(request),
        reading: !!evidence,
      };
      const refresh = request.reason === "refresh";
      const { session, saves } = refresh
        ? {
            session: agent.session,
            saves: apply(agentId, agent.session, { kind: "refreshed", ...launched }),
          }
        : start(agentId, { kind: "opened", ...launched });
      if (!evidence) return void (await saves);
      let readSaves: Promise<unknown> | undefined;
      const reading = evidence.then((read) => {
        readSaves = apply(
          agentId,
          session,
          refresh
            ? { kind: "refreshRead", provider, launch: launched.launch, read }
            : { kind: "openingRead", read },
        );
      });
      session.reading = Promise.all([session.reading, reading]);
      await reading;
      await Promise.all([saves, readSaves]);
    },
    awaitsSaved: (agentId) => !agentOf(agentId).session.state.started,
    recalled({ agentId, provider, launch, cli }) {
      void apply(agentId, agentOf(agentId).session, { kind: "recalled", provider, launch, cli });
    },
    closed(agentId) {
      agentOf(agentId).version += 1;
    },
    async forgotten(agentId) {
      agentOf(agentId).version += 1;
      await start(agentId, { kind: "forgotten" }).saves;
    },
    async saveAgain() {
      if (savingAgain) return;
      savingAgain = true;
      for (const agentId of [...unsaved.keys()]) {
        const change = unsaved.get(agentId);
        // All agents' conflicts are in one file, so when one save fails the others will most likely fail too.
        if (change && !(await store(agentId, change))) break;
      }
      savingAgain = false;
    },
    begin(agentId) {
      const agent = agentOf(agentId);
      const { session, version } = agent;
      let sessionId: string | null | undefined = undefined;
      let saves: Promise<unknown> = Promise.resolve();
      const current: AtWrite = () => agent.version === version;
      const compatible = (read: PaseoAgent | null | undefined): boolean => {
        const id = runtimeSessionId(read);
        return !sessionId || !id || sessionId === id;
      };
      const against =
        (read: PaseoAgent | null | undefined): AtWrite =>
        () =>
          current() && compatible(read);
      const route = (provider: string, saved: SavedRoute | null | undefined): SessionRoute => {
        const { latest, opening } = session.state;
        if (latest?.provider === provider) {
          return {
            launch:
              opening?.provider === provider
                ? withRoute(latest.launch, opening.launch)
                : latest.launch,
            tokens: latest.tokens,
          };
        }
        return {
          launch: saved?.provider === provider ? saved.launch : undefined,
          tokens: undefined,
        };
      };
      return {
        bindFirst(read) {
          if (sessionId === undefined) sessionId = runtimeSessionId(read);
        },
        route,
        async stopped(provider, cli) {
          const attempted = apply(agentId, session, { kind: "stopped", provider, cli });
          saves = Promise.all([saves, attempted]);
          await attempted;
        },
        async noted() {
          await saves;
        },
        async settledRoute(provider, saved, source) {
          if (verifiesRoute(source))
            await bounded(Promise.all([restore(agentId, session), session.reading]));
          const found = route(provider, saved);
          const undoubted = () => certain(session.state, provider, found.launch, source);
          const assessed = undoubted();
          return {
            ...found,
            ...(assessed ? {} : { uncertain: true as const }),
            holds: () => assessed && current() && undoubted(),
          };
        },
        saw(provider) {
          const { latest, opening } = session.state;
          return !!opening?.seen && opening.provider === provider && latest?.provider === provider;
        },
        current,
        against,
        admit(provider, read, unreadable) {
          const { agent } = read;
          if (!against(agent)()) return null;
          if (read.kind === "unreadable") return unreadable === "allow" ? against(agent) : null;
          if (!eligibleFor(agent, provider)) return null;
          return against(agent);
        },
        async beforeEarlyResult(provider, read) {
          if (!current()) return false;
          if (!sessionId) return true;
          const result = await read();
          return (
            current() &&
            result.kind !== "unreadable" &&
            eligibleFor(result.agent, provider) &&
            compatible(result.agent)
          );
        },
      };
    },
  };
}
