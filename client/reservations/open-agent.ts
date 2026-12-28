/** COMPAT(focusHost): added in v0.17.0, remove once floor >= v0.17.0. Older SDK types do not list these fields. */
interface AgentNavigation {
  readonly supportsFocusHost?: boolean;
  openAgent(input: { agentId: string; focusHost?: boolean }): void;
}

export function agentOpener(navigation: AgentNavigation | undefined): ((agentId: string) => void) | undefined {
  if (!navigation) return undefined;
  // COMPAT(focusHost): added in v0.17.0, remove once floor >= v0.17.0.
  if (!navigation.supportsFocusHost) return (agentId) => navigation.openAgent({ agentId });
  return (agentId) => navigation.openAgent({ agentId, focusHost: true });
}
