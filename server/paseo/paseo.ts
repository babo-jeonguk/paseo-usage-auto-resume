import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";

/** Only what this plugin reads; `provider-config.ts` interprets a provider's entry. */
export interface DaemonConfig {
  readonly providers: Readonly<Record<string, unknown>>;
}

export type AgentRead =
  | { kind: "found"; agent: PaseoAgent; project?: { projectName?: string | null; workspaceName?: string | null } | null }
  | { kind: "missing"; agent: null }
  | { kind: "unreadable"; agent: null; cause: unknown };

export type SendResult = { sent: true } | { sent: false; cause: unknown };

/**
 * What one hook, request or tick asks of Paseo. Every call is a fresh read, started before the method returns.
 * A closed connection rejects with its original error, and the edge of the operation stops there. Any other failure is
 * part of the answer, unless the method says that it rejects.
 */
export interface Paseo {
  agent(agentId: string): Promise<AgentRead>;
  /** Oldest first. A timeline that cannot be read is logged and counts as empty. */
  tail(agentId: string): Promise<AgentTimelineEntry[]>;
  /** Hook payloads lack the workspace's flag, so callers pass the agent they read. */
  isBackground(agent: Pick<PaseoAgent, "background" | "workspaceId">): Promise<boolean>;
  /**
   * Rejects when it cannot be read. Questions that must agree, such as a provider's CLI and its environment, share one
   * answer.
   */
  configuration(): Promise<{ readonly config: DaemonConfig }>;
  /** Rejects when they cannot be listed. */
  scanCandidates(): Promise<{ readonly entries: ReadonlyArray<{ readonly agent: PaseoAgent }> }>;
  /** Rejects when they cannot be read. */
  providers(): Promise<{ readonly entries: ReadonlyArray<{ provider: string; label?: string | null; enabled?: boolean }> }>;
  labels(): Promise<Map<string, string>>;
  /**
   * Paseo is asked before the method returns, so nothing can come between the caller's last check and the send.
   * A send cut by a closed connection may already have gone: it rejects, and is never answered as not sent.
   */
  sendContinue(agentId: string, text: string): Promise<SendResult>;
}
