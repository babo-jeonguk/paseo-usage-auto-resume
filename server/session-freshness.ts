import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { agentOrNull, type AgentRead } from "./resume-reads";
import type { ResumeJob } from "./store";
import { isSubagent } from "./subagent";
import { captureLaunch, captureTokens, routed, type LaunchContext, type LaunchTokens } from "./session-launch";
import type { PaseoAgent } from "./paseo-types";

/** A synchronous guard evaluated at the point of use, safe to pass into a serialized mutation. */
export type AtWrite = () => boolean;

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
  route(provider: string, saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined): { launch: LaunchContext | undefined; tokens: LaunchTokens | undefined };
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
   * `route` names the base URL the session uses once it is known; a failure leaves it unknown.
   */
  opened(request: Pick<PluginSessionOpenRequest, "agentId" | "provider" | "purpose" | "env"> & { labels?: PluginSessionOpenRequest["labels"] | null }, route?: Promise<string | undefined>): void;
  /** A closed agent invalidates in-flight session observations; its captured launch stays for a reopen. */
  closed(agentId: string): void;
  /** Invalidates in-flight session observations and drops the captured launch for a fresh start. */
  forgotten(agentId: string): void;
  /** Snapshots the agent's epoch and remembered launch for one operation. */
  begin(agentId: string): Observation;
}

/** Whether the agent exists, is not archived and runs on `provider`. */
export function eligibleFor(agent: PaseoAgent | null | undefined, provider: string): agent is PaseoAgent {
  return !!agent && !agent.archivedAt && agent.provider === provider;
}

export function createSessionFreshness(): SessionFreshness {
  /**
   * Each agent's latest session, with the provider it was opened on: the context a reservation
   * saves, and beside it the automation token values, which stay in this map and are never saved
   * or logged.
   */
  const launches = new Map<string, { provider: string; context: LaunchContext; tokens: LaunchTokens }>();
  /** Each agent's session invalidation epoch, advanced synchronously on session open and forget. */
  const sessionEpochs = new Map<string, number>();
  const bumpSession = (agentId: string) => sessionEpochs.set(agentId, (sessionEpochs.get(agentId) ?? 0) + 1);
  const runtimeSessionId = (agent: PaseoAgent | null | undefined): string | null => {
    const id = agent?.runtimeInfo?.sessionId;
    return typeof id === "string" && id.trim() ? id : null;
  };

  return {
    opened(request, route) {
      // A subagent's session belongs to its parent; nothing here is resumed on its own.
      if (request.purpose === "interactive" && !isSubagent(request)) {
        bumpSession(request.agentId);
        const opened = { provider: request.provider, context: captureLaunch(request), tokens: captureTokens(request) };
        launches.set(request.agentId, opened);
        route?.then((name) => { if (name) opened.context = routed(opened.context, name); }, () => {});
      }
    },
    closed(agentId) {
      bumpSession(agentId);
    },
    forgotten(agentId) {
      bumpSession(agentId);
      launches.delete(agentId);
    },
    begin(agentId) {
      const epoch = sessionEpochs.get(agentId) ?? 0;
      const remembered = launches.get(agentId);
      /** The runtime session ID of the first agent read, once bound. */
      let sessionId: string | null | undefined = undefined;
      const current: AtWrite = () => (sessionEpochs.get(agentId) ?? 0) === epoch;
      const compatible = (agent: PaseoAgent | null | undefined): boolean => {
        const id = runtimeSessionId(agent);
        return !sessionId || !id || sessionId === id;
      };
      const against = (agent: PaseoAgent | null | undefined): AtWrite => () => current() && compatible(agent);
      const route = (provider: string, saved: Pick<ResumeJob, "provider" | "launch"> | null | undefined) => {
        if (remembered?.provider === provider) return { launch: remembered.context, tokens: remembered.tokens };
        return { launch: saved?.provider === provider ? saved.launch : undefined, tokens: undefined };
      };
      return {
        bindFirst(agent) {
          if (sessionId === undefined) sessionId = runtimeSessionId(agent);
        },
        route,
        saw: (provider) => remembered?.provider === provider,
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
