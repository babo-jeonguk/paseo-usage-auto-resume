import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONTINUE_PROMPT } from "../shared/prompt";
import type { DiscoveredProvider } from "../shared/rpc";
import { gatewayDraft, promptToSave, providerHint, sortProviders, trustedGatewaysLabel } from "./settings-values";

const provider = (overrides: Partial<DiscoveredProvider>): DiscoveredProvider => ({
  id: "codex",
  label: "Codex",
  cli: "codex",
  paseoEnabled: true,
  account: null,
  ...overrides,
});

test("a provider's switch names its ID, account, and pending reservations", () => {
  assert.equal(providerHint(provider({ account: "me@example.com" }), 2), "codex · me@example.com · 2 pending reservations");
  assert.equal(providerHint(provider({ id: "codex-sub" }), 1), "codex-sub · 1 pending reservation");
  assert.equal(providerHint(provider({ paseoEnabled: false }), 0), "codex · off in Paseo");
});

test("the CLI's own provider comes first, then the rest by name", () => {
  const sorted = sortProviders([
    provider({ id: "codex-sub", label: "Codex Sub" }),
    provider({ id: "codex-reserve", label: "Codex Reserve" }),
    provider({}),
  ]);
  assert.deepEqual(sorted.map((entry) => entry.id), ["codex", "codex-reserve", "codex-sub"]);
});

test("an empty prompt or the built-in one is saved as the default", () => {
  for (const text of ["", "  \n ", DEFAULT_CONTINUE_PROMPT, `\n${DEFAULT_CONTINUE_PROMPT}  `]) {
    assert.equal(promptToSave(text), null, JSON.stringify(text.slice(0, 20)));
  }
  assert.equal(promptToSave("  Keep going.\n"), "Keep going.");
  assert.equal(promptToSave(`${DEFAULT_CONTINUE_PROMPT} Run the tests.`), `${DEFAULT_CONTINUE_PROMPT} Run the tests.`);
});

test("the trusted gateways row counts what is added and says nothing when there is none", () => {
  assert.equal(trustedGatewaysLabel(0), "Trusted gateways");
  assert.equal(trustedGatewaysLabel(2), "Trusted gateways (2)");
});

test("a typed gateway can be added only as a new exact base URL", () => {
  const trusted = ["https://gateway.example"];
  assert.deepEqual(gatewayDraft("  ", trusted), { url: null, problem: null });
  assert.deepEqual(gatewayDraft(" http://LOCALHOST:8317/ ", trusted), { url: "http://localhost:8317", problem: null });
  assert.deepEqual(gatewayDraft("https://gateway.example/", trusted), { url: null, problem: "This gateway is already trusted." });
  assert.deepEqual(gatewayDraft("https://user:pass@gateway.example", trusted), { url: null, problem: "Enter an http(s) base URL without credentials, query or fragment." });
});

test("gateway edits distinguish an unchanged address from a duplicate and enforce the saved URL limit", () => {
  const saved = "https://pool.example";
  const suggestion = "https://other.example";
  assert.deepEqual(gatewayDraft(saved + "/", [saved], suggestion, saved), { url: null, problem: null });
  const duplicate = gatewayDraft(suggestion + "/", [saved], suggestion);
  assert.equal(duplicate.url, null);
  assert.ok(duplicate.problem);
  const longest = (saved + "/").padEnd(2048, "a");
  assert.equal(gatewayDraft(longest, []).url, longest);
  assert.equal(gatewayDraft(longest + "a", []).url, null);
});

test("a full provider can replace a trusted address with the configured suggestion", () => {
  const saved = Array.from({ length: 32 }, (_, i) => `https://manual${i}.example`);
  const suggestion = "https://pool.example/v1";
  assert.deepEqual(gatewayDraft(suggestion + "/", saved, suggestion, saved[0]), { url: suggestion, problem: null });
});
