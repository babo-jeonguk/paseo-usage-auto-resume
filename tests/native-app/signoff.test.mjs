import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CHECKS, PLATFORMS, RELEASE_SOURCE, judge, manualTemplate } from "./signoff.mjs";

const candidate = "a".repeat(40),
  paseo = "0.22.4",
  now = Date.parse("2026-12-27T12:00:00Z");
const wanted = { candidate, paseo, now };
const build = { name: "Paseo-0.22.4", sha256: "b".repeat(64) };
const automated = (platform, change = {}) => ({
  kind: "automated",
  platform,
  candidate,
  plugin: candidate,
  source: RELEASE_SOURCE,
  paseo: { requested: paseo, app: paseo, daemon: paseo },
  build,
  startedAt: "2026-12-27T10:00:00.000Z",
  result: "passed",
  checks: Object.keys(CHECKS).map((id) => ({ id, ok: true })),
  ...change,
});
const manual = (platform, change = {}) => {
  const blank = manualTemplate({ platform, candidate, paseo, source: RELEASE_SOURCE });
  return {
    ...blank,
    paseo: { ...blank.paseo, app: paseo },
    build,
    device: "Test device, OS 1",
    tester: "release tester",
    date: "2026-12-27",
    cleanProfile: true,
    ...(PLATFORMS[platform].automated ? { automationBlocked: "no emulator on this host" } : {}),
    checks: blank.checks.map((check) => ({ ...check, ok: true, observed: `saw ${check.id}` })),
    ...change,
  };
};
const all = () =>
  Object.entries(PLATFORMS).map(([platform, { automated: runs }]) =>
    (runs ? automated : manual)(platform),
  );
const statusOf = (records, platform) =>
  judge(records, wanted).platforms.find((row) => row.platform === platform);

for (const [runner, platform, flag] of [
  ["desktop", "desktop-linux", "--app"],
  ["android", "android-emulator", "--apk"],
]) {
  test(
    `a failed ${runner} setup supersedes an earlier pass for the same release`,
    { skip: process.platform !== "linux" },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "uar-setup-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const out = join(dir, "out");
      await mkdir(out);
      await writeFile(join(dir, "package.json"), JSON.stringify({ version: paseo }));
      const prior = automated(platform, { startedAt: "2020-01-01T00:00:00Z" });
      assert.equal(statusOf([prior], platform).status, "passed");
      const script = fileURLToPath(new URL(runner + ".mjs", import.meta.url));
      const env = { PATH: process.env.PATH, TMPDIR: dir, HOME: dir };
      await assert.rejects(
        promisify(execFile)(
          process.execPath,
          [
            script,
            "--candidate",
            candidate,
            "--cli",
            dir,
            "--claude",
            "unused",
            flag,
            join(dir, "missing"),
            "--out",
            out,
          ],
          { env, timeout: 30000 },
        ),
        { code: 1 },
      );
      const files = (await readdir(out, { recursive: true })).filter((file) =>
        file.endsWith("results.json"),
      );
      assert.equal(files.length, 1);
      const latest = JSON.parse(await readFile(join(out, files[0]), "utf8"));
      assert.equal(latest.result, "failed");
      assert.match(latest.errors.join(), runner === "desktop" ? /display/i : /missing/);
      assert.equal(statusOf([latest, prior], platform).status, "failed");
    },
  );
}

test("a release is signed off only when every platform has its own evidence", () => {
  assert.equal(judge(all(), wanted).complete, true);
  assert.equal(judge([], wanted).complete, false);
  for (const platform of Object.keys(PLATFORMS)) {
    const missing = all().filter((record) => record.platform !== platform);
    assert.equal(judge(missing, wanted).complete, false, platform);
    assert.equal(statusOf(missing, platform).status, "outstanding");
  }
});

test("evidence of another candidate, plugin revision, app or daemon does not count", () => {
  const other = "c".repeat(40);
  for (const change of [
    { candidate: other },
    { plugin: other },
    { paseo: { requested: paseo, app: "0.21.6", daemon: paseo } },
    { paseo: { requested: paseo, app: paseo, daemon: "0.21.6" } },
    { build: { name: "Paseo", sha256: "" } },
  ]) {
    assert.notEqual(
      statusOf([automated("desktop-linux", change)], "desktop-linux").status,
      "passed",
      JSON.stringify(change),
    );
  }
});

test("an automated run counts only with every check passed once", () => {
  const [first, ...rest] = automated("desktop-linux").checks;
  for (const checks of [
    rest,
    [first, first, ...rest],
    [{ ...first, ok: false }, ...rest],
    [first, ...rest, { id: "unknown", ok: true }],
    undefined,
  ]) {
    assert.equal(
      statusOf([automated("desktop-linux", { checks })], "desktop-linux").status,
      "failed",
    );
  }
  assert.equal(
    statusOf([automated("desktop-linux", { result: "failed" })], "desktop-linux").status,
    "failed",
  );
});

test("the newest automated run decides, and a person cannot sign off over a failed one", () => {
  const failed = automated("desktop-linux", {
    result: "failed",
    startedAt: "2026-12-27T11:00:00.000Z",
  });
  assert.equal(statusOf([failed, automated("desktop-linux")], "desktop-linux").status, "failed");
  assert.equal(statusOf([failed, manual("desktop-linux")], "desktop-linux").status, "failed");
  const later = automated("desktop-linux", { startedAt: "2026-12-27T11:30:00.000Z" });
  assert.equal(statusOf([later, failed], "desktop-linux").status, "passed");
});

test("a later run that failed before the app showed its version is still the newest", () => {
  const unseen = automated("desktop-linux", {
    startedAt: "2026-12-27T11:00:00.000Z",
    result: "failed",
    checks: [],
    build: null,
    plugin: null,
    paseo: { requested: paseo, app: null, daemon: null },
  });
  for (const late of [unseen, { ...unseen, result: "running" }]) {
    assert.equal(statusOf([automated("desktop-linux"), late], "desktop-linux").status, "failed");
    assert.equal(statusOf([manual("desktop-linux"), late], "desktop-linux").status, "failed");
  }
  const otherVersion = { ...unseen, paseo: { ...unseen.paseo, requested: "0.21.6" } };
  assert.equal(
    statusOf([automated("desktop-linux"), otherVersion], "desktop-linux").status,
    "passed",
  );
});

test("evidence from a local copy of the plugin does not count for a release", () => {
  for (const source of ["file:///home/me/plugin", undefined]) {
    assert.equal(
      statusOf([automated("desktop-linux", { source })], "desktop-linux").status,
      "outstanding",
      source,
    );
    assert.equal(
      statusOf([manual("desktop-macos", { source })], "desktop-macos").status,
      "outstanding",
      source,
    );
    assert.equal(
      statusOf(
        [
          automated("desktop-linux"),
          automated("desktop-linux", { source, startedAt: "2026-12-27T11:00:00.000Z" }),
        ],
        "desktop-linux",
      ).status,
      "passed",
    );
  }
});

test("a platform without a runner accepts only what a person saw", () => {
  for (const platform of Object.keys(PLATFORMS).filter((name) => !PLATFORMS[name].automated)) {
    assert.equal(statusOf([automated(platform)], platform).status, "outstanding", platform);
    assert.equal(
      statusOf([automated(platform), manual(platform)], platform).status,
      "signed-off",
      platform,
    );
  }
});

test("a manual sign-off needs who, when, where, a clean profile and an observation for every check", () => {
  assert.equal(statusOf([manual("desktop-macos")], "desktop-macos").status, "signed-off");
  assert.equal(
    statusOf(
      [manualTemplate({ platform: "desktop-macos", candidate, paseo, source: RELEASE_SOURCE })],
      "desktop-macos",
    ).status,
    "outstanding",
  );
  const [first, ...rest] = manual("desktop-macos").checks;
  for (const change of [
    { tester: " " },
    { device: "" },
    { date: "yesterday" },
    { date: "2026-02-31" },
    { date: "2027-01-02" },
    { cleanProfile: false },
    { checks: [{ ...first, observed: " " }, ...rest] },
    { checks: [{ ...first, ok: null }, ...rest] },
    { checks: rest },
  ]) {
    assert.equal(
      statusOf([manual("desktop-macos", change)], "desktop-macos").status,
      "outstanding",
      JSON.stringify(change),
    );
  }
});

test("a store build is identified by its name and build number, and any other build by its file", () => {
  const named = { name: "Paseo 0.22.4 (2204)", sha256: "" };
  assert.equal(statusOf([manual("ios", { build: named })], "ios").status, "signed-off");
  assert.equal(
    statusOf([manual("ios", { build: { name: "", sha256: "" } })], "ios").status,
    "outstanding",
  );
  assert.equal(
    statusOf([manual("android-device", { build: named })], "android-device").status,
    "outstanding",
  );
});

test("an observed failure is reported as one", () => {
  const [first, ...rest] = manual("android-device").checks;
  const row = statusOf(
    [
      manual("android-device", {
        checks: [{ ...first, ok: false, observed: "wrong app" }, ...rest],
      }),
    ],
    "android-device",
  );
  assert.equal(row.status, "failed");
});

test("signing off by hand where a runner exists must say what blocked the runner", () => {
  assert.equal(statusOf([manual("android-emulator")], "android-emulator").status, "signed-off");
  assert.equal(
    statusOf([manual("android-emulator", { automationBlocked: "" })], "android-emulator").status,
    "outstanding",
  );
});

test("the command reads a folder of runs and fails until the evidence is complete", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "uar-signoff-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = (...args) =>
    new Promise((done) =>
      execFile(
        process.execPath,
        [fileURLToPath(new URL("signoff.mjs", import.meta.url)), ...args],
        (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr }),
      ),
    );
  const about = ["--candidate", candidate, "--paseo", paseo];
  const evidence = join(dir, "evidence");
  for (const record of all()) {
    await mkdir(join(evidence, record.platform), { recursive: true });
    await writeFile(
      join(evidence, record.platform, "results.json"),
      JSON.stringify({ ...record, date: record.date && "2026-12-26" }),
    );
  }
  const complete = await command("verify", ...about, "--evidence", evidence);
  assert.equal(complete.code, 0, complete.stderr + complete.stdout);
  await rm(join(evidence, "ios"), { recursive: true });
  const incomplete = await command("verify", ...about, "--evidence", evidence);
  assert.equal(incomplete.code, 1);
  assert.match(incomplete.stdout, /ios\s+outstanding/);
  await writeFile(join(evidence, "results.json"), "{");
  assert.equal((await command("verify", ...about, "--evidence", evidence)).code, 1);
  assert.equal(
    (await command("verify", "--candidate", "main", "--paseo", paseo, "--evidence", evidence)).code,
    1,
  );
});
