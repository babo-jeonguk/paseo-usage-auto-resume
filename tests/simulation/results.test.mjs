import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { lanes } from "./lanes.mjs";
import { readOptions } from "./options.mjs";
import {
  concludeRun,
  createResult,
  failureKind,
  failureReport,
  laneProblems,
  resultName,
  writeResult,
} from "./results.mjs";
import { expectedChecks } from "./suites.mjs";

const SHA = "a".repeat(40);
const lane = { paseo: "0.16.2", provider: "claude", suite: "smoke", platform: "linux" };
const passing = (over = {}) => {
  const recorder = createResult({
    ...lane,
    sha: SHA,
    providerVersion: "2.1.353 (Claude Code)",
    providerDigest: "b".repeat(64),
    network: "open",
    now: () => 0,
    ...over,
  });
  for (const id of expectedChecks(recorder.lane)) recorder.passed(id, 5);
  return recorder.finish({ requests: { claude: 4 }, refused: 0 });
};
const problems = (results, expected = [lane]) =>
  laneProblems(results, { lanes: expected, sha: SHA });

test("a failure tells why the connection was lost and how the daemon log ends", () => {
  const log = () =>
    `${Array.from({ length: 50 }, (_, line) => `line ${line}`).join("\n")}\n{"metrics":"${"x".repeat(5000)}","msg":"the daemon crashed"}\n`;
  const client = {
    getConnectionState: () => ({ status: "disconnected" }),
    lastError: "Transport closed (code 1006)",
  };
  const report = failureReport(
    new Error("Transport not connected", { cause: new Error("socket hang up") }),
    { client, log },
  );
  for (const part of [
    /Transport not connected/,
    /socket hang up/,
    /disconnected; last error: Transport closed \(code 1006\)/,
    /"msg":"the daemon crashed"}$/,
  ])
    assert.match(report, part);
  assert.match(report, /^line 11$/m);
  assert.doesNotMatch(report, /^line 10$|x{1000}/m);
  assert.match(failureReport(new Error("later"), { client: null, log }), /closed by the run/);
  const unread = failureReport(new Error("first"), {
    client,
    log: () => {
      throw new Error("EBUSY");
    },
  });
  for (const part of [/Error: first/, /unreadable: EBUSY/]) assert.match(unread, part);
});

test("a worker restart cannot push the daemon failure out of the report", () => {
  const fatal = JSON.stringify({
    level: 60,
    msg: "Unhandled promise rejection — daemon crashing",
    err: {
      message: "Command failed: taskkill /PID 7860 /T /F\nprivate detail",
      code: 42,
      stderr: "private detail",
    },
  });
  const restart = "[DaemonRunner] Worker crashed (code 1). Restarting worker...";
  const bootstrap = Array.from({ length: 55 }, (_, i) => "loaded plugin " + i);
  const client = {
    getConnectionState: () => ({ status: "disconnected" }),
    lastError: "Transport closed (code 1006)",
  };
  const report = (...early) =>
    failureReport(new Error("Timeout: a continue to antigravity"), {
      client,
      log: () => [...early, ...bootstrap].join("\r\n"),
    });
  const output = report(fatal, restart);
  for (const part of [
    /Timeout: a continue to antigravity/,
    /1006/,
    /unhandled promise rejection/i,
    /taskkill/,
    /\b42\b/,
    /worker crashed/i,
    /loaded plugin 54$/,
  ])
    assert.match(output, part);
  assert.doesNotMatch(output, /private detail|7860|loaded plugin 14\b/);
  assert.match(report(restart, fatal), /worker crashed[\s\S]*unhandled promise rejection/i);
  const noise = JSON.stringify({ level: 30, msg: "Loaded plugin", output: fatal });
  assert.doesNotMatch(
    report(noise, "{broken", "private detail"),
    /taskkill|worker crashed|unhandled promise rejection|private detail/i,
  );
});

test("an option that is unknown or has no value is refused before a run", () => {
  const names = { values: ["--paseo", "--provider"], flags: ["--require-isolated-network"] };
  const value = readOptions(["--paseo", "0.16.2", "--require-isolated-network"], names);
  assert.deepEqual(
    [value("--paseo"), value("--provider", "none"), value("--require-isolated-network")],
    ["0.16.2", "none", true],
  );
  assert.throws(() => readOptions(["--pasoe", "0.16.2"], names), /Unknown option: --pasoe/);
  assert.throws(
    () => readOptions(["--paseo", "--provider", "claude"], names),
    /Missing value: --paseo/,
  );
});

test("a complete result of the asked lane and commit has no problem", () => {
  assert.deepEqual(problems([passing()]), []);
});

test("a missing, repeated, foreign or incomplete result is a problem", () => {
  const failing = createResult({
    ...lane,
    sha: SHA,
    providerVersion: "1",
    providerDigest: "b",
    network: "open",
    now: () => 0,
  });
  failing.failed(expectedChecks(lane)[0], 5, new Error("Timeout: x"));
  const without = passing();
  without.checks.splice(1, 1);
  const unknown = passing();
  unknown.checks.push({ id: "made-up", result: "passed", durationMs: 1 });
  const claimed = passing();
  claimed.checks[1].result = "not-run";
  for (const [results, text] of [
    [[], /no result/],
    [[passing(), passing()], /2 results/],
    [[passing({ sha: "c".repeat(40) })], /commit/],
    [[passing({ provider: "codex" })], /no result/],
    [[passing(), passing({ provider: "codex" })], /not expected/],
    [[failing.finish({ requests: {}, refused: 0 })], /failed/],
    [[without], /checks/],
    [[unknown], /checks/],
    [[claimed], /not-run/],
    [[{ ...passing(), schema: 99 }], /schema/],
  ])
    assert.match(problems(results).join("\n"), text);
});

test("a failure keeps its kind and the checks it left out, and none of its text", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "uar-results-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const canary = "sk-ant-canary /home/someone/project";
  const recorder = createResult({
    ...lane,
    sha: SHA,
    providerVersion: `9.9.9 ${canary}`,
    providerDigest: "b",
    network: "open",
    now: () => 0,
  });
  const [first, second, ...rest] = expectedChecks(lane);
  recorder.passed(first, 5, canary);
  recorder.failed(second, 7, new Error(`Timeout: ${canary}`));
  const result = recorder.finish({
    requests: { claude: 1, [canary]: 2 },
    refused: 3,
    [canary]: canary,
  });
  assert.equal(result.result, "failed");
  assert.deepEqual(result.checks[1], {
    id: second,
    result: "failed",
    durationMs: 7,
    failure: "timeout",
  });
  assert.deepEqual(
    result.checks.slice(2).map(({ id, result: r }) => [id, r]),
    rest.map((id) => [id, "not-run"]),
  );
  await writeResult(dir, result);
  assert.deepEqual(await readdir(dir), [resultName(lane)]);
  assert.doesNotMatch(await readFile(join(dir, resultName(lane)), "utf8"), /canary|someone/);
});

test("a command ended by its time limit is told apart from one that failed", async () => {
  const run = (script, timeout) =>
    promisify(execFile)(process.execPath, ["-e", script], { timeout }).then(
      () => null,
      failureKind,
    );
  assert.equal(await run("setInterval(() => {}, 1000)", 300), "timeout");
  assert.equal(await run("process.exit(3)", 60_000), "error");
});

test("a run that fails outside its checks is a failed result", () => {
  const recorder = createResult({
    ...lane,
    sha: SHA,
    providerVersion: "1",
    providerDigest: "b",
    network: "open",
    now: () => 0,
  });
  for (const id of expectedChecks(lane)) recorder.passed(id, 1);
  const result = recorder.finish({
    requests: {},
    refused: 0,
    error: Object.assign(new Error("x"), { name: "Interrupted" }),
  });
  assert.deepEqual([result.result, result.failure], ["failed", "interrupted"]);
});

test("each SDK job simulates all providers and weekly Linux jobs extend coverage", () => {
  const versions = ["0.22.4", "0.17.0-beta.1", "0.16.2", "0.17.6", "0.18.2"];
  const pr = lanes("pr", versions);
  const expected = ["linux", "win32", "darwin"].flatMap((platform) =>
    (platform === "darwin" ? ["0.22.4"] : ["0.16.2", "0.17.6", "0.18.2", "0.22.4"]).flatMap(
      (version) =>
        ["claude", "codex", "antigravity", "opencode"].map((provider) => [
          platform,
          version,
          provider,
          "smoke",
        ]),
    ),
  );
  const smoke = (list) =>
    list.map(({ platform, paseo, provider, suite }) => [platform, paseo, provider, suite]).sort();
  assert.deepEqual(smoke(pr), expected.sort());
  const weekly = lanes("weekly", versions);
  const linux = weekly
    .filter((l) => l.platform === "linux" && !l.upgradeFrom)
    .map((l) => `${l.provider} ${l.paseo} ${l.suite}`);
  assert.deepEqual(
    linux.sort(),
    ["claude", "codex", "antigravity", "opencode"]
      .flatMap((provider) => [
        `${provider} 0.16.2 full`,
        `${provider} 0.17.6 smoke`,
        `${provider} 0.18.2 smoke`,
        `${provider} 0.22.4 full`,
      ])
      .sort(),
  );
  assert.deepEqual(
    weekly.filter((l) => l.upgradeFrom).map((l) => [l.provider, l.upgradeFrom, l.paseo]),
    [
      ["codex", "0.16.2", "0.17.6"],
      ["antigravity", "0.16.2", "0.17.6"],
    ],
  );
  assert.deepEqual(
    smoke(weekly.filter((l) => l.platform !== "linux")),
    expected.filter(([platform]) => platform !== "linux"),
  );
  assert.equal(
    new Set(weekly.map(resultName)).size,
    weekly.length,
    "two lanes would write one file",
  );
  assert.throws(() => lanes("nightly", versions), /Unknown profile/);
});

test("a result is written though the logs or the run directory fail it, and keeps the first failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "uar-results-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const refuse = () => {
    throw Object.assign(new Error("EACCES: /home/someone/secret"), { code: "EACCES" });
  };
  const conclude = async (options) => {
    const recorder = createResult({ ...lane, sha: SHA, now: () => 0 });
    for (const id of expectedChecks(lane)) recorder.passed(id, 1);
    const returned = await concludeRun(dir, recorder, {
      evidence: { refused: () => 2 },
      cleanup: async () => {},
      ...options,
    });
    const text = await readFile(join(dir, resultName(lane)), "utf8");
    assert.deepEqual(JSON.parse(text), returned);
    assert.doesNotMatch(text, /someone|EACCES/);
    return [returned.result, returned.failure, returned.refusedConnections];
  };
  const interrupted = Object.assign(new Error("x"), { name: "Interrupted" });
  assert.deepEqual(await conclude({}), ["passed", undefined, 2]);
  assert.deepEqual(await conclude({ cleanup: refuse }), ["failed", "cleanup-failed", 2]);
  assert.deepEqual(await conclude({ evidence: { refused: refuse } }), [
    "failed",
    "log-unreadable",
    null,
  ]);
  assert.deepEqual(
    await conclude({ error: interrupted, evidence: { refused: refuse }, cleanup: refuse }),
    ["failed", "interrupted", null],
  );
});

test("only the confirmed macOS exception permits missing Mac simulations and still requires Windows", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "uar-gate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const verify = (check, macosGate) =>
    promisify(execFile)(
      process.execPath,
      [fileURLToPath(new URL("./verify.mjs", import.meta.url)), "pr", dir, SHA],
      { env: { ...process.env, CHECK: check, MACOS_GATE: macosGate } },
    );
  const plan = lanes("pr");
  for (const item of plan.filter((item) => item.platform !== "darwin"))
    await writeResult(dir, passing(item));
  await assert.rejects(verify("success", "success"), /darwin-.*no result/);
  await assert.rejects(verify("abandoned", "failure"), /darwin-.*no result/);
  await verify("abandoned", "success");
  await rm(join(dir, resultName(plan.find((item) => item.platform === "win32"))));
  await assert.rejects(verify("abandoned", "success"), /win32-.*no result/);
});
