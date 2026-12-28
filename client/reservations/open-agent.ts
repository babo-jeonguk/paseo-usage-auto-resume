/** The oldest supported SDK types do not list `focusHost` and `supportsFocusHost`. */
interface AgentNavigation {
  readonly supportsFocusHost?: boolean;
  openAgent(input: { agentId: string; focusHost?: boolean }): void;
}

export function agentOpener(navigation: AgentNavigation | undefined): ((agentId: string) => void) | undefined {
  if (!navigation) return undefined;
  // Delete this line once Paseo 0.18 is the oldest supported version.
  if (!navigation.supportsFocusHost) return (agentId) => navigation.openAgent({ agentId });
  return (agentId) => navigation.openAgent({ agentId, focusHost: true });
}
