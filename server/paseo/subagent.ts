const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

export function isSubagent(agent: {
  labels?: Readonly<Record<string, string>> | null;
  parentAgentId?: string | null;
}): boolean {
  return !!agent.labels?.[PARENT_AGENT_LABEL]?.trim() || !!agent.parentAgentId?.trim();
}
