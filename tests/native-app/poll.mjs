import { setTimeout as sleep } from "node:timers/promises";

export const realClock = { now: () => performance.now(), sleep: (ms) => sleep(ms) };

export class WaitTimedOut extends Error {
  name = "WaitTimedOut";

  constructor(label, timeout, cause) {
    super(`Timed out: ${label} after ${timeout} ms`, { cause });
    this.label = label;
  }
}

export async function poll(
  look,
  label,
  timeout,
  { clock = realClock, retry = () => false, every = 150 } = {},
) {
  const until = clock.now() + timeout;
  let refused;
  for (;;) {
    const left = until - clock.now();
    if (left <= 0) throw new WaitTimedOut(label, timeout, refused);
    try {
      const value = await look();
      if (value) return value;
    } catch (error) {
      if (!retry(error)) throw error;
      refused = error;
    }
    await clock.sleep(Math.min(every, left));
  }
}
