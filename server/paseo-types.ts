import type { PluginHandlerContext } from "@getpaseo/plugin/server";

// Paseo provides only @getpaseo/plugin to installed plugins, so derive the rest from it.
export type PaseoApi = PluginHandlerContext["paseo"];
export type ResumerApi = Pick<PaseoApi, "agents" | "config" | "providers" | "workspaces">;
export type PaseoAgent = NonNullable<
  Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>
>["agent"];
// A turn's end no longer carries a timeline, so take the item type from the timeline read the
// plugin uses instead.
type TimelineRead = Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["timeline"]["refetch"]>>;
export type AgentTimelineEntry = TimelineRead["entries"][number];
export type AgentTimelineItem = AgentTimelineEntry["item"];

/** The model Paseo reports the agent running: the runtime's when a non-empty string, else the configured one. */
export function subscriptionModel(agent: Pick<PaseoAgent, "model" | "runtimeInfo">): string | undefined {
  const nonEmpty = (value: unknown): string | undefined => typeof value === "string" && value ? value : undefined;
  return nonEmpty(agent.runtimeInfo?.model) ?? nonEmpty(agent.model);
}

/** An agent's title, or null when it is blank. */
export const titleOf = (agent: Pick<PaseoAgent, "title">): string | null => agent.title?.trim() || null;
