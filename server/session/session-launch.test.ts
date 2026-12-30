import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyLaunch,
  captureLaunch,
  captureTokens,
  compareSelections,
  isAddedSelection,
  isSelectionDigest,
  isUnavailableSelection,
  PLACEHOLDER,
  routed,
  routeFingerprint,
  selectedAtOpening,
  StopSelectionSchema,
  StoredLaunchSchema,
} from "./session-launch";

test("persisted launch context contains only paths and presence flags, never keys or tokens", () => {
  const context = captureLaunch({
    env: {
      CODEX_HOME: "/tmp/sub",
      OPENAI_API_KEY: "private-api-key",
      ANTHROPIC_AUTH_TOKEN: "private-token",
      OTHER_SECRET: "private-secret",
    },
  });
  assert.deepEqual(context.env, { CODEX_HOME: "/tmp/sub" });
  assert.deepEqual(context.authEnv, { OPENAI_API_KEY: true, ANTHROPIC_AUTH_TOKEN: true });
  assert.doesNotMatch(JSON.stringify(context), /private/);
  const tokens = captureLaunch({
    env: {
      CLAUDE_CODE_OAUTH_TOKEN: "private-setup-token",
      CODEX_ACCESS_TOKEN: "private-access-token",
    },
  });
  assert.deepEqual(Object.keys(tokens.fingerprints ?? {}).sort(), [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_ACCESS_TOKEN",
  ]);
  assert.doesNotMatch(JSON.stringify(tokens), /private/);
  assert.equal(
    captureLaunch({ env: { CLAUDE_CODE_OAUTH_TOKEN: "private-setup-token" } }).fingerprints
      ?.CLAUDE_CODE_OAUTH_TOKEN,
    tokens.fingerprints?.CLAUDE_CODE_OAUTH_TOKEN,
    "the same token gives the same fingerprint",
  );
  assert.equal(
    tokens.fingerprints?.CODEX_ACCESS_TOKEN,
    "94a89812251043c201ea8a0f5ff404239e88ed75c1e6b9fce8ed14e7dbe414f4",
    "reservations already saved hold this fingerprint, so its recipe cannot change",
  );
});

test("a captured launch is saved and read back whole, and one saved before fingerprints still loads", () => {
  const launch = captureLaunch({
    env: { CODEX_HOME: "/tmp/sub", CODEX_ACCESS_TOKEN: "private-access-token", OPENAI_API_KEY: "" },
  });
  assert.deepEqual(
    launch.authEnv,
    { OPENAI_API_KEY: false, CODEX_ACCESS_TOKEN: true },
    "an empty variable was set, but holds nothing",
  );
  assert.deepEqual(StoredLaunchSchema.parse(JSON.parse(JSON.stringify(launch))), launch);
  const legacy = { env: { CODEX_HOME: "/tmp/sub" }, authEnv: { CODEX_ACCESS_TOKEN: true } };
  assert.deepEqual(StoredLaunchSchema.parse(legacy), legacy);
});

test("a token comes back only when its value is the one the session had: from memory, else the environment", () => {
  const session = { env: { CODEX_ACCESS_TOKEN: "session-token" } };
  const launch = captureLaunch(session);
  const token = (base: NodeJS.ProcessEnv, tokens?: Record<string, string>) =>
    applyLaunch(base, launch, tokens).CODEX_ACCESS_TOKEN;
  assert.equal(token({}, captureTokens(session)), "session-token");
  assert.equal(
    token({ CODEX_ACCESS_TOKEN: "session-token" }),
    "session-token",
    "after a restart the environment may still hold it",
  );
  assert.equal(
    token({ CODEX_ACCESS_TOKEN: "session-token" }, { CODEX_ACCESS_TOKEN: "other" }),
    "session-token",
  );
  const unavailable = token({});
  assert.ok(
    unavailable && unavailable !== "session-token",
    "still set, so its route is not mistaken for a saved login",
  );
  assert.equal(
    token({ CODEX_ACCESS_TOKEN: "rotated" }, { CODEX_ACCESS_TOKEN: "other" }),
    unavailable,
    "another token is never used in its place",
  );
  const legacy = { env: {}, authEnv: { CODEX_ACCESS_TOKEN: true } };
  assert.equal(
    applyLaunch({ CODEX_ACCESS_TOKEN: "session-token" }, legacy, captureTokens(session))
      .CODEX_ACCESS_TOKEN,
    unavailable,
  );
});

test("the session's own environment replaces the daemon's, and without a session the daemon's is used as it is", () => {
  const base = {
    CODEX_HOME: "/daemon",
    OPENAI_API_KEY: "daemon-key",
    CODEX_ACCESS_TOKEN: "daemon-token",
    KEPT: "kept",
  };
  const env = applyLaunch(
    base,
    captureLaunch({
      env: { CODEX_HOME: "/session", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "session-key" },
    }),
    undefined,
  );
  assert.equal(env.CODEX_HOME, "/session");
  assert.equal(
    env.OPENAI_API_KEY,
    "",
    "the session had it empty, so the daemon's key is not its own",
  );
  assert.ok(env.ANTHROPIC_API_KEY && env.ANTHROPIC_API_KEY !== "session-key");
  assert.equal(env.KEPT, "kept");
  assert.deepEqual(applyLaunch(base, undefined, undefined), base);
  assert.equal(base.CODEX_HOME, "/daemon", "the daemon's environment itself is not changed");
});

test("a session's own base URL is never replaced by the provider's, and never saved", () => {
  for (const key of ["ANTHROPIC_BASE_URL", "OPENAI_BASE_URL"]) {
    const launch = captureLaunch({ env: { [key]: "https://session.example/private" } });
    assert.doesNotMatch(JSON.stringify(launch), /session|private/);
    assert.equal(
      applyLaunch({ [key]: "https://trusted.example" }, launch, undefined)[key],
      PLACEHOLDER,
    );
  }
  const launch = captureLaunch({ env: { CLAUDE_CODE_OAUTH_TOKEN: "private-setup-token" } });
  const known = routed(launch, "route-fingerprint");
  assert.deepEqual(known, { ...launch, route: "route-fingerprint" });
  assert.deepEqual(StoredLaunchSchema.parse(JSON.parse(JSON.stringify(known))), known);
  assert.deepEqual(
    StoredLaunchSchema.parse({ ...launch, route: 1 }),
    { ...launch, route: undefined },
    "a damaged route costs only itself",
  );
});

test("a session's own Claude base URL is absent, known by its fingerprint, or only known to be set", () => {
  const own = (env: Record<string, string>) => {
    const { authEnv, fingerprints } = captureLaunch({ env });
    return [authEnv.ANTHROPIC_BASE_URL, fingerprints?.ANTHROPIC_BASE_URL];
  };
  assert.deepEqual(own({}), [undefined, undefined]);
  assert.deepEqual(own({ ANTHROPIC_BASE_URL: "" }), [false, undefined]);
  assert.deepEqual(own({ ANTHROPIC_BASE_URL: "https://a.example/" }), [
    true,
    routeFingerprint("https://a.example"),
  ]);
  assert.deepEqual(
    own({ ANTHROPIC_BASE_URL: "https://user:private@a.example" }),
    own({ ANTHROPIC_BASE_URL: "https://b.example/?key=private" }),
    "nothing is kept of a URL that can never be trusted",
  );
});

test("old launches decode unchanged and a damaged selection fails closed", () => {
  const legacy = { env: {}, authEnv: {}, cli: "claude" as const };
  assert.deepEqual(StoredLaunchSchema.parse(legacy), legacy);
  assert.deepEqual(StoredLaunchSchema.parse({ ...legacy, selection: "raw-folder" }), {
    ...legacy,
    selection: "unread-instance",
  });
});

test("an unseen stop is distinct from an unreadable or unclassified opening", () => {
  assert.equal(StopSelectionSchema.parse(undefined), undefined);
  assert.equal(StopSelectionSchema.parse("unseen-instance"), "unseen-instance");
  assert.equal(StopSelectionSchema.parse("unclassified-opening"), "unread-instance");
  assert.equal(StopSelectionSchema.parse("not evidence"), "unread-instance");
  const launch = { env: {}, authEnv: {}, selection: "unclassified-opening" };
  assert.deepEqual(StoredLaunchSchema.parse(JSON.parse(JSON.stringify(launch))), launch);
  assert.equal(
    StoredLaunchSchema.parse({ ...launch, selection: "unseen-instance" }).selection,
    "unread-instance",
  );
  assert.equal(compareSelections("unseen-instance", "unread-instance"), "unknown");
  assert.equal(compareSelections("unseen-instance", "a".repeat(64)), "unknown");
  assert.equal(
    compareSelections("unclassified-opening", "ordinary"),
    "same",
    "legacy route compatibility",
  );
  assert.equal(compareSelections("unclassified-opening", "a".repeat(64)), "unknown");
});

test("selection markers have one classification across opening, replay and pin adoption", () => {
  for (const [value, added, blocked, digest, opening] of [
    [undefined, false, false, false, undefined],
    ["ordinary", false, false, false, "ordinary"],
    ["unclassified-opening", false, false, false, "unread-instance"],
    ["unread-instance", true, true, false, "unread-instance"],
    ["unseen-instance", true, true, false, "unseen-instance"],
    ["a".repeat(64), true, false, true, "a".repeat(64)],
  ] as const) {
    assert.deepEqual(
      [
        isAddedSelection(value),
        isUnavailableSelection(value),
        isSelectionDigest(value),
        selectedAtOpening(value),
      ],
      [added, blocked, digest, opening],
      String(value),
    );
  }
  const env = { CLAUDE_CODE_USE_MANTLE: "0" };
  const base = { CLAUDE_CODE_USE_MANTLE: "1" };
  for (const [selection, expected] of [
    [undefined, "1"],
    ["ordinary", "1"],
    ["unclassified-opening", "1"],
    ["unread-instance", "0"],
    ["a".repeat(64), "0"],
  ] as const) {
    const launch = { env, authEnv: {}, ...(selection === undefined ? {} : { selection }) };
    assert.equal(applyLaunch(base, launch, undefined).CLAUDE_CODE_USE_MANTLE, expected);
  }
});
