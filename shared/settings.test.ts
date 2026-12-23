import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROVIDER_SETTINGS, isProviderOn, normalizeGatewayUrl, ProviderSettingsSchema, switchProvider, trustedUrls, trustGateways, type ProviderSettings, type TrustedGateways } from "./settings";

// A settings save replaces the whole stored document, so a provider switch must carry every other value.
test("turning a provider off or on keeps the background switch, trusted gateways and the other providers", () => {
  const trustedGateways: TrustedGateways = { claude: { cli: "claude", urls: ["https://gateway.example"] }, "codex-sub": { cli: "codex", urls: ["http://127.0.0.1:8080"] } };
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
  assert.deepEqual(DEFAULT_PROVIDER_SETTINGS.trustedGateways, {});
  assert.deepEqual(ProviderSettingsSchema.parse({ disabledProviders: [] }).trustedGateways, {});
  const stored = (cli: string, ...urls: string[]) => ProviderSettingsSchema.safeParse({ trustedGateways: { mine: { cli, urls } } });
  assert.deepEqual(stored("codex", "http://localhost:8080/api/").data?.trustedGateways, { mine: { cli: "codex", urls: ["http://localhost:8080/api"] } });
  assert.equal(stored("claude", "https://gateway.example", "https://gateway.example/").success, false);
  assert.equal(stored("antigravity", "https://gateway.example").success, false);
  for (const url of ["https://user:pass@gateway.example", "https://gateway.example/?key=1", "ftp://gateway.example"]) {
    assert.equal(stored("codex", url).success, false, url);
  }
});

test("trust belongs to one provider ID on the CLI it was given for", () => {
  const trusted: TrustedGateways = { claude: { cli: "claude", urls: ["https://gateway.example"] } };
  assert.deepEqual(trustedUrls(trusted, "claude", "claude"), ["https://gateway.example"]);
  assert.deepEqual(trustedUrls(trusted, "claude-sub", "claude"), [], "a profile built on a trusted provider starts without trust");
  assert.deepEqual(trustedUrls(trusted, "claude", "codex"), [], "the same ID now running another CLI starts without trust");
  assert.deepEqual(trustedUrls(trusted, "constructor", "claude"), []);
  assert.deepEqual(trustedUrls(undefined, "claude", "claude"), []);
});

test("changing one provider's gateways keeps every other value, and emptying the list forgets the provider", () => {
  const other = { cli: "codex", urls: ["http://127.0.0.1:8080"] } as const;
  const before: ProviderSettings = { disabledProviders: ["codex"], resumeBackground: true, trustedGateways: { other: { ...other, urls: [...other.urls] } } };
  const added = trustGateways(before, { id: "mine", cli: "claude" }, ["https://gateway.example"]);
  assert.deepEqual(added, { disabledProviders: ["codex"], resumeBackground: true, trustedGateways: { other, mine: { cli: "claude", urls: ["https://gateway.example"] } } });
  assert.deepEqual(trustGateways(added, { id: "mine", cli: "claude" }, []), before);
  assert.deepEqual(trustGateways(added, { id: "mine", cli: "codex" }, ["http://localhost:1"]).trustedGateways.mine, { cli: "codex", urls: ["http://localhost:1"] });
});
