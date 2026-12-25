const PARENT_AGENT_LABEL = "paseo.parent-agent-id";

/** A blank label or ID, as in an older record or from another plugin, does not make a subagent. */
export function isSubagent(agent: {
  labels?: Readonly<Record<string, string>> | null;
  parentAgentId?: string | null;
}): boolean {
  return !!agent.labels?.[PARENT_AGENT_LABEL]?.trim() || !!agent.parentAgentId?.trim();
}
