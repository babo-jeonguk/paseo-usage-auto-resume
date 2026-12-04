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
  /** The timeline could not be read, so the snapshot's message baseline may be stale. */
  timelineUnavailable: boolean;
}

/** The agent's timeline tail, oldest first, and the latest user message it holds. */
export interface TimelineTail {
  items: AgentTimelineItem[];
  lastUserMessageAt: string | null;
  agent: PaseoAgent | null;
  ok: boolean;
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
}

/** Reads a host agent's timeline and queue, and remembers sessions, recovery and our own sends. */
export interface HostObserver {
  onSessionOpened(request: SessionOpenLike): void;
  onTurnStarted(agentId: string, provider?: string): void;
  beginTurnEnd(agentId: string, provider?: string): () => void;
  onAgentClosed(agentId: string, provider?: string): void;
  onAgentArchived(agentId: string): void;
  launchFor(agentId: string, provider: string, saved: LaunchContext | undefined): SessionLaunch;
  beginSend(agentId: string, provider: string): () => void;
  readTimeline(api: ResumerApi, agentId: string, provider?: string): Promise<TimelineTail>;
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
  /** Providers each agent's own opens are being made for right now, whose reopen must not arm grace. */
  const internalOpens = new Map<string, Set<{ provider?: string }>>();
  /** Providers whose turn end is being settled right now, so a delivery must hold. */
  const settlingTurns = new Map<string, Set<{ provider?: string }>>();
  /** Hosts seen answering a queue read, so a later negotiation error on them is treated as transient. */
  const queueCapableHosts = new WeakSet<ResumerApi>();
  /** The last turn-start sequence per agent and provider, kept apart from sessions so a stale start cannot create one. */
  const turnStarts = new Map<string, Map<string, number>>();
  let turnStartSeq = 0;

  // Provider-tagged sessions strictly isolate across providers; an untagged legacy request stays compatible.
  const matchesProvider = (recorded?: string, incoming?: string) => !recorded || !incoming || recorded === incoming;

  /** Clears startup-recovery grace for the session, when it is for this provider. */
  function clearRecovery(agentId: string, provider?: string): void {
    const session = sessions.get(agentId);
    if (session && matchesProvider(session.provider, provider)) session.recoveryOpenedAt = undefined;
  }

  function onSessionOpened(request: SessionOpenLike): void {
    if (request.purpose !== "interactive" || isSubagent(request)) return;
    const activeOpens = internalOpens.get(request.agentId);
    const suppressed = !!activeOpens && [...activeOpens].some((marker) => matchesProvider(marker.provider, request.provider));
    // An internal readTimeline must not clear an already-armed external recovery grace; beginSend
    // clears it beforehand, so a send still suppresses a fresh grace as before.
    const existing = sessions.get(request.agentId);
    const preservedRecovery = suppressed && existing && matchesProvider(existing.provider, request.provider)
      ? existing.recoveryOpenedAt
      : undefined;
    sessions.set(request.agentId, {
      provider: request.provider,
      launch: { context: captureLaunch(request), tokens: captureTokens(request) },
      recoveryOpenedAt: suppressed ? preservedRecovery : request.reason === "resume" ? now().getTime() : undefined,
    });
  }

  function onTurnStarted(agentId: string, provider?: string): void {
    clearRecovery(agentId, provider);
    turnStartSeq += 1;
    let byProvider = turnStarts.get(agentId);
    if (!byProvider) {
      byProvider = new Map();
      turnStarts.set(agentId, byProvider);
    }
    byProvider.set(provider ?? "", turnStartSeq);
  }

  function beginTurnEnd(agentId: string, provider?: string): () => void {
    clearRecovery(agentId, provider);
    const marker = { provider };
    let markers = settlingTurns.get(agentId);
    if (!markers) {
      markers = new Set();
      settlingTurns.set(agentId, markers);
    }
    markers.add(marker);
    let ended = false;
    return () => {
      // Each settlement owns only its marker, so an overlapping turn end is still settling.
      if (ended) return;
      ended = true;
      const current = settlingTurns.get(agentId);
      if (!current) return;
      current.delete(marker);
      if (current.size === 0) settlingTurns.delete(agentId);
    };
  }

  /** Whether the agent's turn end for the provider is being settled right now. */
  function isSettlingTurn(agentId: string, provider: string): boolean {
    const markers = settlingTurns.get(agentId);
    if (!markers) return false;
    return [...markers].some((marker) => matchesProvider(marker.provider, provider));
  }

  function onAgentClosed(agentId: string, provider?: string): void {
    clearRecovery(agentId, provider);
  }

  function onAgentArchived(agentId: string): void {
    sessions.delete(agentId);
    settlingTurns.delete(agentId);
    turnStarts.delete(agentId);
  }

  function launchFor(agentId: string, provider: string, saved: LaunchContext | undefined): SessionLaunch {
    const session = sessions.get(agentId);
    if (session?.launch && matchesProvider(session.provider, provider)) {
      return { launch: session.launch.context, tokens: session.launch.tokens };
    }
    return { launch: saved, tokens: undefined };
  }

  function beginInternalOpen(agentId: string, provider?: string): () => void {
    const marker = { provider };
    let markers = internalOpens.get(agentId);
    if (!markers) {
      markers = new Set();
      internalOpens.set(agentId, markers);
    }
    markers.add(marker);
    let ended = false;
    return () => {
      // Each open owns only its marker, so an overlapping open's reopen is still suppressed.
      if (ended) return;
      ended = true;
      const current = internalOpens.get(agentId);
      if (!current) return;
      current.delete(marker);
      if (current.size === 0) internalOpens.delete(agentId);
    };
  }

  function beginSend(agentId: string, provider: string): () => void {
    clearRecovery(agentId, provider);
    return beginInternalOpen(agentId, provider);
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
    return recoveringFor(agent, options.resumeOnStartup)
      || hasTurnStartedSince(agent.id, agent.provider, options.sinceTurnSeq)
      || isSettlingTurn(agent.id, agent.provider);
  }

  async function readTimeline(api: ResumerApi, agentId: string, provider?: string): Promise<TimelineTail> {
    const empty: TimelineTail = { items: [], lastUserMessageAt: null, agent: null, ok: false };
    let page;
    // Our own read must never arm external recovery grace for the session it reopens.
    const endOpen = beginInternalOpen(agentId, provider);
    try {
      page = await api.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: TAIL_TIMELINE_ITEMS });
    } catch (error) {
      throwIfConnectionClosed(error);
      console.error(`[usage-auto-resume] could not read the timeline of ${agentId}`, String(error));
      return empty;
    } finally {
      endOpen();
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
    return {
      items: entries.map((entry) => entry.item),
      lastUserMessageAt,
      agent: page.agent ?? null,
      ok: true,
    };
  }

  async function readQueue(api: ResumerApi, agentId: string): Promise<QueueState> {
    const handle = api.agents.ref(agentId) as unknown as { queue?: QueueReader };
    if (!handle.queue?.list) return "empty";
    try {
      const result = await handle.queue.list();
      queueCapableHosts.add(api);
      return classifyQueue(result);
    } catch (error) {
      // One request timing out leaves the connection open: it fails this queue read closed like any
      // other transient error, instead of stopping the operation like a closed connection.
      const requestTimedOut = error instanceof Error && error.name === "DaemonConnectionError"
        && (error as { code?: unknown }).code === "DAEMON_REQUEST_TIMEOUT";
      if (!requestTimedOut) throwIfConnectionClosed(error);
      const unsupported = UNSUPPORTED_HOST.test(String(error));
      // A known 0.19+ host answering with a negotiation error is reconnecting, not unsupported.
      if (unsupported && !queueCapableHosts.has(api)) return "empty";
      if (!unsupported) queueCapableHosts.add(api);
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
    const tail = await readTimeline(api, agent.id, agent.provider);
    // The timeline read may carry a fresher snapshot than the one the caller loaded.
    const current = tail.agent ?? agent;
    // An archived agent, one whose provider switched, or a subagent needs no queue read: the gate cancels it.
    const queue = current.archivedAt || current.provider !== agent.provider || isSubagent(current)
      ? "empty"
      : await readQueue(api, agent.id);
    return {
      agent: current,
      lastUserMessageAt: laterTimestamp(current.lastUserMessageAt, tail.lastUserMessageAt),
      queue,
      recovering: recoveringFor(current, settings.resumeOnStartup),
      turnActive: hasTurnStartedSince(current.id, current.provider, since) || isSettlingTurn(current.id, current.provider),
      timelineUnavailable: !tail.ok,
    };
  }

  return {
    onSessionOpened,
    onTurnStarted,
    beginTurnEnd,
    onAgentClosed,
    onAgentArchived,
    launchFor,
    beginSend,
    readTimeline,
    turnSequence,
    isHoldingDelivery,
    observeForDelivery,
  };
}
