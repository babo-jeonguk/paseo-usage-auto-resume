import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings, type TrustedGateways } from "../shared/settings";
import { createTrustRevisions } from "./gateway-trust";

const settings = (trustedGateways: TrustedGateways, fields: Partial<ProviderSettings> = {}): ProviderSettings => ({ ...DEFAULT_PROVIDER_SETTINGS, ...fields, trustedGateways });
const entry = (...urls: string[]) => ({ cli: "codex" as const, urls });

test("trust is kept only while the provider's own entry stays exactly as it was", async () => {
  const start = { codex: entry("https://a.example"), other: entry("https://a.example") };
  const cases: Array<[label: string, changes: Array<ProviderSettings | null>, kept: boolean]> = [
    ["nothing changed", [settings(start)], true],
    ["another setting", [settings(start, { resumeBackground: true, disabledProviders: ["claude"] })], true],
    ["another provider", [settings({ codex: start.codex })], true],
    ["removed", [settings({ other: start.other })], false],
    ["removed and given again", [settings({}), settings(start)], false],
    ["another URL added", [settings({ ...start, codex: entry("https://a.example", "https://b.example") })], false],
    ["another CLI", [settings({ ...start, codex: { cli: "claude", urls: start.codex.urls } })], false],
    ["unreadable", [null], false],
    ["unreadable and back", [null, settings(start)], false],
  ];
  for (const [label, changes, kept] of cases) {
    const trust = createTrustRevisions();
    const read = await trust.read(async () => settings(start));
    assert.ok(read);
    assert.ok(read.trustHolds("codex"), "the first settings change nothing");
    for (const change of changes) trust.observe(change);
    assert.equal(read.trustHolds("codex"), kept, label);
    assert.ok((await trust.read(async () => settings(start)))?.trustHolds("codex"), "a later attempt starts over");
  }
});

test("a settings handoff that keeps changing yields to a later check", async () => {
  const trust = createTrustRevisions();
  const a = settings({ codex: entry("https://a.example") });
  const b = settings({});
  trust.observe(a);
  let reads = 0;
  const unstable = await trust.read(async () => {
    if (++reads > 5) throw new Error("settings read did not yield");
    trust.observe(reads % 2 ? b : a);
    return reads % 2 ? a : b;
  });
  assert.ok(!unstable?.trustHolds("codex"));
  assert.ok((await trust.read(async () => a))?.trustHolds("codex"));
});
