import type { AgentTimelineEntry, AgentTimelineItem, PaseoAgent } from "./paseo-types";

/**
 * Read the final provider message, ignoring rows appended by other plugins. Join only
 * chunks with the same non-empty message ID; provider activity still ends the message.
 */
export function closingAssistantText(timeline: readonly AgentTimelineItem[]): string {
  let index = timeline.length - 1;
  while (index >= 0 && timeline[index]?.type === "plugin") index--;
  const last = timeline[index];
  if (last?.type !== "assistant_message") return "";
  let text = last.text;
  if (!last.messageId) return text;
  for (index--; index >= 0; index--) {
    const item = timeline[index];
    if (item?.type === "plugin") continue;
    if (item?.type !== "assistant_message" || item.messageId !== last.messageId) break;
    text = item.text + text;
  }
  return text;
}

/**
 * When the user last sent a message, by the agent's `lastUserMessageAt` or a later prompt row
 * Paseo recorded as it was submitted. Paseo 0.19.0 and 0.19.1 save a prompt's row before the
 * agent record, so a crash can leave the record at the previous prompt. Only rows that carry the
 * client's message ID count: a row Paseo rebuilt from the provider's history after a restart has
 * none, and is stamped with the time of the rebuild.
 */
export function lastMessageAt(agent: Pick<PaseoAgent, "lastUserMessageAt">, timeline: readonly AgentTimelineEntry[]): string | null {
  let latest = agent.lastUserMessageAt ?? null;
  for (const { item, timestamp } of timeline) {
    if (item.type !== "user_message" || !item.clientMessageId || Number.isNaN(Date.parse(timestamp))) continue;
    if (latest === null || Date.parse(timestamp) > Date.parse(latest)) latest = timestamp;
  }
  return latest;
}
