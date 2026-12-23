import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, type ProviderSettings, type TrustedGateways } from "../shared/settings";
import { createTrustRevisions } from "./gateway-trust";

const settings = (trustedGateways: TrustedGateways, fields: Partial<ProviderSettings> = {}): ProviderSettings => ({ ...DEFAULT_PROVIDER_SETTINGS, ...fields, trustedGateways });
const entry = (...urls: string[]) => ({ cli: "codex" as const, urls });

test("trust is kept only while the provider's own entry stays exactly as it was", () => {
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
    const early = trust.pin("codex");
    trust.observe(settings(start));
    assert.equal(early(), true, "the first settings change nothing");
    const pin = trust.pin("codex");
    for (const change of changes) trust.observe(change);
    assert.equal(pin(), kept, label);
    assert.equal(trust.pin("codex")(), true, "a later attempt starts over");
  }
});
