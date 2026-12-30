/** A continue waits this long past the reset, so the provider has renewed the window. */
export const GRACE_MS = 2 * 60_000;
export const MIN_DELAY_MS = 60_000;
/** A week plus an hour reaches past a weekly reset; a user-chosen time beyond it is a typo. */
export const MAX_AHEAD_MS = 7 * 24 * 3_600_000 + 3_600_000;
export const RETRY_DELAYS_MS = [15, 30, 60].map((minutes) => minutes * 60_000);
export const MAX_ATTEMPTS = 24;

/** A resume waiting for the user past its time can be sent by Resume now alone. */
export function resumeNowOnly(
  job: { waitingForYou?: boolean; dueAt: string },
  now: number,
): boolean {
  return !!job.waitingForYou && Date.parse(job.dueAt) <= now;
}

export function wholeMinuteAtOrAfter(time: number): number {
  return Math.ceil(time / 60_000) * 60_000;
}

/**
 * A continue sent before the reset would only hit the limit again, so `earliest` is at least a known reset plus grace,
 * and always at least a minute from now.
 */
export function rescheduleWindow(
  resetAt: string | null,
  now: number,
): { earliest: number; earliestMinute: number; latest: number } {
  const soonest = now + MIN_DELAY_MS;
  const earliest = resetAt ? Math.max(soonest, Date.parse(resetAt) + GRACE_MS) : soonest;
  return {
    earliest,
    earliestMinute: wholeMinuteAtOrAfter(earliest),
    latest: now + MAX_AHEAD_MS,
  };
}
