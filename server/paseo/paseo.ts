import type { AgentTimelineEntry, PaseoAgent } from "./paseo-types";

export interface DaemonConfig {
  readonly providers: Readonly<Record<string, unknown>>;
}

export type AgentRead =
  | {
      kind: "found";
      agent: PaseoAgent;
      project?: { projectName?: string | null; workspaceName?: string | null } | null;
    }
  | { kind: "missing"; agent: null }
  | { kind: "unreadable"; agent: null; cause: unknown };

export type SendResult = { sent: true } | { sent: false; cause: unknown };

export interface Paseo {
  agent(agentId: string): Promise<AgentRead>;
  tail(agentId: string): Promise<AgentTimelineEntry[]>;
  /**
   * The agent in a Paseo hook lacks the workspace's background flag, so callers must pass an agent they have read, not
   * the one from the hook.
   */
  isBackground(agent: Pick<PaseoAgent, "background" | "workspaceId">): Promise<boolean>;
  configuration(): Promise<{ readonly config: DaemonConfig }>;
  scanCandidates(): Promise<{ readonly entries: ReadonlyArray<{ readonly agent: PaseoAgent }> }>;
  providers(): Promise<{
    readonly entries: ReadonlyArray<{
      provider: string;
      label?: string | null;
      enabled?: boolean;
      instanceSettings?: {
        values?: Readonly<Record<string, unknown>>;
        secretStatus?: Readonly<Record<string, boolean>>;
      };
    }>;
  }>;
  labels(): Promise<Map<string, string>>;
  /**
   * Paseo's `send` must be called before the first `await`, so that nothing can change between the caller's last check
   * and the send. A send cut off by a closed connection must reject, not answer `sent: false`: the continue may already
   * have been delivered.
   */
  sendContinue(agentId: string, text: string): Promise<SendResult>;
}
