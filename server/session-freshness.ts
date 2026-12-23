import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { agentOrNull, type AgentRead } from "./resume-reads";
import type { ResumeJob } from "./store";
import { isSubagent } from "./subagent";
import { agrees, captureLaunch, captureTokens, gatewayRoute, routed, withRoute, type LaunchContext, type LaunchTokens } from "./session-launch";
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

/** Takes what a real opening read of its route, for what was saved of the session before it. */
export type RouteOpened = (agentId: string, provider: string, launch: LaunchContext, current: AtWrite) => Promise<unknown>;

/** The session a check of an account reads for. */
export interface SessionRoute {
  launch: LaunchContext | undefined;
  tokens: LaunchTokens | undefined;
  /**
   * This check cannot know which route the session runs on. It is kept out of `launch`, which is
   * saved: the next check may know, and a lasting conflict is in the conflict file.
   */
  uncertain?: true;
}

/** The session a delivery checks its account for, with the permission to send that rests on it. */
export interface DeliveryRoute extends SessionRoute {
  /**
   * Whether the evidence still leaves no doubt about the route. A conflict revokes it at once, before
   * it is saved, and so does another session; the stop that revealed a conflict stays current itself.
   */
  holds: AtWrite;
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
   * Notes at once that a stop happened on `source`, and returns how to assess the stop's route, as
   * `settledRoute` does, once a conflict it revealed is saved. A CLI other than the session's opening,
   * a refresh or another stop saw on this provider is a conflict, in whichever order they are known.
   */
  stopped(provider: string, source: UsageSource): (saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined) => Promise<SessionRoute>;
  /**
   * The account check of a stop already noted on `provider` found it no longer running that CLI: a
   * conflict at once, whether or not the stop is planned. Settles, never rejecting, once it is saved.
   */
  contradicted(provider: string): Promise<void>;
  /**
   * `route` for a delivery, once the session's own readings are in, for a check of `source`. For
   * Claude and Codex it is uncertain after a conflict, while a reading is still out after a bounded
   * wait, when the session opened, or was last seen, under another CLI, and, for one not seen
   * opening here, while the conflicts saved before a restart cannot be read; each call tries that
   * again. The session can change meanwhile, so recheck a guard after it.
   */
  settledRoute(provider: string, saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined, source: UsageSource): Promise<DeliveryRoute>;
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
   * A refresh may leave the running session in place, so it keeps that session's route. One of
   * another provider, or one that reads another route or CLI or fails to read, is a conflict until
   * another kind of open. `cli` is the CLI its provider ran. The promise settles, never rejecting,
   * once the reading and what it changed are saved.
   */
  opened(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { reason?: PluginSessionOpenRequest["reason"]; labels?: PluginSessionOpenRequest["labels"] | null }, route?: Promise<string | undefined>, cli?: Promise<UsageSource | undefined>): Promise<void>;
  /** Whether what was saved before this start still counts: not once the agent was really opened or forgotten here. */
  awaitsSaved(agentId: string): boolean;
  /** Takes the route evidence and stop's CLI a reservation saved before a restart, for a session not seen opening here. */
  recalled(saved: Pick<ResumeJob, "agentId" | "provider" | "launch" | "cli">): void;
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
  launch: LaunchContext;
  tokens: LaunchTokens | undefined;
  life: Life;
}

/** What is known of one session from its real opening until the next, shared by all its refreshes. */
interface Life {
  /** The provider it opened on; `opening` says nothing about another one. */
  provider: string;
  /** Its opening was seen, rather than only a refresh or what a reservation saved. */
  opened: boolean;
  /** The launch that says which route it opened on; a refresh never replaces it. */
  opening: LaunchContext;
  /** A refresh disagreed with the opening, so which route the session runs on is unknown. */
  conflict: boolean;
  /** Settles, never rejecting, once the opening's own reading is in `opening`. */
  openingRead: Promise<void>;
  /** The same for every reading so far. */
  reading: Promise<void>;
}
/**
 * The CLI refreshes and stops found an agent's provider running, since its last real opening. It
 * only reveals a conflict: unlike an opening, it never proves what the session runs on.
 */
interface ObservedCli {
  provider: string;
  cli: UsageSource;
  /** One of them differed from another, or from the session's opening. */
  conflict: boolean;
  /** Its conflict was handed on to be saved. */
  saved?: true;
}
const newLife = (provider: string, opened: boolean, opening: LaunchContext): Life =>
  ({ provider, opened, opening, conflict: false, openingRead: Promise.resolve(), reading: Promise.resolve() });

/** Whether `reading` settles within the wait. */
async function settles(reading: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ROUTE_WAIT_MS); });
  try { return await Promise.race([reading.then(() => true), late]); } finally { clearTimeout(timer); }
}

export function createSessionFreshness(conflicts?: RouteConflicts, routeOpened?: RouteOpened): SessionFreshness {
  /**
   * Each agent's latest session, with the provider it was opened on: the launch a reservation
   * saves, and beside it the automation token values, which stay in this map and are never saved
   * or logged.
   */
  const launches = new Map<string, Session>();
  /** Each agent's session invalidation epoch, advanced synchronously on session open and forget. */
  const sessionEpochs = new Map<string, number>();
  const bumpSession = (agentId: string) => sessionEpochs.set(agentId, (sessionEpochs.get(agentId) ?? 0) + 1);
  /** Agents opened anew or forgotten here, for which nothing saved before counts any more. */
  const superseded = new Set<string>();
  /** The agents with a conflict saved before this start; null until they could be read. */
  let conflicted: Set<string> | null = conflicts ? null : new Set();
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
      .then((rows) => { conflicted = new Set(rows.map(({ agentId }) => agentId)); })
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
  /** Each agent's CLI as refreshes and stops saw it; a real opening or a forget starts it over. */
  const observed = new Map<string, ObservedCli>();
  /**
   * Compares what refreshes and stops saw with the CLI the session opened under on the same
   * provider, whichever of them became known last. A new conflict counts at once; the returned save
   * is dropped if a real opening or a forget starts over first.
   */
  const compare = (agentId: string): Promise<void> | undefined => {
    const seen = observed.get(agentId);
    const life = launches.get(agentId)?.life;
    if (!seen) return undefined;
    if (life?.opening.cli && life.provider === seen.provider && life.opening.cli !== seen.cli) seen.conflict = true;
    if (!seen.conflict || seen.saved) return undefined;
    seen.saved = true;
    return save(agentId, (saved) => saved.mark(agentId, seen.provider, () => observed.get(agentId) === seen));
  };
  /**
   * Notes the CLI a refresh or a stop saw and compares it with those before it and the opening's. A
   * stop on another provider means an opening was missed, so only a refresh disagrees by its provider.
   */
  const observe = (agentId: string, provider: string, cli: UsageSource, refresh: boolean): Promise<void> | undefined => {
    const last = observed.get(agentId);
    if (!last) observed.set(agentId, { provider, cli, conflict: false });
    else if (last.provider === provider ? last.cli !== cli : refresh) last.conflict = true;
    else Object.assign(last, { provider, cli });
    return compare(agentId);
  };
  const supersede = (agentId: string): Promise<void> => {
    superseded.add(agentId);
    observed.delete(agentId);
    return save(agentId, (saved) => saved.clear(agentId));
  };
  const runtimeSessionId = (agent: PaseoAgent | null | undefined): string | null => {
    const id = agent?.runtimeInfo?.sessionId;
    return typeof id === "string" && id.trim() ? id : null;
  };

  return {
    async opened(request, route, cli) {
      // A subagent's session belongs to its parent; nothing here is resumed on its own.
      if (request.purpose === "interactive" && !isSubagent(request)) {
        bumpSession(request.agentId);
        const refresh = request.reason === "refresh";
        const { agentId, provider } = request;
        const last = launches.get(agentId);
        const launch = captureLaunch(request);
        const life = refresh && last ? last.life : newLife(provider, !refresh, launch);
        // The session it opened on may still be the one running, whichever provider comes next.
        if (life.provider !== provider) life.conflict = true;
        launches.set(agentId, { provider, launch, tokens: captureTokens(request), life });
        const cleared = refresh ? undefined : supersede(agentId);
        // Another real opening or a forget has already cleared what this session would save; another
        // refresh of it has not.
        const same = () => launches.get(agentId)?.life === life;
        const mark = () => save(agentId, (saved) => saved.mark(agentId, provider, same));
        const known = life.conflict;
        const marked = known ? mark() : undefined;
        if (!route) return cleared ?? marked;
        const read = Promise.all([route, cli]).then(([route, cli]) => ({ route, cli }), () => null);
        let revealed: Promise<void> | undefined;
        const own = (async () => {
          await life.openingRead;
          const result = await read;
          if (refresh) {
            if (!result || !agrees(life.opening, launch, result)) life.conflict = true;
            // A later opening or a forget has started over, so this refresh says nothing about it.
            if (result?.cli && !life.opening.cli && same()) {
              void observe(agentId, provider, result.cli, true);
              if (observed.get(agentId)?.conflict) life.conflict = true;
            }
          } else if (result) {
            if (result.route) life.opening = routed(life.opening, result.route);
            if (result.cli) life.opening = { ...life.opening, cli: result.cli };
            // A stop can be seen before its session's opening was read.
            if (same()) revealed = compare(agentId);
          }
        })();
        if (!refresh) life.openingRead = own;
        life.reading = Promise.all([life.reading, own]).then(() => {});
        await own;
        await (cleared ?? marked);
        await revealed;
        if (!same()) return;
        if (!refresh) await routeOpened?.(agentId, provider, life.opening, same).catch((error) => report("could not save a session's route", error));
        else if (life.conflict && !known) await mark();
      }
    },
    awaitsSaved: (agentId) => !superseded.has(agentId),
    recalled({ agentId, provider, launch, cli }) {
      if (superseded.has(agentId)) return;
      const newer = observed.get(agentId);
      // A stop can be seen before the rows could be read; one on another provider replaces the row's.
      if (cli && !launch?.cli && (!newer || newer.provider === provider)) void observe(agentId, provider, cli, false);
      if (!launch || !(gatewayRoute(launch.route) || launch.cli)) return;
      const session = launches.get(agentId);
      if (!session) launches.set(agentId, { provider, launch, tokens: undefined, life: newLife(provider, false, launch) });
      else {
        const { life } = session;
        if (life.provider !== provider) life.conflict = true;
        Object.assign(life, { provider, opening: launch });
      }
      void compare(agentId);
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
        if (remembered?.provider === provider) {
          const { launch, tokens, life } = remembered;
          return { launch: life.provider === provider ? withRoute(launch, life.opening) : launch, tokens };
        }
        return { launch: saved?.provider === provider ? saved.launch : undefined, tokens: undefined };
      };
      /** Whether what is known now leaves in doubt that the session runs on `source`. */
      const doubtful = (provider: string, launch: LaunchContext | undefined, source: UsageSource): boolean => {
        if (source !== "claude" && source !== "codex") return false;
        const seen = observed.get(agentId);
        const cli = launch?.cli ?? (seen?.provider === provider ? seen.cli : undefined);
        // A conflict is the agent's, not a provider's: any of them may be the one still running.
        return !!known()?.life.conflict || !!seen?.conflict || (!superseded.has(agentId) && (!conflicted || conflicted.has(agentId))) ||
          (cli !== undefined && cli !== source);
      };
      const settledRoute: Observation["settledRoute"] = async (provider, saved, source) => {
        let settled = true;
        if (source === "claude" || source === "codex") {
          if (!superseded.has(agentId)) await loadConflicts();
          const session = known();
          settled = session?.provider !== provider || await settles(session.life.reading);
        }
        const found = route(provider, saved);
        const certain = () => settled && !doubtful(provider, found.launch, source);
        return { ...found, ...(certain() ? {} : { uncertain: true as const }), holds: () => current() && certain() };
      };
      return {
        bindFirst(agent) {
          if (sessionId === undefined) sessionId = runtimeSessionId(agent);
        },
        route,
        stopped(provider, source) {
          const noted = current() ? observe(agentId, provider, source, false) : undefined;
          return async (saved) => {
            await noted;
            return settledRoute(provider, saved, source);
          };
        },
        async contradicted(provider) {
          const seen = observed.get(agentId);
          if (!current() || seen?.provider !== provider) return;
          seen.conflict = true;
          await compare(agentId);
        },
        settledRoute,
        saw: (provider) => first?.provider === provider && first.life.provider === provider && first.life.opened,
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
