import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentRead } from "../paseo/paseo";
import { isSubagent } from "../paseo/subagent";
import { captureLaunch, captureTokens, withRoute, type LaunchContext, type LaunchTokens } from "./session-launch";
import { certain, transition, unknownSession, verifiesRoute, type SessionEffect, type SessionEvent, type SessionState } from "./session-state";
import type { PaseoAgent } from "../paseo/paseo-types";
import type { UsageSource } from "../../shared/settings";

const ROUTE_WAIT_MS = 2_000;

/** Synchronous, so that it can be read at the point of use, inside a serialized mutation. */
export type AtWrite = () => boolean;

/** Kept over a restart. Any call can fail. */
export interface RouteConflicts {
  list(): Promise<Array<{ agentId: string; provider: string }>>;
  /** Saved only if `current` still holds when it is written. */
  mark(agentId: string, provider: string, current: AtWrite): Promise<void>;
  clear(agentId: string): Promise<void>;
}

/** Takes what a real opening read of its route, for what was saved of the session before it. */
export type RouteOpened = (agentId: string, provider: string, launch: LaunchContext, current: AtWrite) => Promise<unknown>;

type SavedRoute = { provider: string; launch?: LaunchContext };

export interface SessionRoute {
  launch: LaunchContext | undefined;
  tokens: LaunchTokens | undefined;
  /**
   * This check cannot know which route the session runs on. Not a part of `launch`, which is saved: the next check may
   * know.
   */
  uncertain?: true;
}

export interface AssessedRoute extends SessionRoute {
  /**
   * Whether the operation is current and nothing seen since leaves the route in doubt. A conflict
   * revokes it at once, before any save, while the stop that revealed it may still be planned.
   */
  holds: AtWrite;
}

export interface Observation {
  bindFirst(agent: PaseoAgent | null | undefined): void;
  route(provider: string, saved: SavedRoute | null | undefined): SessionRoute;
  /**
   * `cli` is null when the provider no longer names one. It counts for the session the operation began in, even for a
   * stale operation, and never for a session opened since.
   * Settles, never rejecting, once saving a conflict it revealed was attempted; `saveAgain` retries a failed save.
   */
  stopped(provider: string, cli: UsageSource | null): Promise<void>;
  /** Settles, never rejecting, once the saves of all `stopped` calls so far were attempted. */
  noted(): Promise<void>;
  /**
   * `route`, once what is still being read of the session is in or a bounded wait is over. Uncertain only for a
   * `source` whose routes are verified.
   */
  settledRoute(provider: string, saved: SavedRoute | null | undefined, source: UsageSource): Promise<AssessedRoute>;
  saw(provider: string): boolean;
  /**
   * Whether the agent's session has not been opened, refreshed, closed or forgotten since the
   * observation began. Only this lets an operation write or send; its evidence outlives it.
   */
  current: AtWrite;
  /** Whether the observation is still current and `agent` shows no other runtime session ID than the observed one. */
  against(agent: PaseoAgent | null | undefined): AtWrite;
  /** Null when the read may not authorize the operation. The guard is to be read again inside the mutation. */
  admit(provider: string, read: AgentRead, unreadable: "allow" | "deny"): AtWrite | null;
  beforeEarlyResult(provider: string, read: () => Promise<AgentRead>): Promise<boolean>;
}

export interface SessionFreshness {
  /**
   * Counts at once, only for an interactive session that is not a subagent's. A refresh keeps what the running session
   * opened on and only compares its `route` and `cli` with that. If either rejects, both are unknown, a conflict for a
   * refresh. Settles, never rejecting, once saving what they changed was attempted. A failed save is retried.
   */
  opened(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { reason?: PluginSessionOpenRequest["reason"]; labels?: PluginSessionOpenRequest["labels"] | null }, route?: Promise<string | undefined>, cli?: Promise<UsageSource | undefined>): Promise<void>;
  /** Whether what was saved before this start still counts: not once the agent was really opened or forgotten here. */
  awaitsSaved(agentId: string): boolean;
  /** Counts only for a session not seen opening here. */
  recalled(saved: SavedRoute & { agentId: string; cli?: UsageSource }): void;
  closed(agentId: string): void;
  /** Invalidates in-flight session observations and drops the captured launch for a fresh start; settles once saving that was attempted. */
  forgotten(agentId: string): Promise<void>;
  /** Never rejects. */
  saveAgain(): Promise<void>;
  begin(agentId: string): Observation;
}

export function eligibleFor(agent: PaseoAgent | null | undefined, provider: string): agent is PaseoAgent {
  return !!agent && !agent.archivedAt && agent.provider === provider;
}

/**
 * Replaced only by a real opening or a forget. An operation or a reading keeps the one it began in, so what it learns
 * late never changes a newer session.
 */
interface Session {
  state: SessionState;
  /** Settles, never rejecting, once every reading so far is in `state`. */
  reading: Promise<unknown>;
}

interface Agent {
  session: Session;
  /** Advanced by every open, refresh, close and forget, which end the operations begun before. */
  version: number;
}

async function bounded(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, ROUTE_WAIT_MS); });
  try { await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

const runtimeSessionId = (agent: PaseoAgent | null | undefined): string | null => {
  const id = agent?.runtimeInfo?.sessionId;
  return typeof id === "string" && id.trim() ? id : null;
};

export function createSessionFreshness(conflicts?: RouteConflicts, routeOpened?: RouteOpened): SessionFreshness {
  /** Launches hold automation token values, which stay in this map and are never saved or logged. */
  const agents = new Map<string, Agent>();
  // Without a file there is nothing to restore.
  const newSession = (): Session => ({ state: { ...unknownSession, restored: !conflicts }, reading: Promise.resolve() });
  const agentOf = (agentId: string): Agent => {
    const known = agents.get(agentId);
    if (known) return known;
    const agent = { session: newSession(), version: 0 };
    agents.set(agentId, agent);
    return agent;
  };

  // A failure lasts until its file is mended, so each is reported once.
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
  /** A write still queued when a newer session begins changes nothing. */
  const run = async (agentId: string, effect: SessionEffect, current: AtWrite): Promise<void> => {
    if (effect.kind === "saveRoute") {
      await routeOpened?.(agentId, effect.provider, effect.launch, current).catch((error) => report("could not save a session's route", error));
    } else if (conflicts) {
      await save(agentId, () => effect.kind === "clearConflict" ? conflicts.clear(agentId) : conflicts.mark(agentId, effect.provider, current));
    }
  };
  /** Only the agent's current session saves what changed. Settles, never rejecting, once those saves were attempted. */
  const apply = (agentId: string, session: Session, event: SessionEvent): Promise<unknown> => {
    const { state, effects } = transition(session.state, event);
    session.state = state;
    const current = () => agentOf(agentId).session === session;
    return Promise.all(current() ? effects.map((effect) => run(agentId, effect, current)) : []);
  };
  const start = (agentId: string, event: SessionEvent): { session: Session; saves: Promise<unknown> } => {
    const session = newSession();
    agentOf(agentId).session = session;
    return { session, saves: apply(agentId, session, event) };
  };

  /** The agents with a conflict saved before this start; null until they could be read. */
  let saved: ReadonlySet<string> | null = null;
  let loading: Promise<void> | null = null;
  const restore = async (agentId: string, session: Session): Promise<void> => {
    if (!conflicts || session.state.started || session.state.restored) return;
    if (!saved) {
      await (loading ??= conflicts.list()
        .then((rows) => { saved = new Set(rows.map((row) => row.agentId)); })
        .catch((error) => report("could not read saved route conflicts; sessions not seen opening wait", error))
        .finally(() => { loading = null; }));
    }
    if (saved) await apply(agentId, session, { kind: "restored", conflict: saved.has(agentId) });
  };
  let savingAgain = false;

  return {
    async opened(request, route, cli) {
      // A subagent's session belongs to its parent; nothing here is resumed on its own.
      if (request.purpose !== "interactive" || isSubagent(request)) return;
      const { agentId, provider } = request;
      const agent = agentOf(agentId);
      agent.version += 1;
      const launched = { provider, launch: captureLaunch(request), tokens: captureTokens(request), reading: !!route };
      const refresh = request.reason === "refresh";
      const { session, saves } = refresh
        ? { session: agent.session, saves: apply(agentId, agent.session, { kind: "refreshed", ...launched }) }
        : start(agentId, { kind: "opened", ...launched });
      if (!route) return void await saves;
      let readSaves: Promise<unknown> | undefined;
      const reading = Promise.all([route, cli]).then(([route, cli]) => ({ route, cli }), () => null).then((read) => {
        readSaves = apply(agentId, session, refresh ? { kind: "refreshRead", provider, launch: launched.launch, read } : { kind: "openingRead", read });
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
        // They share one file, so the rest would fail too.
        if (change && !(await store(agentId, change))) break;
      }
      savingAgain = false;
    },
    begin(agentId) {
      const agent = agentOf(agentId);
      const { session, version } = agent;
      /** Undefined until the first agent read binds it; null when that read had no ID. */
      let sessionId: string | null | undefined = undefined;
      let saves: Promise<unknown> = Promise.resolve();
      const current: AtWrite = () => agent.version === version;
      const compatible = (read: PaseoAgent | null | undefined): boolean => {
        const id = runtimeSessionId(read);
        return !sessionId || !id || sessionId === id;
      };
      const against = (read: PaseoAgent | null | undefined): AtWrite => () => current() && compatible(read);
      const route = (provider: string, saved: SavedRoute | null | undefined): SessionRoute => {
        const { latest, opening } = session.state;
        if (latest?.provider === provider) {
          return { launch: opening?.provider === provider ? withRoute(latest.launch, opening.launch) : latest.launch, tokens: latest.tokens };
        }
        return { launch: saved?.provider === provider ? saved.launch : undefined, tokens: undefined };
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
          if (verifiesRoute(source)) await bounded(Promise.all([restore(agentId, session), session.reading]));
          const found = route(provider, saved);
          const undoubted = () => certain(session.state, provider, found.launch, source);
          const assessed = undoubted();
          return { ...found, ...(assessed ? {} : { uncertain: true as const }), holds: () => assessed && current() && undoubted() };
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
          return current() && result.kind !== "unreadable" &&
            eligibleFor(result.agent, provider) && compatible(result.agent);
        },
      };
    },
  };
}
