import assert from "node:assert/strict";
import test from "node:test";
import { checkCli, checkLabs, checkProvider, decideLive, decideUsage, scopePlan } from "./delivery-policy";
import { ACCOUNT_CHANGED, API_ROUTE } from "./decisions";
import type { PaseoAgent } from "./paseo-types";
import type { SubscriptionCheck } from "./quota";
import type { ResumeJob } from "./store";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings } from "../shared/settings";

// What the checks before a continue decide, from facts the resumer has already read.

const AT = new Date("2026-10-06T03:00:00.000Z");
const SOON = "2026-10-06T04:00:00.000Z";
const LATER = "2026-10-06T05:00:00.000Z";
const job = (fields: Partial<ResumeJob> = {}): ResumeJob => ({
  id: "r1", agentId: "a1", provider: "codex", resetAt: null, dueAt: "2026-10-06T03:00:00.000Z", baseline: "2026-10-06T01:00:00.000Z",
  stoppedAt: "2026-10-06T01:30:00.000Z", attempts: 0, retries: 0, state: "pending", enabled: true, ...fields,
});
const agent = (fields: Record<string, unknown> = {}): PaseoAgent => ({
  id: "a1", provider: "codex", status: "idle", archivedAt: null, lastUserMessageAt: "2026-10-06T01:00:00.000Z",
  pendingPermissions: [], attentionReason: null, labels: {}, ...fields,
}) as unknown as PaseoAgent;
const settings = (fields: Partial<ProviderSettings> = {}): ProviderSettings => ({ ...DEFAULT_PROVIDER_SETTINGS, ...fields });
const check = (fields: Partial<SubscriptionCheck> = {}): SubscriptionCheck => ({ auth: "subscription", status: "ready", ...fields });
const reasonOf = (result: { kind: string; outcome?: { reason?: string } }) => result.kind === "cancel" ? result.outcome?.reason : result.kind;

test("the Labs switch decides only an overload reservation: unreadable waits, off cancels", () => {
  assert.deepEqual(checkLabs(job(), null), { kind: "go" });
  assert.deepEqual(checkLabs(job(), false), { kind: "go" });
  assert.deepEqual(checkLabs(job({ kind: "overload" }), null), { kind: "unavailable" });
  assert.equal(reasonOf(checkLabs(job({ kind: "overload" }), false)), "overload_off");
  assert.deepEqual(checkLabs(job({ kind: "overload" }), true), { kind: "go" });
});

test("unreadable provider settings wait; a provider turned off cancels; otherwise the settings go on", () => {
  assert.deepEqual(checkProvider(job(), null), { kind: "unavailable" });
  const off = checkProvider(job(), settings({ disabledProviders: ["codex"] }));
  assert.equal(reasonOf(off), "provider_off");
  assert.equal(off.kind === "cancel" && off.outcome.detail, "automatic resume is turned off for codex");
  const on = settings({ disabledProviders: ["claude"] });
  assert.deepEqual(checkProvider(job(), on), { kind: "go", settings: on });
});

test("an agent that no longer runs a supported CLI cancels", () => {
  const unsupported = checkCli(job(), null);
  assert.equal(reasonOf(unsupported), "unsupported_cli");
  assert.equal(unsupported.kind === "cancel" && unsupported.outcome.detail, "codex no longer runs Claude, Codex, Antigravity, or OpenCode");
  assert.deepEqual(checkCli(job(), "codex"), { kind: "go", source: "codex" });
});

test("a live background read is asked for only when it can decide the row", () => {
  const sub = agent({ labels: { "paseo.parent-agent-id": "p1" } });
  assert.equal(scopePlan(job({ background: true }), settings({ resumeBackground: false }), sub), "subagent");
  assert.equal(scopePlan(job({ background: true }), settings({ resumeBackground: false }), null), "blockedBackground");
  assert.equal(scopePlan(job({ background: true }), settings({ resumeBackground: false }), agent()), "blockedBackground");
  assert.equal(scopePlan(job(), settings({ resumeBackground: false }), null), "ordinary");
  const live = agent();
  assert.deepEqual(scopePlan(job({ background: false }), settings({ resumeBackground: false }), live), { readBackgroundFor: live });
  assert.deepEqual(scopePlan(job(), settings({ resumeBackground: false }), live), { readBackgroundFor: live });
  assert.equal(scopePlan(job({ background: true }), settings({ resumeBackground: true }), live), "ordinary");
});

test("the live decision cancels a subagent and a blocked background agent before reading the agent's state", () => {
  assert.equal(reasonOf(decideLive(job(), "auto", { source: "codex", agent: null, scope: "subagent" })), "subagent");
  assert.equal(reasonOf(decideLive(job(), "auto", { source: "codex", agent: null, scope: "blockedBackground" })), "background_off");
});

test("the live decision follows the agent checks in order", () => {
  const live = (value: PaseoAgent | null, mode: "auto" | "manual" = "auto", row = job()) =>
    reasonOf(decideLive(row, mode, { source: "codex", agent: value, scope: "ordinary" }));
  assert.equal(live(null), "agent_missing");
  assert.equal(live(agent({ archivedAt: "2026-10-06T00:00:00.000Z" })), "archived");
  assert.equal(live(agent({ provider: "claude" })), "provider_changed");
  assert.equal(live(agent({ model: "other" }), "auto", job({ model: "m1" })), "model_changed");
  assert.equal(live(agent({ lastUserMessageAt: "2026-10-06T02:00:00.000Z" })), "new_message");
  assert.equal(live(agent({ status: "initializing" })), "agent_busy");
  assert.equal(live(agent({ pendingPermissions: [{}] })), "permission");
  assert.equal(live(agent({ status: "running" })), "busy");
  assert.equal(live(agent({ status: "running", pendingPermissions: [{}] })), "permission");
  assert.equal(live(agent({ status: "initializing", pendingPermissions: [{}] })), "agent_busy");
  assert.equal(live(agent({ status: "running", archivedAt: "2026-10-06T00:00:00.000Z" })), "archived");
  assert.equal(live(agent(), "auto", job({ enabled: false })), "skip");
  assert.equal(live(agent(), "manual", job({ enabled: false })), "proceed");
});

test("a live decision that lets the continue go carries the agent", () => {
  const value = agent({ status: "closed" });
  assert.deepEqual(decideLive(job(), "auto", { source: "codex", agent: value, scope: "ordinary" }), { kind: "proceed", agent: value });
});

test("API billing outranks a changed account, which outranks any usage hold", () => {
  assert.deepEqual(decideUsage(job({ identity: "A" }), "auto", AT, check({ auth: "api", identity: "B" })), { kind: "cancel", outcome: API_ROUTE });
  assert.deepEqual(decideUsage(job({ identity: "A" }), "manual", AT, check({ status: "limited", identity: "B" })), { kind: "cancel", outcome: ACCOUNT_CHANGED });
  assert.deepEqual(decideUsage(job({ identity: "A" }), "auto", AT, check({ identity: "A" })), { kind: "go" });
  assert.deepEqual(decideUsage(job(), "auto", AT, check({ identity: "B" })), { kind: "go" });
});

test("a pinned account the check cannot confirm cannot authorize a ready continue", () => {
  assert.deepEqual(decideUsage(job({ identity: "A" }), "manual", AT, check()), { kind: "keep", answer: { result: "unverified", waiting: "usage" } });
  assert.deepEqual(decideUsage(job({ identity: "A" }), "auto", AT, check()), { kind: "postpone", renewsAt: null, waiting: "usage", usedUp: false });
  assert.deepEqual(decideUsage(job(), "auto", AT, check()), { kind: "go" });
});

test("Resume now keeps a held reservation and ignores the notice's stated reset", () => {
  assert.deepEqual(decideUsage(job({ resetAt: SOON }), "manual", AT, check()), { kind: "go" });
  assert.deepEqual(decideUsage(job(), "manual", AT, check({ status: "limited", windows: [{ id: "w", usedPct: 100, resetAt: LATER }] })),
    { kind: "keep", answer: { result: "used_up", until: LATER } });
  assert.deepEqual(decideUsage(job(), "manual", AT, check({ status: "limited" })), { kind: "keep", answer: { result: "used_up", until: null } });
  assert.deepEqual(decideUsage(job(), "manual", AT, check({ auth: "unknown" })), { kind: "keep", answer: { result: "unverified", waiting: "auth" } });
});

test("the tick postpones to the renewal or a stated reset still ahead", () => {
  assert.deepEqual(decideUsage(job({ resetAt: SOON }), "auto", AT, check()), { kind: "postpone", renewsAt: new Date(SOON), waiting: "usage", usedUp: false });
  assert.deepEqual(decideUsage(job(), "auto", AT, check({ status: "limited", windows: [{ id: "w", usedPct: 100, resetAt: LATER }] })),
    { kind: "postpone", renewsAt: new Date(LATER), waiting: "usage", usedUp: true });
});
