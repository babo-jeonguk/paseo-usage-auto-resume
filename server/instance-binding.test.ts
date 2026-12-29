import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createResumer } from "./resumer";
import { createSubscriptionReader } from "./accounts/subscription";
import { scriptedPaseo } from "./paseo/test-paseo";
import type { PaseoAgent } from "./paseo/paseo-types";
import { createJobStore } from "./reservations/store";
import { replan } from "./reservations/reservation";

test("an opaque slot follows the notice, survives restart, and cannot continue after a visible account change", async t => {
  const baseTime = new Date("2026-12-28T10:00:00.000Z");
  const resetAt = new Date("2026-12-28T11:00:00.000Z");
  for (const mode of ["manual", "auto"] as const) for (const change of ["none", "folder", "missing", "api", "url"]) {
    const dir = await mkdtemp(join(tmpdir(), "slot-job-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "jobs.json"), store = createJobStore(path);
    let clock = baseTime, folder = dir, source = "oauth_token", exists = true, url = "", sends = 0, probes = 0;
    const settings = () => ({ credentialSource: source, configDir: { mode: "custom", path: folder }, baseUrl: url });
    const agent = { id: "a", provider: "work", cwd: dir, status: "idle", model: "sonnet",
      title: "Test", updatedAt: baseTime.toISOString(), lastUserMessageAt: null, activeTurn: null,
      pendingPermissions: [], attentionReason: null, archivedAt: null, labels: {} } as unknown as PaseoAgent;
    const paseo = scriptedPaseo({
      configuration: [() => ({ config: { providers: { work: { extends: "claude", instanceSettings: settings() } } } })],
      providers: [() => ({ entries: [{ provider: "work", instanceSettings: { values: settings(), secretStatus: { oauthToken: exists } } }] })],
      scanCandidates: [{ entries: [] }], agent: [agent], isBackground: [false], tail: [[]],
      sendContinue: [() => { sends++; return { sent: true }; }],
    });
    const denied = async (): Promise<never> => { probes++; throw new Error("unexpected native transport"); };
    const readSubscription = createSubscriptionReader({ run: denied, fetch: denied, readClaudeCredentials: denied });
    const check = await readSubscription({ paseo, agent, source: "claude", at: baseTime, mode: "identity" });
    assert.ok(check.identity);
    const stop = { id: "j", agentId: agent.id, provider: "work", cli: "claude" as const, model: "sonnet",
      baseline: null, stoppedAt: baseTime.toISOString(), at: baseTime, identity: check.identity, noticeSlot: check.noticeSlot,
      plan: { kind: "reset" as const, resetAt } };
    const plan = replan(null, stop);
    assert.ok(plan && "write" in plan);
    assert.equal(plan.write.dueAt, "2026-12-28T11:02:00.000Z");
    const old = { ...plan.write, identity: undefined };
    const replanned = replan(old, stop);
    assert.ok(!replanned || ("write" in replanned && !replanned.write.identity), "an existing unbound stop did not acquire a later slot");
    await store.update(agent.id, () => plan.write);
    const disk = await readFile(path, "utf8");
    assert.ok(!disk.includes(dir) && !disk.includes("oauthToken") && !disk.includes("<present>"));
    const resumer = createResumer({ store: createJobStore(path), readSubscription, now: () => clock });
    await resumer.attach(paseo);
    assert.equal(sends, 0, "automatic delivery waited for the notice");
    if (change === "folder") folder = join(dir, "other");
    if (change === "missing") exists = false;
    if (change === "api") source = "api_key";
    if (change === "url") url = "https://untrusted.example/v1";
    if (mode === "manual") {
      const result = await resumer.resumeNow(paseo, agent.id, { id: "j", dueAt: plan.write.dueAt });
      const expected = change === "none" ? { result: "sent" } : change === "missing"
        ? { result: "unverified", waiting: "auth" } : { result: "canceled", reason: change === "folder" ? "account_changed" : "api_route" };
      assert.deepEqual(result, expected);
    } else {
      clock = new Date("2026-12-28T11:02:01.000Z");
      await resumer.tick();
      const row = (await store.list()).find(r => r.agentId === agent.id);
      if (change === "missing") { assert.equal(row?.state, "pending"); assert.equal(row?.waiting, "auth"); }
      else if (change !== "none") assert.equal(row, undefined);
    }
    assert.equal(sends, change === "none" ? 1 : 0);
    assert.equal(probes, 0);
  }
});
