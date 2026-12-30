import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { paseoPackages } from "./paseo-versions.mjs";

const paseo = [...paseoPackages.keys()][0];
const run = async (t, options, env = () => ({}), unlock = async () => {}) => {
  const dir = await mkdtemp(join(tmpdir(), "uar-run-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const reports = join(dir, "reports");
  const given = await options(dir);
  const { code, stderr } = await new Promise((done) => {
    execFile(
      process.execPath,
      [fileURLToPath(new URL("./run.mjs", import.meta.url)), "--report-dir", reports, ...given],
      { env: { ...process.env, ...env(dir) } },
      (error, _out, err) => done({ code: error?.code ?? 0, stderr: err }),
    );
  });
  await unlock();
  const names = await readdir(reports).catch(() => []);
  return {
    code,
    stderr,
    results: await Promise.all(
      names.map(async (name) => JSON.parse(await readFile(join(reports, name), "utf8"))),
    ),
  };
};

test("a run that ends before its first check still leaves one result that tells what stopped it", async (t) => {
  const lane = ["--paseo", paseo, "--provider", "claude"];
  const cases = {
    "cli-version": () => [...lane, "--cli-path", process.execPath, "--expect-cli", "0.0.1"],
    "cli-not-started": (dir) => [...lane, "--cli-path", join(dir, "missing")],
    "paseo-not-installed": (dir) => [...lane, "--cli-path", process.execPath, "--tools", dir],
  };
  for (const [failure, options] of Object.entries(cases)) {
    const { code, stderr, results } = await run(t, options);
    assert.equal(code, 1, stderr);
    assert.equal(results.length, 1, `${failure}: ${stderr}`);
    const [result] = results;
    assert.deepEqual(
      [result.result, result.failure, result.paseo, result.provider],
      ["failed", failure, paseo, "claude"],
      stderr,
    );
    assert.match(result.sha, /^[0-9a-f]{40}$/);
    assert.deepEqual([...new Set(result.checks.map((check) => check.result))], ["not-run"]);
    assert.doesNotMatch(JSON.stringify(result), /uar-run-|missing/);
  }
});

// Node prints its version with a leading v, as OpenCode does.
test("the expected CLI version matches exactly, with or without a leading v", async (t) => {
  const { node } = process.versions;
  for (const [expected, failure] of [
    [node, "paseo-not-installed"],
    [`${node}0`, "cli-version"],
    [node.slice(1), "cli-version"],
  ]) {
    const { stderr, results } = await run(t, (dir) => [
      "--paseo",
      paseo,
      "--provider",
      "opencode",
      "--cli-path",
      process.execPath,
      "--expect-cli",
      expected,
      "--tools",
      dir,
    ]);
    assert.equal(results[0]?.failure, failure, `${expected}: ${stderr}`);
  }
});

test("a checkout without its complete history is refused before the daemon starts", async (t) => {
  // Git takes the list of cut-off commits from this file, so the checkout itself stays as it is.
  const { code, stderr, results } = await run(
    t,
    async (dir) => {
      const cli = join(dir, "node_modules", paseoPackages.get(paseo));
      await mkdir(cli, { recursive: true });
      await writeFile(join(cli, "package.json"), JSON.stringify({ version: paseo }));
      await writeFile(join(dir, "shallow"), `${"a".repeat(40)}\n`);
      return [
        "--paseo",
        paseo,
        "--provider",
        "claude",
        "--cli-path",
        process.execPath,
        "--tools",
        dir,
      ];
    },
    (dir) => ({ GIT_SHALLOW_FILE: join(dir, "shallow") }),
  );
  assert.equal(code, 1);
  assert.match(stderr, /git fetch --unshallow/);
  assert.deepEqual(
    [results[0].failure, ...new Set(results[0].checks.map((check) => check.result))],
    ["checkout-shallow", "not-run"],
  );
});

const posixUser = {
  skip:
    (process.platform === "win32" || process.getuid() === 0) &&
    "needs a folder its owner cannot empty",
};
test(
  "a run directory that cannot be removed costs neither the result nor the reason the setup failed",
  posixUser,
  async (t) => {
    let locked;
    const { code, stderr, results } = await run(
      t,
      async (dir) => {
        const cli = join(dir, "cli");
        locked = join(dir, "locked");
        await writeFile(
          cli,
          `#!/bin/sh\nmkdir "$TMPDIR/kept" && touch "$TMPDIR/kept/file" && chmod 500 "$TMPDIR/kept" && echo "$TMPDIR/kept" > '${locked}'\necho 1.0.0\n`,
        );
        await chmod(cli, 0o755);
        return [
          "--paseo",
          paseo,
          "--provider",
          "claude",
          "--cli-path",
          cli,
          "--expect-cli",
          "2.0.0",
        ];
      },
      (dir) => ({ TMPDIR: dir }),
      async () => chmod((await readFile(locked, "utf8")).trim(), 0o700),
    );
    assert.equal(code, 1);
    assert.match(stderr, /EACCES/);
    assert.deepEqual(
      results.map(({ result, failure }) => [result, failure]),
      [["failed", "cli-version"]],
      stderr,
    );
  },
);

test("options that name no lane are refused without a result", async (t) => {
  const { code, stderr, results } = await run(t, () => [
    "--paseo",
    "0.0.0",
    "--provider",
    "claude",
    "--cli-path",
    process.execPath,
  ]);
  assert.deepEqual([code, results], [1, []]);
  assert.match(stderr, /0\.0\.0 is not pinned/);
});
