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

/** The evidence the latest tail holds about one ended turn, separate from whether to admit it. */
export interface LiveTurnView {
  /** Provider rows carry turn IDs, so only rows of the exact turn can be its evidence. */
  identified: boolean;
  /** A newer turn or later prompt follows this turn in the tail. */
  stale: boolean;
  /** A nonblank provider row of the exact hooked turn is present in this tail. */
  present: boolean;
  /** A provider row precedes that first exact row, so the turn is not clipped at the tail boundary. */
  preceded: boolean;
  /** This turn's provider items after its latest prompt, and only those that may supply notices. */
  items: AgentTimelineItem[];
  /** The closing assistant text of this turn's final output, or empty when it is not final. */
  closing: string;
}

const nonblank = (value: string | null | undefined): value is string => !!value && value.trim() !== "";

/**
 * Reads the latest tail for one ended turn. Tails without turn IDs keep the legacy latest-prompt
 * rule. With IDs, rows of the exact hooked turn are used after its latest prompt; a foreign
 * provider row or a submitted untagged prompt after the turn's first row makes the view stale.
 * Closing output is never joined across unknown rows or promoted past later provider activity.
 */
export function liveTurnView(entries: readonly AgentTimelineEntry[], turnId: string | null | undefined): LiveTurnView {
  const providerRows = entries.filter(({ item }) => item.type !== "plugin");
  const hookTurnId = nonblank(turnId) ? turnId : null;
  const rowTurn = (entry: AgentTimelineEntry): string | null => nonblank(entry.turnId) ? entry.turnId : null;
  const identified = providerRows.some((entry) => rowTurn(entry) !== null);
  if (!identified) {
    const promptIndex = providerRows.findLastIndex(({ item }) => item.type === "user_message");
    const items = providerRows.slice(promptIndex + 1).map(({ item }) => item);
    return { identified: false, stale: false, present: false, preceded: false, items, closing: closingAssistantText(items) };
  }
  if (hookTurnId === null) {
    const stale = providerRows.some(({ item, turnId: rowId }) =>
      item.type === "user_message" && nonblank(rowId));
    return { identified: true, stale, present: false, preceded: false, items: [], closing: "" };
  }
  const anchor = providerRows.findIndex((entry) => rowTurn(entry) === hookTurnId);
  let stale = false;
  if (anchor === -1) {
    stale = providerRows.some(({ item, turnId: rowId }) =>
      item.type === "user_message" && nonblank(rowId) && rowId !== hookTurnId);
  } else {
    for (let index = anchor + 1; index < providerRows.length; index++) {
      const entry = providerRows[index]!;
      const rowId = rowTurn(entry);
      if (rowId === hookTurnId) continue;
      if (rowId !== null || entry.item.type === "user_message") {
        stale = true;
        break;
      }
    }
  }
  const promptIndex = providerRows.findLastIndex(({ item }) => item.type === "user_message");
  const items = providerRows.slice(promptIndex + 1)
    .filter((entry) => rowTurn(entry) === hookTurnId)
    .map(({ item }) => item);
  const suffixStart = providerRows.findLastIndex((entry) => rowTurn(entry) !== hookTurnId) + 1;
  const closing = closingAssistantText(providerRows.slice(suffixStart).map(({ item }) => item));
  return { identified: true, stale, present: anchor !== -1, preceded: anchor > 0, items, closing };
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
