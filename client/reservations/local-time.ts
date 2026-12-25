const pad = (value: number) => String(value).padStart(2, "0");

/** 24-hour wall clock in the device's time zone, like an alarm list. */
export function clockLabel(iso: string): string {
  const date = new Date(iso);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Days, hours and minutes left until `iso`, never less than the real wait; null once it is due.
 * Rounded up to the minute, and from a day on up to the hour, so a weekly reset reads "in 7d 1h", not "in 7d".
 */
function timeLeft(iso: string, now: number): { days: number; hours: number; minutes: number } | null {
  const total = Math.ceil((Date.parse(iso) - now) / 60_000);
  if (total <= 0) return null;
  if (total < 24 * 60) return { days: 0, hours: Math.floor(total / 60), minutes: total % 60 };
  const hours = Math.ceil(total / 60);
  return { days: Math.floor(hours / 24), hours: hours % 24, minutes: 0 };
}

/** Time left until `iso`: "in 25m", "in 2h 2m", then "in 1d 2h" from a day on. */
export function relativeLabel(iso: string, now: number): string {
  const left = timeLeft(iso, now);
  if (!left) return "now";
  return `in ${[left.days && `${left.days}d`, left.hours && `${left.hours}h`, left.minutes && `${left.minutes}m`].filter(Boolean).join(" ")}`;
}

const spokenUnit = (count: number, unit: string) => (count ? `${count} ${unit}${count === 1 ? "" : "s"}` : null);

/** `relativeLabel` in words, for screen readers: "in 25 minutes", "in 7 days 1 hour". */
export function relativeSpoken(iso: string, now: number): string {
  const left = timeLeft(iso, now);
  if (!left) return "now";
  return `in ${[spokenUnit(left.days, "day"), spokenUnit(left.hours, "hour"), spokenUnit(left.minutes, "minute")].filter(Boolean).join(" ")}`;
}

function startOfDay(time: number): number {
  const date = new Date(time);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** Calendar days from today to `iso`; 0 is today. */
export function dayOffset(iso: string, now: number): number {
  return Math.round((startOfDay(Date.parse(iso)) - startOfDay(now)) / 86_400_000);
}

export function dayLabel(iso: string, now: number): string {
  const days = dayOffset(iso, now);
  if (days <= 0) return "Today";
  if (days === 1) return "Tomorrow";
  return new Date(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

/** "Tmr" or a short weekday for a later day, as the pill writes them; null for today. */
export function shortDay(iso: string, now: number): string | null {
  const offset = dayOffset(iso, now);
  if (offset <= 0) return null;
  return offset === 1 ? "Tmr" : new Date(iso).toLocaleDateString("en-US", { weekday: "short" });
}
