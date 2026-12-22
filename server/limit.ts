import type { AgentTimelineItem } from "./paseo-types";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { closingAssistantText, type LiveTurnView } from "./timeline";

// Reset-time parsing follows panrafal/paseo-plugins chat-resume (shared/usage.ts, MIT) and
// keefeere/paseo-continuity (server/classify.ts, MIT); detection is narrowed to limits that renew.

/** Phrases providers use when a subscription usage window or rate limit stopped the turn. */
const LIMIT_PATTERNS = [
  /you(?:'|’)?ve (?:hit|reached) your (?:usage |session |weekly |daily |5-hour |five-hour )?limit/i,
  /(?:usage|session|5-hour|five-hour|weekly|rate) limit (?:has been )?(?:reached|exceeded|hit)/i,
  /usage_limit_(?:reached|exceeded)/i,
  /rate_limit_(?:exceeded|error)/i,
  /quota (?:has been )?(?:reached|exceeded|exhausted)/i,
  /resource[_ ]exhausted/i,
  /too many requests/i,
];

/** Context overflow and billing stops never renew on a clock, so they are not usage limits. */
const NOT_A_LIMIT = [
  /context[ _-](?:length|window)/i,
  /(?:prompt|input) is too long/i,
  /maximum context/i,
  /too many (?:input )?tokens/i,
  /insufficient[_ ]quota|credit balance|billing/i,
  /credit_balance_exhausted|prepaid|prepay|payment[_ ]required|insufficient (?:funds|credits)/i,
];

const TEMPORARY_SERVER_THROTTLE = /\bserver\s+is\s+temporarily\s+limiting\s+requests\s*\(\s*not\s+your\s+usage\s+limit\s*\)/i;

// Credits and spending notices are limit stops too; the usage windows decide when to continue.
const CREDIT_NOTICE = /your workspace is out of credits|you(?:'|’)?re out of usage credits|your AI credits balance is too low|(?:you hit|you(?:'|’)?ve (?:hit|reached)) your .{0,60}(?:spend(?:ing)? (?:cap|limit)|budget)|(?:spend(?:ing)? (?:cap|limit)|shared budget) (?:has been )?(?:reached|exceeded|exhausted)/i;

/** Provider notices are short. Longer text that merely mentions a limit is ordinary output. */
const NOTICE_MAX_CHARS = 800;

/** Explicit renewable-limit codes; a generic HTTP 429 can also mean a billing stop. */
const LIMIT_CODES = new Set([
  "rate_limit", "rate_limit_exceeded", "rate_limit_error", "usage_limit_reached", "usage_limit_exceeded", "usagelimitexceeded",
]);

export interface LimitStop {
  /** Reset instant stated by the provider, or null when the notice has none. */
  resetAt: Date | null;
}

export function isLimitNotice(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > NOTICE_MAX_CHARS) return false;
  if (TEMPORARY_SERVER_THROTTLE.test(trimmed)) return false;
  if (NOT_A_LIMIT.some((pattern) => pattern.test(trimmed))) return false;
  return LIMIT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/** Items after the latest user message: the turn that just ended. */
function latestTurn(timeline: readonly AgentTimelineItem[]): readonly AgentTimelineItem[] {
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    if (timeline[index]?.type === "user_message") return timeline.slice(index + 1);
  }
  return timeline;
}

function errorAndWarningTexts(items: readonly AgentTimelineItem[]): string[] {
  const texts: string[] = [];
  for (const item of items) {
    if (item.type === "error") texts.push(item.message);
    else if (item.type === "notification" && item.level !== "info") texts.push(item.message);
  }
  return texts;
}

/** Detects a turn stopped by a usage/rate limit. Canceled turns and ordinary failures are null. */
export function detectLimitStop(
  outcome: PluginTurnOutcome,
  timeline: readonly AgentTimelineItem[],
  observedAt: Date,
  view?: LiveTurnView,
): LimitStop | null {
  if (outcome.kind === "canceled") return null;
  if (outcome.kind === "failed" && /insufficient_quota|credit_balance_exhausted|billing_error|payment_required|context_length_exceeded/i.test(outcome.error.code ?? "")) return null;
  if (outcome.kind === "failed" && TEMPORARY_SERVER_THROTTLE.test(outcome.error.message)) return null;
  const turn = view ? view.items : latestTurn(timeline);
  const closing = view ? view.closing : closingAssistantText(turn);
  const timelineTexts = [...errorAndWarningTexts(turn), closing];
  const outcomeText = outcome.kind === "failed" ? outcome.error.message : null;
  const texts = outcomeText !== null ? [outcomeText, ...timelineTexts] : timelineTexts;
  const creditNotices = texts.filter((text) => text.trim().length <= NOTICE_MAX_CHARS && CREDIT_NOTICE.test(text));
  if (creditNotices.length) {
    return { resetAt: creditNotices.map((text) => parseResetAt(text, observedAt)).find((resetAt) => resetAt !== null) ?? null };
  }
  if (outcome.kind === "failed" && LIMIT_CODES.has(outcome.error.code?.toLowerCase() ?? "")) {
    // Provider codes are more authoritative than wording or notice length. Billing and
    // context errors still take precedence over generic provider rate-limit classification.
    if (NOT_A_LIMIT.some((pattern) => pattern.test(outcome.error.message))) return null;
    const resetAt = statedRenewal([outcome.error.message], observedAt);
    if (resetAt === undefined && view) {
      const fromView = view.identified
        ? statedRenewal(timelineTexts.filter(isLimitNotice), observedAt) ?? null
        : null;
      return { resetAt: fromView };
    }
    return { resetAt: resetAt ?? null };
  }
  const matched = texts.filter(isLimitNotice);
  if (matched.length === 0) return null;
  for (const text of matched) {
    const resetAt = parseResetAt(text, observedAt);
    if (resetAt) return { resetAt };
  }
  return { resetAt: null };
}

const UNIT_MS: Record<string, number> = {
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  day: 86_400_000,
  days: 86_400_000,
};

const UNIT = "(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|[smh])";
const DURATION = new RegExp("^(?:\\s*(?:,|and)?\\s*\\d+(?:\\.\\d+)?\\s*" + UNIT + "(?![a-z]))+", "i");

const ISO_INSTANT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})\b/i;
const CLOCK_TIME = /(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([^)]+)\))?/i;
const STATED_ISO_INSTANT = new RegExp("^" + ISO_INSTANT.source, "i");
const STATED_CLOCK_TIME = new RegExp("^" + CLOCK_TIME.source, "i");
const STATED_DATE = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*|\s+)\d{4}(?:\s+\d{1,2}:\d{2}(?:\s*[ap]m)?)?\b/i;
// What every renewal rule reads as a cue. Each rule adds its own prepositions, boundaries and colon
// handling; `retry` counts only before a duration or in a structured error.
const RENEWAL_CUE_SOURCE = "(?:resets?|renews?|try again|available again)";
const CLOCK_RESET = new RegExp(`${RENEWAL_CUE_SOURCE}(?:\\s+(?:at|after|until))?\\s+` + CLOCK_TIME.source, "i");
const RENEWAL_CUE = new RegExp(`\\b(${RENEWAL_CUE_SOURCE}|retry)\\b(?:\\s*:\\s*|\\s+)`, "gi");
const RELATIVE_RESET = new RegExp(`(?:${RENEWAL_CUE_SOURCE}|retry)\\s+(?:in|after)\\s+`, "i");
const DATED_RESET = new RegExp(`${RENEWAL_CUE_SOURCE}(?:\\s+(?:at|on|after))?\\s+([^\\n.(]{4,80})`, "i");
const REPEATED_CUE = new RegExp("^" + RENEWAL_CUE.source, "i");
const RENEWAL_ALTERNATIVE = /^[ \t]+or[ \t]+/i;
const RENEWAL_END = /^[ \t]*(?:$|\r?\n|[!?;·"]|\.(?!\d))/;

/**
 * A structured provider error is long and diagnostic, so its stated renewal must be unambiguous:
 * every marked time has to agree. Missing is undefined so a conflicting final error (null) cannot
 * fall back to a timeline notice.
 */
function statedRenewal(texts: readonly string[], observedAt: Date): Date | null | undefined {
  let reset: Date | undefined;
  for (const text of texts) {
    for (const candidate of renewalTimes(text, observedAt)) {
      if (!candidate || !Number.isFinite(candidate.getTime())) return null;
      if (reset && candidate.getTime() !== reset.getTime()) return null;
      reset = candidate;
    }
  }
  return reset;
}

function* renewalTimes(text: string, observedAt: Date): Generator<Date | null> {
  for (const [, value] of text.matchAll(/\bClaude AI usage limit reached\|(\d{10,13})\b/gi)) {
    yield epochInstant(Number(value));
  }
  for (const marker of text.matchAll(RENEWAL_CUE)) {
    // "Retry in 2 hours" is an instruction. "Last retry at …" can describe diagnostics.
    let allowAbsolute = marker[1]!.toLowerCase() !== "retry";
    const following = text.slice(marker.index + marker[0].length);
    let time = renewalValue(following, observedAt, allowAbsolute, false);
    while (time) {
      const alternative = RENEWAL_ALTERNATIVE.exec(time.rest);
      if (!alternative && !RENEWAL_END.test(time.rest)) {
        yield null;
        break;
      }
      yield time.instant;
      if (!alternative) break;
      const next = time.rest.slice(alternative[0].length);
      const cue = REPEATED_CUE.exec(next);
      if (cue) allowAbsolute = cue[1]!.toLowerCase() !== "retry";
      time = renewalValue(next.slice(cue?.[0].length ?? 0), observedAt, allowAbsolute, !cue && time.relative);
      if (!time) yield null;
    }
  }
}

function renewalValue(text: string, observedAt: Date, allowAbsolute: boolean, inheritDuration: boolean) {
  const relative = /^(in|after)\s+/i.exec(text);
  const durationText = relative ? text.slice(relative[0].length) : text;
  if (relative || inheritDuration) {
    const duration = durationPrefix(durationText, observedAt);
    if (duration) return { ...duration, relative: true };
  }
  if (!allowAbsolute || relative?.[1]?.toLowerCase() === "in") return null;
  const value = text.replace(/^(?:at|on|after|until)\s+/i, "");
  const iso = STATED_ISO_INSTANT.exec(value);
  if (iso) return { instant: new Date(iso[0]), rest: value.slice(iso[0].length), relative: false };
  const clock = STATED_CLOCK_TIME.exec(value);
  if (clock) {
    const hour = Number(clock[1]);
    const zone = clock[4];
    const instant = hour >= 1 && hour <= 12 && (!zone || isValidTimeZone(zone.trim())) ? clockInstant(clock, observedAt) : null;
    return { instant, rest: value.slice(clock[0].length), relative: false };
  }
  const date = STATED_DATE.exec(value);
  return date ? { instant: datedInstant(date[0]), rest: value.slice(date[0].length), relative: false } : null;
}

/**
 * Extracts the renewal instant from a limit notice. A notice is short, so one time is taken by
 * a fixed order of forms (epoch, duration, then a stated time) without asking others to agree; that
 * is why it stays apart from `statedRenewal`.
 */
export function parseResetAt(text: string, observedAt: Date): Date | null {
  return epochResetAt(text) ?? relativeResetAt(text, observedAt) ?? absoluteResetAt(text, observedAt);
}

/** Claude's legacy `Claude AI usage limit reached|1759300000`. */
function epochResetAt(text: string): Date | null {
  const epoch = /\|(\d{10,13})\b/.exec(text);
  return epoch ? epochInstant(Number(epoch[1])) : null;
}

function epochInstant(value: number): Date {
  return new Date(value < 1e12 ? value * 1_000 : value);
}

function relativeResetAt(text: string, observedAt: Date): Date | null {
  const marker = RELATIVE_RESET.exec(text);
  const duration = marker ? durationPrefix(text.slice(marker.index + marker[0].length), observedAt) : null;
  return duration ? duration.instant : null;
}

// Only the duration right after the marker ("2 hours 13 minutes", "6h53m44s"); later digits,
// such as a request ID, are not part of it.
function durationPrefix(text: string, observedAt: Date): { instant: Date | null; rest: string } | null {
  const duration = DURATION.exec(text);
  return duration ? { instant: durationInstant(duration[0], observedAt), rest: text.slice(duration[0].length) } : null;
}

function durationInstant(duration: string, observedAt: Date): Date | null {
  const units = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*${UNIT}`, "gi");
  let totalMs = 0;
  for (let match = units.exec(duration); match; match = units.exec(duration)) {
    totalMs += Number(match[1]) * (UNIT_MS[match[2]!.toLowerCase()] ?? 0);
  }
  return totalMs > 0 ? new Date(observedAt.getTime() + totalMs) : null;
}

function absoluteResetAt(text: string, observedAt: Date): Date | null {
  const iso = ISO_INSTANT.exec(text);
  if (iso) {
    const parsed = new Date(iso[0]);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  const clock = clockResetAt(text, observedAt);
  if (clock) return clock;
  // Codex weekly: "try again at Oct 9th, 2026 4:13 AM". Date.parse rejects ordinal suffixes.
  const dated = DATED_RESET.exec(text);
  const instant = dated && datedInstant(dated[1]!);
  return instant && instant.getTime() > observedAt.getTime() ? instant : null;
}

function datedInstant(text: string): Date {
  return new Date(Date.parse(text.trim().replace(/(\d)(?:st|nd|rd|th)\b/gi, "$1")));
}

/** "resets 3pm (Asia/Seoul)", "try again at 6:03 AM": the next such wall-clock time. */
function clockResetAt(text: string, observedAt: Date): Date | null {
  const clock = CLOCK_RESET.exec(text);
  return clock ? clockInstant(clock, observedAt) : null;
}

function clockInstant(clock: RegExpExecArray, observedAt: Date): Date | null {
  let hour = Number(clock[1]) % 12;
  if (clock[3]!.toLowerCase() === "pm") hour += 12;
  const minute = Number(clock[2] ?? 0);
  if (hour > 23 || minute > 59) return null;
  const timeZone = clock[4]?.trim();
  if (timeZone && isValidTimeZone(timeZone)) return nextClockInTimeZone(observedAt, hour, minute, timeZone);
  const candidate = new Date(observedAt);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= observedAt.getTime()) candidate.setDate(candidate.getDate() + 1);
  return candidate;
}

function isValidTimeZone(timeZone: string): boolean {
  try {
    Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function partsInTimeZone(date: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]),
  ) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
  return parts;
}

function zonedDate(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): Date {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsetMs = (date: Date) => {
    const parts = partsInTimeZone(date, timeZone);
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - date.getTime();
  };
  const corrected = utcGuess - offsetMs(new Date(utcGuess));
  return new Date(utcGuess - offsetMs(new Date(corrected)));
}

function nextClockInTimeZone(observedAt: Date, hour: number, minute: number, timeZone: string): Date {
  const today = partsInTimeZone(observedAt, timeZone);
  const candidate = zonedDate(timeZone, today.year, today.month, today.day, hour, minute);
  if (candidate.getTime() > observedAt.getTime()) return candidate;
  const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1, 12));
  return zonedDate(
    timeZone,
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    hour,
    minute,
  );
}
