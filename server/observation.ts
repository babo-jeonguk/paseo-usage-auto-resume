import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { AgentTimelineItem, PaseoAgent } from "./paseo-types";
import type { ResumerApi } from "./resumer";
import { throwIfConnectionClosed } from "./connection";
import { captureLaunch, captureTokens, type LaunchContext, type LaunchTokens } from "./subscription";
import { isSubagent } from "./subagent";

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
  /** A turn started after the observation's snapshot was loaded, so the snapshot's idle is stale. */
  turnActive: boolean;
}

/** The agent's timeline tail, oldest first, and the latest user message it holds. */
export interface TimelineTail {
  items: AgentTimelineItem[];
  lastUserMessageAt: string | null;
}

/** A session open as the host reports it, reduced to what recovery grace and launch capture need. */
export type SessionOpenLike = Pick<PluginSessionOpenRequest, "agentId" | "purpose" | "env"> & {
  provider?: PluginSessionOpenRequest["provider"];
  reason?: PluginSessionOpenRequest["reason"];
  labels?: PluginSessionOpenRequest["labels"] | null;
};

/** One agent's current session: the launch a reservation saves, and any startup-recovery grace. */
interface ObservedSession {
  provider?: string;
  launch?: { context: LaunchContext; tokens: LaunchTokens };
  recoveryOpenedAt?: number;
}

/** The session a reservation may use for the provider being planned, and the entry that held it. */
export interface SessionLaunch {
  launch: LaunchContext | undefined;
  tokens: LaunchTokens | undefined;
  token?: unknown;
}

/** Reads a host agent's timeline and queue, and remembers sessions, recovery and our own sends. */
export interface HostObserver {
  onSessionOpened(request: SessionOpenLike): void;
  onTurnStarted(agentId: string, provider?: string): void;
  onTurnEnded(agentId: string, provider?: string): void;
  onAgentClosed(agentId: string, provider?: string): void;
  onAgentArchived(agentId: string): void;
  launchFor(agentId: string, provider: string, saved: LaunchContext | undefined): SessionLaunch;
  clearLaunch(agentId: string, token: unknown): void;
  beginSend(agentId: string, provider: string): () => void;
  readTimeline(api: ResumerApi, agentId: string): Promise<TimelineTail>;
  /**
   * A turn-start sequence read before the caller's `sinceTurnSeq` snapshot, so a turn starting
   * during either await is still reported as active.
   */
  turnSequence(): number;
  /**
   * Whether a pre-claim delivery must hold: a startup-recovery session opened, or a turn started
   * after the caller's sequence snapshot, both of which leave the earlier snapshot stale.
   */
  isHoldingDelivery(
    agent: Pick<PaseoAgent, "id" | "provider">,
    options: { resumeOnStartup: boolean; sinceTurnSeq: number },
  ): boolean;
  observeForDelivery(
    api: ResumerApi,
    agent: PaseoAgent,
    options: { resumeOnStartup: boolean; sinceTurnSeq?: number },
  ): Promise<AgentObservation>;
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
  /** Each agent's current session: its provider, remembered launch and startup-recovery grace. */
  const sessions = new Map<string, ObservedSession>();
  /** Providers each agent's own continues are being sent for right now, whose reopen must not arm grace. */
  const sending = new Map<string, Set<{ provider: string }>>();
  /** The last turn-start sequence per agent and provider, kept apart from sessions so a stale start cannot create one. */
  const turnStarts = new Map<string, Map<string, number>>();
  let turnStartSeq = 0;
  /** Hosts that answered `queue.list()` as a version that does not have it. */
  const unsupportedHosts = new WeakSet<ResumerApi>();

  // Provider-tagged sessions strictly isolate across providers; an untagged legacy request stays compatible.
  const matchesProvider = (recorded?: string, incoming?: string) => !recorded || !incoming || recorded === incoming;

  function onSessionOpened(request: SessionOpenLike): void {
    if (request.purpose !== "interactive" || isSubagent(request)) return;
    const activeSends = sending.get(request.agentId);
    const suppressed = !!activeSends && [...activeSends].some((marker) => matchesProvider(marker.provider, request.provider));
    sessions.set(request.agentId, {
      provider: request.provider,
      launch: { context: captureLaunch(request), tokens: captureTokens(request) },
      recoveryOpenedAt: request.reason === "resume" && !suppressed ? now().getTime() : undefined,
    });
  }

  function onTurnStarted(agentId: string, provider?: string): void {
    const session = sessions.get(agentId);
    if (session && matchesProvider(session.provider, provider)) session.recoveryOpenedAt = undefined;
    turnStartSeq += 1;
    let byProvider = turnStarts.get(agentId);
    if (!byProvider) {
      byProvider = new Map();
      turnStarts.set(agentId, byProvider);
    }
    byProvider.set(provider ?? "", turnStartSeq);
  }

  function onTurnEnded(agentId: string, provider?: string): void {
    const session = sessions.get(agentId);
    if (session && matchesProvider(session.provider, provider)) session.recoveryOpenedAt = undefined;
  }

  function onAgentClosed(agentId: string, provider?: string): void {
    const session = sessions.get(agentId);
    if (session && matchesProvider(session.provider, provider)) session.recoveryOpenedAt = undefined;
  }

  function onAgentArchived(agentId: string): void {
    sessions.delete(agentId);
    turnStarts.delete(agentId);
  }

  function launchFor(agentId: string, provider: string, saved: LaunchContext | undefined): SessionLaunch {
    const session = sessions.get(agentId);
    if (session?.launch && matchesProvider(session.provider, provider)) {
      return { launch: session.launch.context, tokens: session.launch.tokens, token: session };
    }
    return { launch: saved, tokens: undefined };
  }

  function clearLaunch(agentId: string, token: unknown): void {
    if (token !== undefined && sessions.get(agentId) === token) sessions.get(agentId)!.launch = undefined;
  }

  function beginSend(agentId: string, provider: string): () => void {
    const marker = { provider };
    let activeSends = sending.get(agentId);
    if (!activeSends) {
      activeSends = new Set();
      sending.set(agentId, activeSends);
    }
    activeSends.add(marker);
    const session = sessions.get(agentId);
    if (session && matchesProvider(session.provider, provider)) session.recoveryOpenedAt = undefined;
    let ended = false;
    return () => {
      // Each send owns only its marker, so an overlapping send's reopen is still suppressed.
      if (ended) return;
      ended = true;
      const markers = sending.get(agentId);
      if (!markers) return;
      markers.delete(marker);
      if (markers.size === 0) sending.delete(agentId);
    };
  }

  /** The current turn-start sequence, read before an agent snapshot so a later start is visible. */
  function turnSequence(): number {
    return turnStartSeq;
  }

  function hasTurnStartedSince(agentId: string, provider: string, since: number): boolean {
    const byProvider = turnStarts.get(agentId);
    if (!byProvider) return false;
    return (byProvider.get(provider) ?? -Infinity) > since || (byProvider.get("") ?? -Infinity) > since;
  }

  function isHoldingDelivery(
    agent: Pick<PaseoAgent, "id" | "provider">,
    options: { resumeOnStartup: boolean; sinceTurnSeq: number },
  ): boolean {
    return recoveringFor(agent, options.resumeOnStartup) || hasTurnStartedSince(agent.id, agent.provider, options.sinceTurnSeq);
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

  function recoveringFor(agent: Pick<PaseoAgent, "id" | "provider">, resumeOnStartup: boolean): boolean {
    if (!resumeOnStartup) return false;
    const session = sessions.get(agent.id);
    if (!session || session.recoveryOpenedAt === undefined || !matchesProvider(session.provider, agent.provider)) return false;
    if (now().getTime() - session.recoveryOpenedAt < DEFAULT_RECOVERY_GRACE_MS) return true;
    session.recoveryOpenedAt = undefined;
    return false;
  }

  async function observeForDelivery(
    api: ResumerApi,
    agent: PaseoAgent,
    settings: { resumeOnStartup: boolean; sinceTurnSeq?: number },
  ): Promise<AgentObservation> {
    // Read before either await: a turn starting during them bumps past this and must hold delivery.
    const since = settings.sinceTurnSeq ?? turnStartSeq;
    const tail = await readTimeline(api, agent.id);
    const queue = await readQueue(api, agent.id);
    return {
      agent,
      lastUserMessageAt: laterTimestamp(agent.lastUserMessageAt, tail.lastUserMessageAt),
      queue,
      recovering: recoveringFor(agent, settings.resumeOnStartup),
      turnActive: hasTurnStartedSince(agent.id, agent.provider, since),
    };
  }

  return {
    onSessionOpened,
    onTurnStarted,
    onTurnEnded,
    onAgentClosed,
    onAgentArchived,
    launchFor,
    clearLaunch,
    beginSend,
    readTimeline,
    turnSequence,
    isHoldingDelivery,
    observeForDelivery,
  };
}
