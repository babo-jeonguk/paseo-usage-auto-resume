import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";

export interface DaemonConfig {
  readonly providers: Readonly<Record<string, unknown>>;
}

export type AgentRead =
  | { kind: "found"; agent: PaseoAgent; project?: { projectName?: string | null; workspaceName?: string | null } | null }
  | { kind: "missing"; agent: null }
  | { kind: "unreadable"; agent: null; cause: unknown };

export type SendResult = { sent: true } | { sent: false; cause: unknown };

export interface Paseo {
  agent(agentId: string): Promise<AgentRead>;
  tail(agentId: string): Promise<AgentTimelineEntry[]>;
  /** Hook payloads lack the workspace's flag, so callers pass the agent they read. */
  isBackground(agent: Pick<PaseoAgent, "background" | "workspaceId">): Promise<boolean>;
  configuration(): Promise<{ readonly config: DaemonConfig }>;
  scanCandidates(): Promise<{ readonly entries: ReadonlyArray<{ readonly agent: PaseoAgent }> }>;
  providers(): Promise<{ readonly entries: ReadonlyArray<{ provider: string; label?: string | null; enabled?: boolean }> }>;
  labels(): Promise<Map<string, string>>;
  /**
   * Paseo is asked before the method returns, so nothing can come between the caller's last check and the send.
   * A send cut by a closed connection may already have gone: it rejects, and is never answered as not sent.
   */
  sendContinue(agentId: string, text: string): Promise<SendResult>;
}
