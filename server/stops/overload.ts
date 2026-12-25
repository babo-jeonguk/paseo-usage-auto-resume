import type { UsageSource } from "../../shared/settings";
import type { TurnEvidence } from "./timeline";

const CODEX_CAPACITY = "Selected model is at capacity. Please try a different model.";
const CLAUDE_OVERLOAD = /^API Error: (?:529\b|Repeated 529 Overloaded errors\b|.*"type":"overloaded_error")/s;
const EXCLUDED = /context[ _-](?:length|window)|(?:prompt|input) is too long|maximum context|too many (?:input )?tokens|insufficient[_ ]quota|credit[_ ]balance|billing|payment|prepaid|prepay|insufficient (?:funds|credits)|authentication|unauthorized|invalid[_ ]api[_ ]key|permission[_ ]denied/i;

export function detectOverloadStop(turn: TurnEvidence, source: UsageSource): boolean {
  const { outcome, closing } = turn;
  if (outcome.kind === "canceled") return false;
  const code = outcome.kind === "failed" ? outcome.error.code ?? "" : "";
  const text = outcome.kind === "failed" ? outcome.error.message.trim() : source === "claude" ? closing.trim() : "";
  if ((!text && !code) || EXCLUDED.test(`${code} ${text}`)) return false;
  switch (source) {
    case "codex": return outcome.kind === "failed" && text === CODEX_CAPACITY;
    case "claude":
      if (outcome.kind === "failed" && code === "overloaded_error") return true;
      return text.length <= 300 && CLAUDE_OVERLOAD.test(text);
    case "antigravity":
      return outcome.kind === "failed" && (code === "MODEL_CAPACITY_EXHAUSTED" ||
        /^agent executor error: generating and executing: Error 503,/.test(text) && /\breason:MODEL_CAPACITY_EXHAUSTED\b/.test(text));
    case "opencode":
      return false;
  }
}
