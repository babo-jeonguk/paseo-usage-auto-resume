import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_CONTINUE_PROMPT } from "../../shared/prompt";
import type { DiscoveredProvider } from "../../shared/rpc";
import { promptToSave, providerHint, sortProviders, trustedGatewaysLabel } from "./settings-values";

const provider = (overrides: Partial<DiscoveredProvider>): DiscoveredProvider => ({
  id: "codex",
  label: "Codex",
  cli: "codex",
  paseoEnabled: true,
  account: null,
  ...overrides,
});

test("a provider's switch names its ID, account, and pending reservations", () => {
  assert.equal(
    providerHint(provider({ account: "me@example.com" }), 2),
    "codex · me@example.com · 2 pending reservations",
  );
  assert.equal(providerHint(provider({ id: "codex-sub" }), 1), "codex-sub · 1 pending reservation");
  assert.equal(providerHint(provider({ paseoEnabled: false }), 0), "codex · off in Paseo");
});

test("the CLI's own provider comes first, then the rest by name", () => {
  const sorted = sortProviders([
    provider({ id: "codex-sub", label: "Codex Sub" }),
    provider({ id: "codex-reserve", label: "Codex Reserve" }),
    provider({}),
  ]);
  assert.deepEqual(
    sorted.map((entry) => entry.id),
    ["codex", "codex-reserve", "codex-sub"],
  );
});

test("an empty prompt or the built-in one is saved as the default", () => {
  for (const text of ["", "  \n ", DEFAULT_CONTINUE_PROMPT, `\n${DEFAULT_CONTINUE_PROMPT}  `]) {
    assert.equal(promptToSave(text), null, JSON.stringify(text.slice(0, 20)));
  }
  assert.equal(promptToSave("  Keep going.\n"), "Keep going.");
  assert.equal(
    promptToSave(`${DEFAULT_CONTINUE_PROMPT} Run the tests.`),
    `${DEFAULT_CONTINUE_PROMPT} Run the tests.`,
  );
});

test("the trusted gateways row counts what is added and says nothing when there is none", () => {
  assert.equal(trustedGatewaysLabel(0), "Trusted gateways");
  assert.equal(trustedGatewaysLabel(2), "Trusted gateways (2)");
});
