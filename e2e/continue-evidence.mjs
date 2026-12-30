import assert from "node:assert/strict";

// The tick runs every 30 s; a CLI under load still has to start and send after it.
const WAIT_MS = 240000;
// This wait must stay: a continue sent by mistake can follow within seconds.
const SETTLE_MS = 6000;

export function continueEvidence({ requests, apis, defaultMark, waitFor, sleep, handOver }) {
  // agy puts the continue in an earlier user turn and repeats it in later requests, so count distinct user turns (they carry a timestamp).
  const sent = (suite, mark) => {
    const reqs = requests().filter(
      (r) => r.api === apis[suite] && r.counted && !r.url.includes("flash-lite"),
    );
    if (suite !== "antigravity") return reqs.filter((r) => r.last.includes(mark));
    const seen = new Map();
    for (const r of reqs)
      for (const t of r.turns ?? [])
        if (t.includes(mark) && !seen.has(t)) seen.set(t, { ...r, last: t });
    return [...seen.values()];
  };

  return (suite, mark = defaultMark) => {
    const before = sent(suite, mark).length;
    const fresh = () => sent(suite, mark).slice(before);
    const none = () => assert.equal(fresh().length, 0, `a continue to ${suite} was sent`);
    return {
      count: () => fresh().length,
      none,
      async settledNone() {
        await sleep(SETTLE_MS);
        none();
      },
      async one({ afterRestart = false } = {}) {
        await waitFor(
          async () => {
            if (afterRestart) await handOver().catch(() => {});
            return fresh().length > 0;
          },
          `a continue to ${suite}`,
          WAIT_MS,
          afterRestart ? 3000 : 1000,
        );
        await sleep(SETTLE_MS);
        const found = fresh();
        assert.equal(found.length, 1, `${found.length} new continues to ${suite}, not one`);
        return found[0];
      },
    };
  };
}
