import { DEFAULT_CONTINUE_PROMPT } from "../../shared/prompt";

/** Neutral wording cannot echo a provider stop notice. */
const OVERLOAD_CONTINUE_PROMPT =
  "The previous turn ended early because of a temporary service interruption. " +
  "Review existing edits, tool results, and subagent progress before continuing. " +
  DEFAULT_CONTINUE_PROMPT;

const NOTE_HEADING = "Additional instructions from the user for this continue:";

export function continuePrompt(input: { custom: string | null; note?: string; kind?: "overload" }): string {
  const body = input.kind === "overload" ? OVERLOAD_CONTINUE_PROMPT : input.custom ?? DEFAULT_CONTINUE_PROMPT;
  const note = input.note?.trim();
  return note ? `${body}\n\n${NOTE_HEADING}\n${note}` : body;
}
