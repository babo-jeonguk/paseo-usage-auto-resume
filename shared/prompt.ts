export const DEFAULT_CONTINUE_PROMPT =
  "Continue the unfinished work from where it stopped. " +
  "Resume each subagent that stopped partway with its existing ID, and have it continue from its saved progress. " +
  "Don't redo finished work, interrupt anything still running, or restart what the user canceled. " +
  "If a subagent can't be resumed, say so.";

export const NOTE_MAX_CHARS = 2000;
