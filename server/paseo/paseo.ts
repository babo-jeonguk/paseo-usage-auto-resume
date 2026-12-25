import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";

/** The daemon configuration as far as this plugin reads it; `provider-config.ts` interprets a provider's entry. */
export interface DaemonConfig {
  readonly providers: Readonly<Record<string, unknown>>;
}

/** What one agent read observed: the agent and its project, its absence, or an ordinary failure to read it. */
export type AgentRead =
  | { kind: "found"; agent: PaseoAgent; project?: { projectName?: string | null; workspaceName?: string | null } | null }
  | { kind: "missing"; agent: null }
  | { kind: "unreadable"; agent: null; cause: unknown };

/** Whether Paseo took a continue; `cause` is what kept it from doing so. */
export type SendResult = { sent: true } | { sent: false; cause: unknown };

/**
 * What the plugin asks of Paseo, over the connection of one hook, request or tick. Every call is a
 * fresh read, started before the method returns. A closed connection is a fact about the session, not
 * about what was asked, so every method rejects with its original error, and the edge of the operation
 * stops there. Whatever else can fail is part of the answer, except where a method says that it rejects.
 */
export interface Paseo {
  agent(agentId: string): Promise<AgentRead>;
  /** The latest timeline items, oldest first. A timeline that cannot be read is reported and counts as empty. */
  tail(agentId: string): Promise<AgentTimelineEntry[]>;
  /**
   * Whether Paseo hides the agent as background: its own flag, else its workspace's, read only then.
   * Hook payloads lack the workspace's, so callers pass the agent they read. A workspace that cannot
   * be read counts as not background and is reported once for the plugin's lifetime.
   */
  isBackground(agent: Pick<PaseoAgent, "background" | "workspaceId">): Promise<boolean>;
  /**
   * The configuration as it is now; rejects when it cannot be read. One answer serves every question
   * that must agree, such as the CLI of all scanned agents, or a provider's CLI and its environment.
   */
  configuration(): Promise<{ readonly config: DaemonConfig }>;
  /** The latest agents that a limit may have stopped, background ones included; rejects when they cannot be listed. */
  scanCandidates(): Promise<{ readonly entries: ReadonlyArray<{ readonly agent: PaseoAgent }> }>;
  /** Every provider Paseo knows; rejects when they cannot be read. */
  providers(): Promise<{ readonly entries: ReadonlyArray<{ provider: string; label?: string | null; enabled?: boolean }> }>;
  /** Each provider's current name in Paseo; one without a name, or an unreadable list, is left out. */
  labels(): Promise<Map<string, string>>;
  /**
   * Continues the agent. Paseo is asked before the method returns, so nothing can come between the
   * caller's last check and the send. A send cut by a closed connection may already have gone: it
   * rejects, and is never answered as not sent.
   */
  sendContinue(agentId: string, text: string): Promise<SendResult>;
}
