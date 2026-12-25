const pad = (value: number) => String(value).padStart(2, "0");

export function clockLabel(iso: string): string {
  const date = new Date(iso);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Rounded up, so it is never less than the real wait; null once it is due. */
function timeLeft(iso: string, now: number): { days: number; hours: number; minutes: number } | null {
  const total = Math.ceil((Date.parse(iso) - now) / 60_000);
  if (total <= 0) return null;
  if (total < 24 * 60) return { days: 0, hours: Math.floor(total / 60), minutes: total % 60 };
  const hours = Math.ceil(total / 60);
  return { days: Math.floor(hours / 24), hours: hours % 24, minutes: 0 };
}

export function relativeLabel(iso: string, now: number): string {
  const left = timeLeft(iso, now);
  if (!left) return "now";
  return `in ${[left.days && `${left.days}d`, left.hours && `${left.hours}h`, left.minutes && `${left.minutes}m`].filter(Boolean).join(" ")}`;
}

const spokenUnit = (count: number, unit: string) => (count ? `${count} ${unit}${count === 1 ? "" : "s"}` : null);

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

export function dayOffset(iso: string, now: number): number {
  return Math.round((startOfDay(Date.parse(iso)) - startOfDay(now)) / 86_400_000);
}

export function dayLabel(iso: string, now: number): string {
  const days = dayOffset(iso, now);
  if (days <= 0) return "Today";
  if (days === 1) return "Tomorrow";
  return new Date(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
}

export function shortDay(iso: string, now: number): string | null {
  const offset = dayOffset(iso, now);
  if (offset <= 0) return null;
  return offset === 1 ? "Tmr" : new Date(iso).toLocaleDateString("en-US", { weekday: "short" });
}
