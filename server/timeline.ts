import type { AgentTimelineEntry, AgentTimelineItem } from "./paseo-types";

/** A preceding provider row shows the notification turn starts within the tail. */
export function isNotificationOnlyTurn(timeline: readonly AgentTimelineEntry[], turnId: string | null): boolean {
  if (!turnId?.trim()) return false;
  const providerRows = timeline.filter(({ item }) => item.type !== "plugin");
  const start = providerRows.findIndex((entry) => entry.turnId === turnId);
  return start > 0 && providerRows.slice(start).every(({ turnId: rowTurnId, item }) =>
    rowTurnId === turnId && item.type === "tool_call" && item.name === "task_notification" &&
    item.metadata?.synthetic === true && item.metadata?.source === "claude_task_notification");
}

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
 * Whether the user sent a prompt after `since`, by the rows Paseo recorded as prompts were
 * submitted. Paseo 0.19.0 and 0.19.1 save that row before the agent record, so a crash can leave
 * `lastUserMessageAt` at the previous prompt. Only rows that carry the client's message ID count:
 * a row Paseo rebuilt from the provider's history after a restart has none, and is stamped with
 * the time of the rebuild. `since` is when the plugin saw a stop, on the daemon host's clock like
 * the rows. Paseo sets `lastUserMessageAt` and stamps the row separately (0.18 sets the message
 * time first, 0.19 stamps the row first), so the two are never compared with each other.
 */
export function promptRecordedAfter(timeline: readonly AgentTimelineEntry[], since: string): boolean {
  const after = Date.parse(since);
  return timeline.some(({ item, timestamp }) => item.type === "user_message" && !!item.clientMessageId && Date.parse(timestamp) > after);
}
