import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { historyQueryKey, jobsQueryKey } from "../common/query-keys";
import { notifyScheduleChanged, onScheduleChanged, refreshOpenSchedule, type OpenSurface } from "./schedule-changes";

// What a pushed change or a connection change refetches on an open surface.

function fixture(t: TestContext) {
  const cache = new QueryClient();
  t.after(() => cache.clear());
  for (const host of ["h1", "h2"]) {
    cache.setQueryData(jobsQueryKey(host), []);
    cache.setQueryData(historyQueryKey(host), []);
  }
  const asked: unknown[] = [];
  const invalidate = cache.invalidateQueries.bind(cache);
  t.mock.method(cache, "invalidateQueries", (filters: { queryKey: unknown }) => { asked.push(filters.queryKey); return invalidate(filters as never); });
  const stale = () => ["h1", "h2"].flatMap((host) => [jobsQueryKey(host), historyQueryKey(host)])
    .filter((key) => cache.getQueryState(key)!.isInvalidated);
  return { cache, asked, stale };
}
const KEYS: Record<OpenSurface, unknown[]> = {
  list: [jobsQueryKey("h1"), historyQueryKey("h1")],
  controls: [jobsQueryKey("h1")],
};

test("a pushed change and every settled connection refetch what the open surface shows, on its host only", (t) => {
  for (const surface of ["list", "controls"] as const) {
    for (const signal of ["push", { status: "live" }, { status: "closed" }, { status: "error" }] as const) {
      const f = fixture(t);
      assert.equal(refreshOpenSchedule(f.cache, "h1", surface, signal), undefined);
      assert.deepEqual(f.asked, KEYS[surface]);
      assert.deepEqual(f.stale(), KEYS[surface]);
    }
  }
});

test("a connection still being made refetches nothing", (t) => {
  const f = fixture(t);
  for (const status of ["connecting", "idle", "push", ""]) refreshOpenSchedule(f.cache, "h1", "list", { status });
  assert.deepEqual(f.asked, []);
});

test("pushes are not merged, and a push does not wake the composer", (t) => {
  const f = fixture(t);
  let woken = 0;
  t.after(onScheduleChanged(() => { woken += 1; }));
  refreshOpenSchedule(f.cache, "h1", "controls", "push");
  refreshOpenSchedule(f.cache, "h1", "controls", "push");
  assert.equal(f.asked.length, 2);
  assert.equal(woken, 0);
  notifyScheduleChanged();
  assert.deepEqual([woken, f.asked.length], [1, 2]);
});
