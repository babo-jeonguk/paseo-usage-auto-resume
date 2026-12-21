import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, isProviderOn, normalizeGatewayUrl, ProviderSettingsSchema, switchProvider, type ProviderSettings } from "./settings";

// A settings save replaces the whole stored document, so a provider switch must carry every other value.
test("turning a provider off or on keeps the background switch, trusted gateways and the other providers", () => {
  const trustedGateways = { claude: ["https://gateway.example"], codex: ["http://127.0.0.1:8080"] };
  const before: ProviderSettings = { disabledProviders: ["codex"], resumeBackground: true, trustedGateways };
  const off = switchProvider(before, "claude", false);
  assert.deepEqual(off, { disabledProviders: ["claude", "codex"], resumeBackground: true, trustedGateways });
  assert.equal(isProviderOn("claude", off), false);
  const on = switchProvider(off, "claude", true);
  assert.deepEqual(on, { disabledProviders: ["codex"], resumeBackground: true, trustedGateways });
  assert.deepEqual(before, { disabledProviders: ["codex"], resumeBackground: true, trustedGateways }, "the input is not changed");
});

test("switching a provider to the state it already has changes nothing", () => {
  const values: ProviderSettings = { ...DEFAULT_PROVIDER_SETTINGS, disabledProviders: ["codex"] };
  assert.deepEqual(switchProvider(values, "codex", false), values);
  assert.deepEqual(switchProvider(values, "claude", true), values);
});

test("gateway URLs normalize to an exact http(s) base without a trailing slash", () => {
  assert.equal(normalizeGatewayUrl("  HTTPS://Example.COM:443/gateway/  "), "https://example.com/gateway");
  assert.equal(normalizeGatewayUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  assert.equal(normalizeGatewayUrl("http://[::1]:8080/api/"), "http://[::1]:8080/api");
  for (const value of ["", "ftp://gateway.example", "https://user:pass@gateway.example", "https://gateway.example/?a=1", "https://gateway.example/#x", "not a url"]) {
    assert.equal(normalizeGatewayUrl(value), null, value);
  }
});

test("trusted gateways stay empty by default and only store normalized unique URLs", () => {
  assert.deepEqual(DEFAULT_PROVIDER_SETTINGS.trustedGateways, { claude: [], codex: [] });
  assert.deepEqual(ProviderSettingsSchema.parse({ disabledProviders: [] }).trustedGateways, { claude: [], codex: [] });
  const parsed = ProviderSettingsSchema.parse({ trustedGateways: { claude: ["https://gateway.example/"], codex: ["http://localhost:8080/api/"] } });
  assert.deepEqual(parsed.trustedGateways, { claude: ["https://gateway.example"], codex: ["http://localhost:8080/api"] });
  assert.equal(ProviderSettingsSchema.safeParse({ trustedGateways: { claude: ["https://gateway.example", "https://gateway.example/"] } }).success, false);
  for (const url of ["https://user:pass@gateway.example", "https://gateway.example/?key=1", "ftp://gateway.example"]) {
    assert.equal(ProviderSettingsSchema.safeParse({ trustedGateways: { codex: [url] } }).success, false, url);
  }
});
