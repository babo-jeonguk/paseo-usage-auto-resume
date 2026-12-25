import type { HistoryEntry, HistoryOutcome, HistoryReason } from "../../shared/rpc";
import { MAX_ATTEMPTS, RETRY_DELAYS_MS } from "../../shared/schedule";

const CANCEL_REASONS: Partial<Record<HistoryReason, string>> = {
  turn_started: "turn started",
  new_message: "a newer message",
  turn_finished: "turn finished",
  agent_missing: "agent not found",
  archived: "agent archived",
  provider_changed: "provider changed",
  model_changed: "model changed",
  agent_busy: "agent was busy",
  permission: "waiting for permission",
  account_changed: "account changed",
  api_route: "API billing route",
  provider_off: "provider turned off",
  background_off: "background agents turned off",
  unsupported_cli: "unsupported CLI",
  overload_off: "overload retry turned off",
  subagent: "subagent managed by parent",
};

/** One line for how a reservation ended, e.g. "Canceled · a newer message", naming Resume now when it started it. */
export function historyLabel(entry: Pick<HistoryEntry, "outcome" | "reason" | "trigger" | "kind">): string {
  const label = outcomeLabel(entry);
  return entry.trigger === "manual" ? `${label} · Resume now` : label;
}

export function outcomeLabel(entry: Pick<HistoryEntry, "outcome" | "reason" | "kind">): string {
  switch (entry.outcome) {
    case "continued":
      return entry.kind === "overload" ? "Continued · after overload" : "Continued";
    case "send_failed":
      return "Couldn’t send the continue";
    case "skipped":
      return "Skipped · turned off";
    case "interrupted":
      return "Dropped · interrupted by a restart";
    case "gave_up":
      if (entry.reason === "overload_retries") return "Gave up · overload retries exhausted";
      // The bound counts limit and overload stops alike, so the label names neither.
      if (entry.reason === "attempts") return `Gave up · stopped ${MAX_ATTEMPTS} times in a row`;
      if (entry.reason === "retries") return `Gave up · stopped again after ${RETRY_DELAYS_MS.length} retries`;
      return "Gave up";
    case "canceled": {
      const why = entry.reason && CANCEL_REASONS[entry.reason];
      return why ? `Canceled · ${why}` : "Canceled";
    }
  }
}

const SUMMARY_WORDS: Array<[HistoryOutcome, string]> = [
  ["continued", "continued"],
  ["canceled", "canceled"],
  ["skipped", "skipped"],
  ["gave_up", "gave up"],
  ["send_failed", "failed"],
  ["interrupted", "dropped"],
];

/** Counts for the collapsed header, e.g. "2 continued · 1 canceled". */
export function historySummary(entries: ReadonlyArray<Pick<HistoryEntry, "outcome">>): string {
  return SUMMARY_WORDS.map(([outcome, word]) => {
    const count = entries.filter((entry) => entry.outcome === outcome).length;
    return count ? `${count} ${word}` : null;
  })
    .filter(Boolean)
    .join(" · ");
}

/** The date under every result's time, e.g. "Oct 22", since the list spans two days. */
export function historyDateLabel(iso: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}
