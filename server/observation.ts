import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, PaseoAgent } from "./paseo-types";
import type { ResumerApi } from "./resumer";
import { throwIfConnectionClosed } from "./connection";

// How a host reads one agent: its timeline tail and, on Paseo 0.19+, its message queue. Nothing
// here decides a reservation; the resumer asks and the pure decisions read the answer.

/** What a host's message queue says about why the agent is not available for a continue. */
export type QueueState = "empty" | "provider_switch" | "user_message" | "pending";

/** The part of Paseo 0.19's `queue.list()` result this plugin reads. */
export interface QueueListResultLike {
  held?: boolean;
  items: ReadonlyArray<{
    sender?: { kind?: string } | null;
    held?: boolean;
    providerSwitch?: unknown;
  }>;
}

/** One agent as a delivery check sees it. */
export interface AgentObservation {
  agent: PaseoAgent;
  lastUserMessageAt: string | null;
  queue: QueueState;
  recovering: boolean;
}

/** The agent's timeline tail, oldest first, and the latest user message it holds. */
export interface TimelineTail {
  items: AgentTimelineItem[];
  lastUserMessageAt: string | null;
}

/** A session open as the host reports it, reduced to what recovery grace needs. */
export interface SessionOpenLike {
  agentId: string;
  purpose: PluginSessionOpenRequest["purpose"];
  reason?: PluginSessionOpenRequest["reason"];
}

/** Reads a host agent's timeline and queue, and remembers recovery and our own sends. */
export interface HostObserver {
  noteSessionOpened(request: SessionOpenLike): void;
  clearRecovery(agentId: string): void;
  markSending(agentId: string, active: boolean): void;
  readTimeline(api: ResumerApi, agentId: string): Promise<TimelineTail>;
  observeForDelivery(api: ResumerApi, agent: PaseoAgent, options: { resumeOnStartup: boolean }): Promise<AgentObservation>;
}

const TAIL_TIMELINE_ITEMS = 20;
const DEFAULT_RECOVERY_GRACE_MS = 45_000;
const UNSUPPORTED_HOST = /Update the host|not supported|unknown request/i;

function parseTime(value: string | null | undefined): number {
  if (value == null) return NaN;
  return Date.parse(value);
}

/** The later of two timestamps, ignoring missing or unparseable ones; null when neither is valid. */
export function laterTimestamp(a: string | null | undefined, b: string | null | undefined): string | null {
  const at = parseTime(a);
  const bt = parseTime(b);
  if (Number.isNaN(at)) return Number.isNaN(bt) ? null : b!;
  if (Number.isNaN(bt)) return a!;
  return bt > at ? b! : a!;
}

/** Why the queue is not empty, in the order that decides a reservation. */
export function classifyQueue(result: QueueListResultLike): QueueState {
  const items = result.items ?? [];
  if (items.length === 0) return "empty";
  if (items.some((item) => item.providerSwitch != null)) return "provider_switch";
  if (items.some((item) => item.sender?.kind === "user")) return "user_message";
  return "pending";
}

interface QueueReader {
  list?: () => Promise<QueueListResultLike>;
}

export function createHostObserver(options: { now?: () => Date } = {}): HostObserver {
  const now = options.now ?? (() => new Date());
  /** When an external interactive resume opened each agent, until its turn starts, it closes, or time runs out. */
  const recovery = new Map<string, number>();
  /** Agents whose continue this plugin is sending right now, whose reopen must not arm grace. */
  const sending = new Set<string>();
  /** Hosts that answered `queue.list()` as a version that does not have it. */
  const unsupportedHosts = new WeakSet<ResumerApi>();

  function noteSessionOpened(request: SessionOpenLike): void {
    if (request.purpose !== "interactive" || request.reason !== "resume") return;
    if (sending.has(request.agentId)) return;
    recovery.set(request.agentId, now().getTime());
  }

  function clearRecovery(agentId: string): void {
    recovery.delete(agentId);
  }

  function markSending(agentId: string, active: boolean): void {
    if (active) {
      sending.add(agentId);
      recovery.delete(agentId);
    } else {
      sending.delete(agentId);
    }
  }

  async function readTimeline(api: ResumerApi, agentId: string): Promise<TimelineTail> {
    const empty: TimelineTail = { items: [], lastUserMessageAt: null };
    let page;
    try {
      page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: TAIL_TIMELINE_ITEMS });
    } catch (error) {
      throwIfConnectionClosed(error);
      console.error(`[usage-auto-resume] could not read the timeline of ${agentId}`, String(error));
      return empty;
    }
    if (page.error) {
      console.error(`[usage-auto-resume] could not read the timeline of ${agentId}`, page.error);
      return empty;
    }
    const entries = [...page.entries].sort((left, right) => left.seqStart - right.seqStart);
    let lastUserMessageAt: string | null = null;
    for (const entry of entries) {
      if (entry.item.type === "user_message") lastUserMessageAt = laterTimestamp(lastUserMessageAt, entry.timestamp);
    }
    return { items: entries.map((entry) => entry.item), lastUserMessageAt };
  }

  async function readQueue(api: ResumerApi, agentId: string): Promise<QueueState> {
    if (unsupportedHosts.has(api)) return "empty";
    const handle = api.agents.ref(agentId) as unknown as { queue?: QueueReader };
    if (!handle.queue?.list) return "empty";
    try {
      return classifyQueue(await handle.queue.list());
    } catch (error) {
      // One request timing out leaves the connection open: it fails this queue read closed like any
      // other transient error, instead of stopping the operation like a closed connection.
      const requestTimedOut = error instanceof Error && error.name === "DaemonConnectionError"
        && (error as { code?: unknown }).code === "DAEMON_REQUEST_TIMEOUT";
      if (!requestTimedOut) throwIfConnectionClosed(error);
      if (UNSUPPORTED_HOST.test(String(error))) {
        unsupportedHosts.add(api);
        return "empty";
      }
      console.error(`[usage-auto-resume] could not read the queue of ${agentId}`, String(error));
      return "pending";
    }
  }

  function recoveringFor(agentId: string, resumeOnStartup: boolean): boolean {
    if (!resumeOnStartup) return false;
    const resumedAt = recovery.get(agentId);
    if (resumedAt === undefined) return false;
    if (now().getTime() - resumedAt < DEFAULT_RECOVERY_GRACE_MS) return true;
    recovery.delete(agentId);
    return false;
  }

  async function observeForDelivery(
    api: ResumerApi,
    agent: PaseoAgent,
    settings: { resumeOnStartup: boolean },
  ): Promise<AgentObservation> {
    const tail = await readTimeline(api, agent.id);
    const queue = await readQueue(api, agent.id);
    return {
      agent,
      lastUserMessageAt: laterTimestamp(agent.lastUserMessageAt, tail.lastUserMessageAt),
      queue,
      recovering: recoveringFor(agent.id, settings.resumeOnStartup),
    };
  }

  return { noteSessionOpened, clearRecovery, markSending, readTimeline, observeForDelivery };
}
