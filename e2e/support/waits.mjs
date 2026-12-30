export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const waitFor = async (fn, what, timeout = 180000, every = 500) => {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  throw new Error("Timeout: " + what);
};
export const iso = (ms) => new Date(ms).toISOString();
