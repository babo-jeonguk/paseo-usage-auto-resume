import type { PluginHandlerContext } from "@getpaseo/plugin/server";

// Paseo provides only `@getpaseo/plugin` to installed plugins, so every other Paseo type must be derived from that
// package.
type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoAgent = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>
>["agent"];
type TimelineRead = Awaited<
  ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>
>;
export type AgentTimelineEntry = TimelineRead["entries"][number];
export type AgentTimelineItem = AgentTimelineEntry["item"];

export function subscriptionModel(
  agent: Pick<PaseoAgent, "model" | "runtimeInfo">,
): string | undefined {
  const nonEmpty = (value: unknown): string | undefined =>
    typeof value === "string" && value ? value : undefined;
  return nonEmpty(agent.runtimeInfo?.model) ?? nonEmpty(agent.model);
}

export const titleOf = (agent: Pick<PaseoAgent, "title">): string | null =>
  agent.title?.trim() || null;
