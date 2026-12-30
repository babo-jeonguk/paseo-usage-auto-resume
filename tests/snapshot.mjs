// Tests one commit in a clone of its own, so edits made meanwhile cannot change what is tested. See docs/snapshot.md.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readOptions } from "./simulation/options.mjs";

const DEPENDENCIES = [".", "tests/simulation"];
const PROFILE = "weekly";
const GIT_MS = 60_000;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = async (...args) =>
  (
    await promisify(execFile)("git", ["-C", root, ...args], { windowsHide: true, timeout: GIT_MS })
  ).stdout.trim();
const at = (folder, name) => (folder === "." ? name : `${folder}/${name}`);

class StepFailed extends Error {
  name = "StepFailed";
  constructor(step, code, signal) {
    super(`${step} ${signal ? `received ${signal}` : `exited ${code}`}`);
    this.exit = signal ?? code;
  }
}

async function installedLocks(revision) {
  const locks = {};
  for (const folder of DEPENDENCIES) {
    const lock = at(folder, "package-lock.json"),
      modules = at(folder, "node_modules");
    locks[lock] = await git("rev-parse", "--verify", `${revision}:${lock}`);
    assert.equal(
      locks[lock],
      await git("rev-parse", "--verify", `HEAD:${lock}`),
      `${lock} differs in ${revision}: check that commit out and install its dependencies first`,
    );
    await access(join(root, modules)).catch((cause) => {
      throw new Error(
        `${modules} cannot be read; run npm ci --prefix ${folder} --ignore-scripts first`,
        { cause },
      );
    });
  }
  return locks;
}

// Read from the tested commit, which may plan other lanes than the current one.
async function planOf(checkout) {
  const load = (path) => import(pathToFileURL(join(checkout, path)).href);
  const [
    { lanes },
    { laneProblems, resultName },
    { simulationInstalls },
    { installCli },
    { PLATFORMS },
  ] = await Promise.all(
    [
      "tests/simulation/lanes.mjs",
      "tests/simulation/results.mjs",
      "tests/providers/catalog.mjs",
      "tests/providers/install.mjs",
      "tests/native-app/signoff.mjs",
    ].map(load),
  );
  return {
    lanes: lanes(PROFILE),
    laneProblems,
    resultName,
    simulationInstalls,
    installCli,
    platforms: Object.keys(PLATFORMS),
  };
}

const outstandingOf = (lanes, { resultName, platforms }) => [
  ...lanes.map((lane) => `simulation lane ${resultName(lane)}`),
  "install from GitHub, update from the previous release and rollback (e2e/e2e.mjs)",
  "web app screens (e2e/e2e.mjs --ui 1)",
  ...platforms.map((platform) => `native app on ${platform} (tests/native-app/signoff.mjs)`),
  "account checks against the installed CLIs (npm run test:native)",
];

function releaseSteps(
  { lanes, laneProblems, resultName, simulationInstalls, installCli },
  { directory, reportDir, revision, run },
) {
  const results = join(reportDir, "simulation"),
    installed = new Map();
  const cliPath = async (provider) => {
    if (!installed.has(provider)) {
      const { id } = simulationInstalls().find((install) => install.provider === provider);
      installed.set(provider, (await installCli({ id, root: join(directory, id) })).cliPath);
    }
    return installed.get(provider);
  };
  return lanes.map((lane) => ({
    name: resultName(lane),
    async run(name) {
      await run(name, process.execPath, [
        "tests/simulation/run.mjs",
        "--paseo",
        lane.paseo,
        "--provider",
        lane.provider,
        "--suite",
        lane.suite,
        ...(lane.upgradeFrom ? ["--upgrade-from", lane.upgradeFrom] : []),
        "--cli-path",
        await cliPath(lane.provider),
        "--report-dir",
        results,
      ]);
      assert.deepEqual(
        laneProblems([JSON.parse(await readFile(join(results, name), "utf8"))], {
          lanes: [lane],
          sha: revision,
        }),
        [],
      );
    },
  }));
}

async function main() {
  const value = readOptions(process.argv.slice(2), { values: ["--ref", "--suite"] });
  const suite = value("--suite", "check");
  assert(["check", "release"].includes(suite), `Unknown suite: ${suite}`);
  assert.equal(
    await git("status", "--porcelain", "--untracked-files=normal"),
    "",
    "Commit changes first: a snapshot tests committed files only. Use npm run check while editing.",
  );
  const revision = await git("rev-parse", "--verify", `${value("--ref", "HEAD")}^{commit}`);
  const report = {
    revision,
    suite,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    locks: await installedLocks(revision),
    startedAt: new Date().toISOString(),
    result: "failed",
    steps: [],
    outstanding: [],
  };
  const reportDir = join(root, "test-results", "snapshots", `${revision}-${Date.now()}`);
  await mkdir(reportDir, { recursive: true });
  const directory = await mkdtemp(join(tmpdir(), "uar-snapshot-"));
  const checkout = join(directory, "checkout");
  const linked = [];
  const run = (name, command, args, options) =>
    new Promise((done, fail) => {
      const child = spawn(command, args, {
        cwd: checkout,
        stdio: "inherit",
        windowsHide: true,
        env: { ...process.env, GITHUB_SHA: revision },
        ...options,
      });
      child.on("error", fail);
      child.on("exit", (code, signal) =>
        code === 0 ? done() : fail(new StepFailed(name, code, signal)),
      );
    });
  try {
    await git("clone", "--quiet", "--no-checkout", root, checkout);
    await git("-C", checkout, "checkout", "--quiet", "--detach", revision);
    for (const folder of DEPENDENCIES) {
      const modules = at(folder, "node_modules");
      await symlink(
        join(root, modules),
        join(checkout, modules),
        process.platform === "win32" ? "junction" : "dir",
      );
      linked.push(modules);
    }
    const plan = await planOf(checkout);
    const own =
      suite === "release" ? plan.lanes.filter(({ platform }) => platform === process.platform) : [];
    assert(
      suite !== "release" || own.length,
      `The release has no simulation lane for ${process.platform}`,
    );
    report.outstanding = outstandingOf(
      plan.lanes.filter((lane) => !own.includes(lane)),
      plan,
    );
    const steps = [
      { name: "check", run: (name) => run(name, "npm run check", [], { shell: true }) },
      {
        name: "bundle",
        run: (name) => run(name, process.execPath, ["tests/simulation/bundle.mjs"]),
      },
      ...(own.length
        ? releaseSteps({ ...plan, lanes: own }, { directory, reportDir, revision, run })
        : []),
    ];
    report.steps = steps.map(({ name }) => ({ name, result: "not-run" }));
    console.log(`Testing ${revision} in ${checkout}`);
    for (const [index, step] of steps.entries()) {
      const entry = report.steps[index],
        started = performance.now();
      console.log(`RUN  ${step.name}`);
      try {
        await step.run(step.name);
        entry.result = "passed";
      } catch (error) {
        // Error text can hold paths or output, so the report keeps only how the step ended.
        Object.assign(entry, {
          result: "failed",
          ...(error instanceof StepFailed ? { exit: error.exit } : {}),
        });
        throw error;
      } finally {
        entry.durationMs = Math.round(performance.now() - started);
      }
    }
    report.result = "passed";
  } catch (error) {
    console.error(error);
  }
  try {
    // Unlinked first, so that removing the clone cannot reach the shared dependencies.
    for (const path of linked) await unlink(join(checkout, path));
    await rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 400 });
  } catch (error) {
    report.result = "failed";
    report.cleanup = "failed";
    console.error(error);
  }
  report.finishedAt = new Date().toISOString();
  await writeFile(join(reportDir, "snapshot.json"), `${JSON.stringify(report, null, 2)}\n`);
  for (const item of report.outstanding) console.log(`OUTSTANDING ${item}`);
  console.log(
    `${report.result.toUpperCase()} ${revision} (${suite}); ${join(reportDir, "snapshot.json")}`,
  );
  if (report.result !== "passed") process.exitCode = 1;
}

await main();
