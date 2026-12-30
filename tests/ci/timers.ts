export function fakeTimers(start = 0) {
  // `every` is an interval's period; a timeout has none.
  type Timer = { at: number; callback: () => void; every?: number };
  const pending = new Map<object, Timer>();
  let time = start;
  // How far `stepClock` has moved the wall clock `now()` reads from the time
  // the timers run on.
  let offset = 0;
  // As with real timers, a callback runs on a later turn: a promise chain the
  // one before it started can still clear a later timer.
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  // The pending timer due first by `until`; ties run in the order they were armed.
  // Runs a due timer at the current time: a timeout leaves the pending set, an
  // interval is armed again first.
  const fire = (handle: object, timer: Timer) => {
    pending.delete(handle);
    if (timer.every !== undefined) pending.set(handle, { ...timer, at: time + timer.every });
    timer.callback();
  };
  const earliest = (until: number) => {
    let first: [object, Timer] | undefined;
    for (const entry of pending)
      if (entry[1].at <= until && (!first || entry[1].at < first[1].at)) first = entry;
    return first;
  };
  return {
    now: () => time + offset,
    // Steps the wall clock `now()` reads by `ms` (back when negative), as a
    // clock correction does, without moving the timers: a pending timer still
    // runs once the delay it was armed with has passed.
    stepClock(ms: number) {
      offset += ms;
    },
    setTimeout(callback: () => void, ms: number): unknown {
      const handle = {};
      pending.set(handle, { at: time + Math.max(0, ms), callback });
      return handle;
    },
    clearTimeout(handle: unknown) {
      if (typeof handle === "object" && handle) pending.delete(handle);
    },
    // Node runs an interval of less than a millisecond every millisecond.
    setInterval(callback: () => void, ms: number): unknown {
      const handle = {};
      const every = Math.max(1, ms);
      pending.set(handle, { at: time + every, callback, every });
      return handle;
    },
    clearInterval(handle: unknown) {
      if (typeof handle === "object" && handle) pending.delete(handle);
    },
    get pending() {
      return pending.size;
    },
    // When each pending timer comes due on the timers' own time, earliest first.
    get dueTimes() {
      return [...pending.values()].map((timer) => timer.at).sort((a, b) => a - b);
    },
    // Moves the time on by `ms` at once, as a busy event loop finds it. A
    // timer armed by one of those it runs waits for the next tick.
    async tick(ms: number) {
      time += ms;
      const due = [...pending]
        .filter(([, timer]) => timer.at <= time)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [handle, timer] of due) {
        await turn();
        // Cleared since the tick began, or (an interval) already run and armed again.
        if (pending.get(handle) !== timer) continue;
        fire(handle, timer);
      }
      // Without a due timer the tick still ends on a later turn, so a caller
      // never sees it finish within its own turn.
      if (!due.length) await turn();
    },
    // Moves the time on by `ms` as an idle event loop would: to each timer's
    // due time in turn, including timers the callbacks arm on the way.
    async jump(ms: number, settle: () => Promise<void> = () => Promise.resolve()) {
      const until = time + ms;
      while (true) {
        await turn();
        await settle();
        const next = earliest(until);
        if (!next) break;
        time = Math.max(time, next[1].at);
        fire(next[0], next[1]);
      }
      time = until;
    },
  };
}
