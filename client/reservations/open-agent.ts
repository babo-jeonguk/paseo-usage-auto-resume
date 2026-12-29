import type { PluginScreenProps } from "@getpaseo/plugin/client";

type AgentNavigation = Pick<NonNullable<PluginScreenProps["navigation"]>, "openAgent">;

export function agentOpener(navigation: AgentNavigation | undefined): ((agentId: string) => void) | undefined {
  if (!navigation) return undefined;
  return (agentId) => navigation.openAgent({ agentId, focusHost: true });
}
