import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PROVIDER_SETTINGS,
  isProviderOn,
  normalizeGatewayUrl,
  providerChoice,
  ProviderSettingsSchema,
  trustedUrls,
  type TrustedGateways,
} from "./settings";

test("gateway URLs normalize to an exact http(s) base without a trailing slash", () => {
  assert.equal(
    normalizeGatewayUrl("  HTTPS://Example.COM:443/gateway/  "),
    "https://example.com/gateway",
  );
  assert.equal(normalizeGatewayUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
  assert.equal(normalizeGatewayUrl("http://[::1]:8080/api/"), "http://[::1]:8080/api");
  for (const value of [
    "",
    "ftp://gateway.example",
    "https://user:pass@gateway.example",
    "https://gateway.example/?a=1",
    "https://gateway.example/#x",
    "not a url",
  ]) {
    assert.equal(normalizeGatewayUrl(value), null, value);
  }
});

test("trusted gateways stay empty by default and only store normalized unique URLs", () => {
  assert.deepEqual(DEFAULT_PROVIDER_SETTINGS.trustedGateways, {});
  assert.deepEqual(ProviderSettingsSchema.parse({ disabledProviders: [] }).trustedGateways, {});
  const stored = (cli: string, ...urls: string[]) =>
    ProviderSettingsSchema.safeParse({ trustedGateways: { mine: { cli, urls } } });
  assert.deepEqual(stored("codex", "http://localhost:8080/api/").data?.trustedGateways, {
    mine: { cli: "codex", urls: ["http://localhost:8080/api"] },
  });
  assert.equal(
    stored("claude", "https://gateway.example", "https://gateway.example/").success,
    false,
  );
  assert.equal(stored("antigravity", "https://gateway.example").success, false);
  for (const url of [
    "https://user:pass@gateway.example",
    "https://gateway.example/?key=1",
    "ftp://gateway.example",
  ]) {
    assert.equal(stored("codex", url).success, false, url);
  }
});

test("trust belongs to one provider ID on the CLI it was given for", () => {
  const trusted: TrustedGateways = { claude: { cli: "claude", urls: ["https://gateway.example"] } };
  assert.deepEqual(trustedUrls(trusted, "claude", "claude"), ["https://gateway.example"]);
  assert.deepEqual(
    trustedUrls(trusted, "claude-sub", "claude"),
    [],
    "a profile built on a trusted provider starts without trust",
  );
  assert.deepEqual(
    trustedUrls(trusted, "claude", "codex"),
    [],
    "the same ID now running another CLI starts without trust",
  );
  assert.deepEqual(trustedUrls(trusted, "constructor", "claude"), []);
  assert.deepEqual(trustedUrls(undefined, "claude", "claude"), []);
});

test("settings saved without a Manual list keep every provider automatic or off", () => {
  const stored = ProviderSettingsSchema.parse({ disabledProviders: ["codex"] });
  assert.deepEqual(stored.manualProviders, []);
  assert.deepEqual(
    ["claude", "codex"].map((id) => providerChoice(id, stored)),
    ["automatic", "off"],
  );
});

test("a provider in the Manual list is on, and one in the off list too is off", () => {
  const settings = ProviderSettingsSchema.parse({
    disabledProviders: ["both"],
    manualProviders: ["both", "manual"],
  });
  assert.deepEqual(
    ["both", "manual"].map((id) => [providerChoice(id, settings), isProviderOn(id, settings)]),
    [
      ["off", false],
      ["manual", true],
    ],
  );
});
