import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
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

/** What one turn left as evidence, chosen once by the path that knows which turn it is. */
export interface TurnEvidence {
  readonly outcome: PluginTurnOutcome;
  /** Provider rows carry turn IDs, so only rows of the exact turn can be its evidence. */
  readonly identified: boolean;
  /** The message of each error row and each non-info notification row, in timeline order. */
  readonly notices: readonly string[];
  /** The closing assistant text of this turn's final output, or empty when it is not final. */
  readonly closing: string;
}

/** The evidence the latest tail holds about one ended turn, separate from whether to admit it. */
export interface LiveTurnView extends TurnEvidence {
  /** A newer turn or later prompt follows this turn in the tail. */
  readonly stale: boolean;
  /** A nonblank provider row of the exact hooked turn is present in this tail. */
  readonly present: boolean;
  /** A provider row precedes that first exact row, so the turn is not clipped at the tail boundary. */
  readonly preceded: boolean;
}

const nonblank = (value: string | null | undefined): value is string => !!value && value.trim() !== "";

/** The rows after the latest user prompt, or all rows when there is none. */
function afterLatestPrompt<T>(rows: readonly T[], typeOf: (row: T) => string): T[] {
  const promptIndex = rows.findLastIndex((row) => typeOf(row) === "user_message");
  return rows.slice(promptIndex + 1);
}

function noticesOf(items: readonly AgentTimelineItem[]): string[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type === "error") texts.push(item.message);
    else if (item.type === "notification" && item.level !== "info") texts.push(item.message);
  }
  return texts;
}

/** The evidence of the latest prompt's turn when no turn ID is known. */
export function latestPromptEvidence(
  outcome: PluginTurnOutcome,
  items: readonly AgentTimelineItem[] = [],
): TurnEvidence {
  const turnItems = afterLatestPrompt(items, (item) => item.type);
  return { outcome, identified: false, notices: noticesOf(turnItems), closing: closingAssistantText(turnItems) };
}

/**
 * Reads the latest tail for one ended turn. Tails without turn IDs keep the legacy latest-prompt
 * rule. With IDs, rows of the exact hooked turn are used after its latest prompt; a foreign
 * provider row or a submitted untagged prompt after the turn's first row makes the view stale.
 * Closing output is never joined across unknown rows or promoted past later provider activity.
 */
export function liveTurnView(
  entries: readonly AgentTimelineEntry[],
  turnId: string | null | undefined,
  outcome: PluginTurnOutcome,
): LiveTurnView {
  const providerRows = entries.filter(({ item }) => item.type !== "plugin");
  const hookTurnId = nonblank(turnId) ? turnId : null;
  const rowTurn = (entry: AgentTimelineEntry): string | null => nonblank(entry.turnId) ? entry.turnId : null;
  const identified = providerRows.some((entry) => rowTurn(entry) !== null);
  if (!identified) {
    return {
      ...latestPromptEvidence(outcome, providerRows.map(({ item }) => item)),
      stale: false,
      present: false,
      preceded: false,
    };
  }
  if (hookTurnId === null) {
    const stale = providerRows.some(({ item, turnId: rowId }) =>
      item.type === "user_message" && nonblank(rowId));
    return { outcome, identified: true, stale, present: false, preceded: false, notices: [], closing: "" };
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
  const items = afterLatestPrompt(providerRows, ({ item }) => item.type)
    .filter((entry) => rowTurn(entry) === hookTurnId)
    .map(({ item }) => item);
  const suffixStart = providerRows.findLastIndex((entry) => rowTurn(entry) !== hookTurnId) + 1;
  const closing = closingAssistantText(providerRows.slice(suffixStart).map(({ item }) => item));
  return {
    outcome,
    identified: true,
    stale,
    present: anchor !== -1,
    preceded: anchor > 0,
    notices: noticesOf(items),
    closing,
  };
}

/**
 * Read the final provider message, ignoring rows appended by other plugins. Join only
 * chunks with the same non-empty message ID; provider activity still ends the message.
 */
function closingAssistantText(timeline: readonly AgentTimelineItem[]): string {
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
