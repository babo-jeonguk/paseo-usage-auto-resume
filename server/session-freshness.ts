import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { agentOrNull, type AgentRead } from "./resume-reads";
import type { ResumeJob } from "./store";
import { isSubagent } from "./subagent";
import { agrees, captureLaunch, captureTokens, carried, gatewayRoute, routed, uncertain, type LaunchContext, type LaunchTokens } from "./session-launch";
import type { PaseoAgent } from "./paseo-types";
import type { UsageSource } from "../shared/settings";

/** The most an operation waits, in all, for the route readings of its session. */
const ROUTE_WAIT_MS = 2_000;

/** A synchronous guard evaluated at the point of use, safe to pass into a serialized mutation. */
export type AtWrite = () => boolean;

/** Remembers, over a restart, the agents whose session's route became uncertain. Any call can fail. */
export interface RouteConflicts {
  list(): Promise<Array<{ agentId: string; provider: string }>>;
  /** Saved only if `current` still holds when it is written. */
  mark(agentId: string, provider: string, current: AtWrite): Promise<void>;
  clear(agentId: string): Promise<void>;
}

/** The session a check of an account reads for. */
export interface SessionRoute {
  launch: LaunchContext | undefined;
  tokens: LaunchTokens | undefined;
  /**
   * The conflicts saved before a restart cannot be read, so the check must take the route as
   * uncertain. It is kept out of `launch`, which is saved, because the next attempt may read them.
   */
  unread?: true;
}

/** What one operation observed of an agent's session, captured when the operation began. */
export interface Observation {
  /** Binds the runtime session ID of the first readable agent read, once; the first read fixes it. */
  bindFirst(agent: PaseoAgent | null | undefined): void;
  /**
   * The session the agent opened on `provider` at the observation, else the context its reservation
   * for that provider saved. A session or reservation of another provider is never used: Paseo
   * 0.19 switches a conversation's provider under the same agent, and two profiles of one CLI keep
   * their accounts in different places.
   */
  route(provider: string, saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined): SessionRoute;
  /**
   * `route` once the session's own readings are in. One still out after a bounded wait leaves the
   * route uncertain for this operation. For a Claude or Codex session not seen opening here, the
   * conflicts saved before a restart are read first, again if that failed before. The session can
   * change meanwhile, so recheck a guard after it.
   */
  settledRoute(provider: string, saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined, source: UsageSource): Promise<SessionRoute>;
  /** Whether this plugin saw the session the agent opened on `provider`, rather than one a reservation saved. */
  saw(provider: string): boolean;
  /** Whether the agent's session has not been opened, closed or forgotten since the observation began. */
  current: AtWrite;
  /** Whether the observation is still current and `agent` has the observed runtime session ID. */
  against(agent: PaseoAgent | null | undefined): AtWrite;
  /**
   * Whether a read of `provider` may authorize the operation, or null when it may not. The returned
   * guard rechecks the epoch and the read agent's session inside the mutation.
   */
  admit(provider: string, read: AgentRead, unreadable: "allow" | "deny"): AtWrite | null;
  /**
   * Whether an early result still holds when a runtime session ID was observed. A stale or unbound
   * observation answers without reading; otherwise the agent is read once and must still be
   * current, readable, eligible and session-compatible.
   */
  beforeEarlyResult(provider: string, read: () => Promise<AgentRead>): Promise<boolean>;
}

/** Each agent's session epochs and captured launches, and the operations that observe them. */
export interface SessionFreshness {
  /**
   * An interactive, non-subagent open invalidates in-flight observations and captures its launch.
   * `route` names what the session opened on once it is known; a failure leaves it unknown.
   * A refresh may leave the running session in place, so it keeps that session's route, and one that
   * reads another route, or fails to read, makes it uncertain until another kind of open. The promise
   * settles, never rejecting, once the reading and what it changed are saved.
   */
  opened(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { reason?: PluginSessionOpenRequest["reason"]; labels?: PluginSessionOpenRequest["labels"] | null }, route?: Promise<string | undefined>): Promise<void>;
  /** Takes the route evidence a reservation saved before a restart for a session not seen opening here. */
  recalled(saved: Pick<ResumeJob, "agentId" | "provider" | "launch">): void;
  /** A closed agent invalidates in-flight session observations; its captured launch stays for a reopen. */
  closed(agentId: string): void;
  /** Invalidates in-flight session observations and drops the captured launch for a fresh start; settles once that is saved. */
  forgotten(agentId: string): Promise<void>;
  /** Tries again, never rejecting, to save what failed to be. */
  saveAgain(): Promise<void>;
  /** Snapshots the agent's epoch and remembered launch for one operation. */
  begin(agentId: string): Observation;
}

/** Whether the agent exists, is not archived and runs on `provider`. */
export function eligibleFor(agent: PaseoAgent | null | undefined, provider: string): agent is PaseoAgent {
  return !!agent && !agent.archivedAt && agent.provider === provider;
}

/** An agent's latest session as this plugin knows it. */
interface Session {
  provider: string;
  context: LaunchContext;
  tokens: LaunchTokens | undefined;
  /** Its opening was seen, rather than only a refresh or what a reservation saved. */
  opened: boolean;
  /** Settles, never rejecting, once every route reading of the session so far is in `context`. */
  reading: Promise<void>;
}

/** Whether `reading` settles within the wait. */
async function settles(reading: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ROUTE_WAIT_MS); });
  try { return await Promise.race([reading.then(() => true), late]); } finally { clearTimeout(timer); }
}

export function createSessionFreshness(conflicts?: RouteConflicts): SessionFreshness {
  /**
   * Each agent's latest session, with the provider it was opened on: the context a reservation
   * saves, and beside it the automation token values, which stay in this map and are never saved
   * or logged.
   */
  const launches = new Map<string, Session>();
  /** Each agent's session invalidation epoch, advanced synchronously on session open and forget. */
  const sessionEpochs = new Map<string, number>();
  const bumpSession = (agentId: string) => sessionEpochs.set(agentId, (sessionEpochs.get(agentId) ?? 0) + 1);
  /** Agents opened anew or forgotten here, for which nothing saved before counts any more. */
  const superseded = new Set<string>();
  /** The provider of each agent with a conflict saved before this start; null until they could be read. */
  let conflicted: Map<string, string> | null = conflicts ? null : new Map();
  // A failure lasts until its file is mended, so each is reported once.
  const reported = new Set<string>();
  const report = (problem: string, error: unknown) => {
    const text = `${problem}: ${String(error)}`;
    if (reported.has(text)) return;
    reported.add(text);
    console.error(`[usage-auto-resume] ${text}`);
  };
  let loading: Promise<void> | null = null;
  /** Reads the saved conflicts unless they are known, once at a time. */
  const loadConflicts = async (): Promise<void> => {
    if (conflicted || !conflicts) return;
    await (loading ??= conflicts.list()
      .then((rows) => { conflicted = new Map(rows.map(({ agentId, provider }) => [agentId, provider])); })
      .catch((error) => report("could not read saved route conflicts; sessions not seen opening wait", error))
      .finally(() => { loading = null; }));
  };
  /** Each agent's latest change to the saved conflicts, until it is stored. */
  const unsaved = new Map<string, () => Promise<void>>();
  const store = async (agentId: string, write: () => Promise<void>): Promise<boolean> => {
    try {
      await write();
      if (unsaved.get(agentId) === write) unsaved.delete(agentId);
      return true;
    } catch (error) {
      report("could not save a session's route conflict", error);
      return false;
    }
  };
  const save = async (agentId: string, write: (saved: RouteConflicts) => Promise<void>): Promise<void> => {
    if (!conflicts) return;
    const change = () => write(conflicts);
    unsaved.set(agentId, change);
    await store(agentId, change);
  };
  let savingAgain = false;
  const supersede = (agentId: string): Promise<void> => {
    superseded.add(agentId);
    return save(agentId, (saved) => saved.clear(agentId));
  };
  const runtimeSessionId = (agent: PaseoAgent | null | undefined): string | null => {
    const id = agent?.runtimeInfo?.sessionId;
    return typeof id === "string" && id.trim() ? id : null;
  };

  return {
    async opened(request, route) {
      // A subagent's session belongs to its parent; nothing here is resumed on its own.
      if (request.purpose === "interactive" && !isSubagent(request)) {
        bumpSession(request.agentId);
        const refresh = request.reason === "refresh";
        const last = launches.get(request.agentId);
        const kept = refresh && last?.provider === request.provider ? last : undefined;
        const launch = captureLaunch(request);
        const session: Session = {
          provider: request.provider, context: kept ? carried(launch, kept.context) : launch, tokens: captureTokens(request),
          opened: !refresh || !!kept?.opened, reading: Promise.resolve(),
        };
        launches.set(request.agentId, session);
        const cleared = refresh ? undefined : supersede(request.agentId);
        if (!route) return cleared;
        const read = route.then((name) => ({ name }), () => null);
        session.reading = (async () => {
          // An earlier reading of the same session may still be out; it decides first.
          await kept?.reading;
          if (kept) session.context = carried(session.context, kept.context);
          const result = await read;
          if (refresh) {
            if (!result || !agrees(session.context.route, result.name)) session.context = uncertain(session.context);
          } else if (result?.name) session.context = routed(session.context, result.name);
        })();
        await session.reading;
        await cleared;
        const latest = () => launches.get(request.agentId) === session;
        // A newer open or a forget has already cleared what this session would save.
        if (refresh && session.context.uncertain && latest()) await save(request.agentId, (saved) => saved.mark(request.agentId, request.provider, latest));
      }
    },
    recalled({ agentId, provider, launch }) {
      if (!launch || !(gatewayRoute(launch.route) || launch.uncertain)) return;
      const session = launches.get(agentId);
      if (!session) launches.set(agentId, { provider, context: launch, tokens: undefined, opened: false, reading: Promise.resolve() });
      else if (!session.opened && session.provider === provider) session.context = carried(session.context, launch);
    },
    closed(agentId) {
      bumpSession(agentId);
    },
    forgotten(agentId) {
      bumpSession(agentId);
      launches.delete(agentId);
      return supersede(agentId);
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
      const epoch = sessionEpochs.get(agentId) ?? 0;
      const first = launches.get(agentId);
      const known = () => first ?? launches.get(agentId);
      /** The runtime session ID of the first agent read, once bound. */
      let sessionId: string | null | undefined = undefined;
      const current: AtWrite = () => (sessionEpochs.get(agentId) ?? 0) === epoch;
      const compatible = (agent: PaseoAgent | null | undefined): boolean => {
        const id = runtimeSessionId(agent);
        return !sessionId || !id || sessionId === id;
      };
      const against = (agent: PaseoAgent | null | undefined): AtWrite => () => current() && compatible(agent);
      const route = (provider: string, saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined): SessionRoute => {
        // What was saved before a restart may be recalled only after the operation began.
        const remembered = known();
        const { launch, tokens } = remembered?.provider === provider ? { launch: remembered.context, tokens: remembered.tokens }
          : { launch: saved?.provider === provider ? saved.launch : undefined, tokens: undefined };
        const conflict = !superseded.has(agentId) && conflicted?.get(agentId) === provider;
        return { launch: conflict ? uncertain(launch) : launch, tokens };
      };
      return {
        bindFirst(agent) {
          if (sessionId === undefined) sessionId = runtimeSessionId(agent);
        },
        route,
        async settledRoute(provider, saved, source) {
          const judged = (source === "claude" || source === "codex") && !superseded.has(agentId);
          if (judged) await loadConflicts();
          const remembered = known();
          const settled = remembered?.provider !== provider || await settles(remembered.reading);
          const { launch, tokens } = route(provider, saved);
          return { launch: launch && !settled ? uncertain(launch) : launch, tokens, ...(judged && !conflicted ? { unread: true } : {}) };
        },
        saw: (provider) => first?.provider === provider && first.opened,
        current,
        against,
        admit(provider, read, unreadable) {
          const agent = agentOrNull(read);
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
            eligibleFor(agentOrNull(result), provider) && compatible(agentOrNull(result));
        },
      };
    },
  };
}
