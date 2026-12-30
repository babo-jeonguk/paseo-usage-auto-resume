import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_PROVIDER_SETTINGS,
  type ProviderSettings,
  type TrustedGateways,
} from "../../shared/settings";
import { createGatewayTrust } from "./gateway-trust";
import type { SubscriptionCheck } from "./quota";
import { routeFingerprint } from "../session/session-launch";

const settings = (
  trustedGateways: TrustedGateways,
  fields: Partial<ProviderSettings> = {},
): ProviderSettings => ({ ...DEFAULT_PROVIDER_SETTINGS, ...fields, trustedGateways });
const entry = (...urls: string[]) => ({ cli: "codex" as const, urls });
const A = "https://a.example",
  B = "https://b.example";

const login: SubscriptionCheck = { auth: "subscription", status: "ready", identity: "account" };
const gateway: SubscriptionCheck = {
  auth: "subscription",
  status: "ready",
  identity: "route",
  gateway: "route",
};
const unnamed: SubscriptionCheck = { auth: "unknown", status: "unknown", gateway: null };
const bound = { cli: "codex" as const, gatewayUrl: routeFingerprint(A) };
const unbound = { cli: "codex" as const, gatewayUrl: undefined };

test("trust is kept only while the provider's own entry stays exactly as it was", async () => {
  const start = { codex: entry(A), other: entry(A) };
  const cases: Array<[label: string, changes: Array<ProviderSettings | null>, kept: boolean]> = [
    ["nothing changed", [settings(start)], true],
    [
      "another setting",
      [settings(start, { resumeBackground: true, disabledProviders: ["claude"] })],
      true,
    ],
    ["another provider", [settings({ codex: start.codex })], true],
    ["removed", [settings({ other: start.other })], false],
    ["removed and given again", [settings({}), settings(start)], false],
    ["another URL added", [settings({ ...start, codex: entry(A, B) })], false],
    [
      "another CLI",
      [settings({ ...start, codex: { cli: "claude", urls: start.codex.urls } })],
      false,
    ],
    ["unreadable", [null], false],
    ["unreadable and back", [null, settings(start)], false],
  ];
  for (const [label, changes, kept] of cases) {
    const trust = createGatewayTrust(async () => settings(start));
    const read = await trust.read("codex");
    assert.ok(read);
    assert.ok(read.unchanged(), "the first settings change nothing");
    for (const change of changes) trust.observe(change);
    assert.equal(read.unchanged(), kept, label);
    assert.ok((await trust.read("codex"))?.unchanged(), "a later attempt starts over");
  }
});

test("a settings handoff that keeps changing yields to a later check", async () => {
  const a = settings({ codex: entry(A) }),
    b = settings({});
  let reads = 0,
    handoff = true;
  const trust = createGatewayTrust(async () => {
    reads += 1;
    if (!handoff) return a;
    trust.observe(reads % 2 ? b : a);
    return reads % 2 ? a : b;
  });
  trust.observe(a);
  assert.equal(await trust.read("codex"), null);
  assert.equal(reads, 2, "it is made once more, and no more");
  assert.equal(
    trust.removedNow({ provider: "codex", ...bound }),
    false,
    "the change reported last stands, not the read it replaced",
  );
  handoff = false;
  assert.ok((await trust.read("codex"))?.unchanged());
});

test("one removal has three answers: what the read found, whether it still holds, and what is trusted now", async () => {
  const trusted = settings({ codex: entry(A) });
  const trust = createGatewayTrust(async () => trusted);
  const read = await trust.read("codex");
  assert.ok(read);
  assert.deepEqual(
    [
      read.useForRow(gateway, bound),
      read.useForRow(gateway, unbound),
      read.useForRow(login, bound),
    ],
    ["current", "current", "current"],
  );
  assert.deepEqual([read.checkIsCurrent(gateway), read.checkIsCurrent(login)], [true, true]);

  trust.observe(settings({}));
  assert.deepEqual(
    [
      read.unchanged(),
      read.removedAtRead(bound),
      trust.removedNow({ provider: "codex", ...bound }),
    ],
    [false, false, true],
  );
  for (const check of [gateway, unnamed, login])
    assert.equal(read.useForRow(check, bound), "none", "nothing of a removed gateway is left");

  for (const later of [trusted, null]) {
    trust.observe(later);
    assert.deepEqual(
      [
        read.unchanged(),
        read.removedAtRead(bound),
        trust.removedNow({ provider: "codex", ...bound }),
      ],
      [false, false, false],
    );
    for (const check of [gateway, unnamed]) {
      assert.deepEqual(
        [read.useForRow(check, bound), read.useForRow(check, unbound), read.checkIsCurrent(check)],
        ["bound-only", "none", false],
      );
    }
    assert.equal(
      read.useForRow(login, bound),
      "bound-only",
      "a reservation bound to a gateway depends on its trust whatever the check found",
    );
    assert.equal(read.useForRow(login, unbound), "current", "without a gateway trust says nothing");
    assert.equal(read.checkIsCurrent(login), true, "a login's own check never depends on trust");
  }
  assert.equal(
    read.removedAtRead({ cli: "codex", gatewayUrl: routeFingerprint(B) }),
    true,
    "it answers for the settings of its own read",
  );
  assert.equal(
    read.removedAtRead({ ...bound, provider: "other" } as typeof bound),
    false,
    "and for its own provider",
  );
  assert.equal(
    read.removedAtRead({ cli: undefined, gatewayUrl: routeFingerprint(B) }),
    false,
    "a row saved without its CLI or URL never counts",
  );
});

test("another provider's change leaves what a read allows as it was", async () => {
  const trust = createGatewayTrust(async () => settings({ codex: entry(A), other: entry(A) }));
  const read = await trust.read("codex");
  trust.observe(settings({ codex: entry(A) }));
  assert.equal(read?.useForRow(gateway, bound), "current");
  assert.equal(read?.checkIsCurrent(gateway), true);
  assert.equal(trust.removedNow({ provider: "other", ...bound }), true);
});

test("a read that fails is passed on and says nothing of trust, while one that finds nothing readable does", async () => {
  let answer: () => ProviderSettings | null = () => settings({ codex: entry(A) });
  const trust = createGatewayTrust(async () => answer());
  const read = await trust.read("codex");
  const busy = new Error("settings are busy");
  answer = () => {
    throw busy;
  };
  await assert.rejects(trust.read(), (error) => error === busy);
  await assert.rejects(trust.read("codex"), (error) => error === busy);
  assert.equal(read?.checkIsCurrent(gateway), true);
  answer = () => null;
  assert.equal(await trust.read(), null);
  assert.equal(read?.checkIsCurrent(gateway), false);
});
