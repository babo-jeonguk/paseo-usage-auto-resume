import { throwIfConnectionClosed } from "./connection";
import type { AgentTimelineEntry, PaseoAgent, PaseoApi } from "./paseo-types";

/** What one agent read observed: the agent, its absence, or an ordinary failure to read it. */
export type AgentRead =
  | { kind: "found"; agent: PaseoAgent }
  | { kind: "missing" }
  | { kind: "unreadable"; cause: unknown };

/** The two reads a resume decision makes: one agent now, and one bounded, ordered timeline tail now. */
export interface ResumeReads {
  agent(agentId: string): Promise<AgentRead>;
  tail(agentId: string): Promise<AgentTimelineEntry[]>;
}

/** How many of the latest timeline items a tail read asks for. */
const TAIL_TIMELINE_ITEMS = 20;

/** Binds the resume reads to one Paseo API; no request is made until a read is asked for. */
export function paseoResumeReads(api: Pick<PaseoApi, "agents">): ResumeReads {
  return {
    async agent(agentId) {
      try {
        const agent = (await api.agents.ref(agentId).refresh())?.agent;
        return agent != null ? { kind: "found", agent } : { kind: "missing" };
      } catch (error) {
        // A closed connection is not this agent's failure, so it propagates.
        throwIfConnectionClosed(error);
        return { kind: "unreadable", cause: error };
      }
    },
    async tail(agentId) {
      let page;
      try {
        page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: TAIL_TIMELINE_ITEMS });
      } catch (error) {
        // A timeline this one agent cannot supply counts as empty; a closed connection is not
        // about the agent at all, so the scan or turn end stops there.
        throwIfConnectionClosed(error);
        page = { error: String(error), entries: [] };
      }
      if (page.error) {
        console.error(`[usage-auto-resume] could not read the timeline of ${agentId}`, page.error);
        return [];
      }
      return [...page.entries].sort((left, right) => left.seqStart - right.seqStart);
    },
  };
}

/** The agent a read found, or null for both a missing and an unreadable one. */
export function agentOrNull(read: AgentRead): PaseoAgent | null {
  return read.kind === "found" ? read.agent : null;
}

/** The agent a read found or null when it is missing; an unreadable read rethrows its original cause. */
export function agentOrThrow(read: AgentRead): PaseoAgent | null {
  if (read.kind === "unreadable") throw read.cause;
  return agentOrNull(read);
}
