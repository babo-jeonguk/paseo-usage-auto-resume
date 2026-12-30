import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PLATFORMS } from "./native-app/signoff.mjs";
import { lanes as profileLanes } from "./simulation/lanes.mjs";
import { resultName } from "./simulation/results.mjs";

const project = dirname(dirname(fileURLToPath(import.meta.url)));
const execute = promisify(execFile);
const STARTED = "snapshot check started";
const LOCKS = ["package-lock.json", "tests/simulation/package-lock.json"];

// Waits for the test's go-ahead, then exits 7 only if it reads the committed value.
const CHECK = `
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
console.log('${STARTED}');
let ready = false;
for await (const line of createInterface({ input: process.stdin })) { ready = line === 'continue'; break; }
process.exit(ready && await readFile('value', 'utf8') === 'before' ? 7 : 2);
`;
// Two versions keep the lanes few.
const VERSIONS = ["0.18.2", "0.22.4"];
const PASEO_VERSIONS = `export * from './every-paseo-version.mjs';
export const paseoPackages = new Map(${JSON.stringify(VERSIONS.map((version) => [version, version]))});`;
// The weekly plan has no lane for some hosts these tests run on, so the fixture says where its lanes run.
const HERE = { linux: process.platform, win32: "elsewhere" };
const ELSEWHERE = { linux: "elsewhere", win32: "elsewhere" };
const placed = (lanes, places) =>
  lanes.map((lane) => ({ ...lane, platform: places[lane.platform] }));
const planned = (places) => `import { lanes as weekly } from './every-lane.mjs';
export const lanes = (profile) => (${placed})(weekly(profile), ${JSON.stringify(places)});`;
const PASSING = `console.log('${STARTED}');`;
const INSTALL = `
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function installCli({ id, root }) {
  await mkdir(root, { recursive: true });
  const cliPath = join(root, 'cli');
  await writeFile(cliPath, id);
  return { cliPath, version: '1.0.0', sha256: '0'.repeat(64) };
}
`;
const CATALOG = `export const simulationInstalls = () => ['claude', 'codex', 'antigravity', 'opencode'].map((provider) => ({ id: provider + '-pin', provider }));`;
// Writes the result a real run writes, for the CLI it was given.
const RUN = `
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createResult, writeResult } from './results.mjs';
import { expectedChecks } from './suites.mjs';
const { values } = parseArgs({ options: Object.fromEntries(['paseo', 'provider', 'suite', 'cli-path', 'upgrade-from', 'report-dir'].map((name) => [name, { type: 'string' }])) });
assert.equal(readFileSync(values['cli-path'], 'utf8'), values.provider + '-pin');
const lane = { paseo: values.paseo, provider: values.provider, suite: values.suite, upgradeFrom: values['upgrade-from'] };
const recorder = createResult({ ...lane, sha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() });
for (const id of expectedChecks(lane).slice(process.env.SNAPSHOT_TEST_INCOMPLETE ? 1 : 0)) recorder.passed(id, 1);
await writeResult(values['report-dir'], recorder.finish({}));
`;

async function repository(t, { check = PASSING, places = HERE } = {}) {
  const root = await mkdtemp(join(tmpdir(), "uar snapshot test "));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 400 }));
  const repo = join(root, "repo"),
    temp = join(root, "temp");
  await mkdir(temp);
  await writeFile(join(root, "gitconfig"), "[user]\nname = Test\nemail = test@example.invalid\n");
  const env = {
    ...process.env,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    SNAPSHOT_CANARY: "canary-secret",
  };
  const put = async (path, text) => {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), text);
  };
  for (const path of [
    "tests/snapshot.mjs",
    "tests/ci/placement.mjs",
    "tests/native-app/signoff.mjs",
    ...["account-instances", "providers", "waits"].map((name) => `e2e/support/${name}.mjs`),
    ...["options", "results", "suites"].map((name) => `tests/simulation/${name}.mjs`),
  ])
    await cp(join(project, path), join(repo, path));
  for (const [name, copy] of [
    ["paseo-versions", "every-paseo-version"],
    ["lanes", "every-lane"],
  ])
    await cp(
      join(project, `tests/simulation/${name}.mjs`),
      join(repo, `tests/simulation/${copy}.mjs`),
    );
  const files = {
    ".gitignore": "node_modules/\ntest-results/\n",
    "package.json": JSON.stringify({ type: "module", scripts: { check: "node check.mjs" } }),
    "check.mjs": check,
    value: "before",
    "tests/simulation/run.mjs": RUN,
    "tests/providers/install.mjs": INSTALL,
    "tests/providers/catalog.mjs": CATALOG,
    "tests/simulation/paseo-versions.mjs": PASEO_VERSIONS,
    "tests/simulation/lanes.mjs": planned(places),
    "tests/simulation/bundle.mjs":
      "import { readFileSync } from 'node:fs'; readFileSync('tests/simulation/node_modules/keep');",
    "node_modules/keep": "shared",
    "tests/simulation/node_modules/keep": "shared",
    ...Object.fromEntries(LOCKS.map((path) => [path, "{}\n"])),
  };
  for (const [path, text] of Object.entries(files)) await put(path, text);
  const git = async (...args) =>
    (await execute("git", ["-C", repo, ...args], { env })).stdout.trim();
  const commit = async (message) => {
    await git("add", ".");
    await git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  await git("init");
  const revision = await commit("initial");
  const reports = async () => readdir(join(repo, "test-results/snapshots")).catch(() => []);
  return {
    repo,
    env,
    put,
    commit,
    revision,
    reports,
    git,
    snapshot: (args = [], more = {}) =>
      execute(process.execPath, ["tests/snapshot.mjs", ...args], {
        cwd: repo,
        env: { ...env, ...more },
      }).then(
        ({ stdout, stderr }) => ({ code: 0, output: stdout + stderr }),
        ({ code, stdout, stderr }) => ({ code, output: stdout + stderr }),
      ),
    async report() {
      const found = await reports();
      assert.equal(found.length, 1);
      const dir = join(repo, "test-results/snapshots", found[0]),
        text = await readFile(join(dir, "snapshot.json"), "utf8");
      return { dir, text, ...JSON.parse(text) };
    },
    async leavesNothing() {
      assert.deepEqual(
        (await readdir(temp)).filter((name) => name.startsWith("uar-snapshot-")),
        [],
      );
      assert.equal((await git("worktree", "list")).split("\n").length, 1);
      for (const path of ["node_modules/keep", "tests/simulation/node_modules/keep"])
        assert.equal(await readFile(join(repo, path), "utf8"), "shared");
    },
  };
}
const results = ({ steps }) => steps.map(({ name, result }) => [name, result]);

test(
  "a snapshot keeps testing its commit while the source moves on, and fails with its check",
  { timeout: 180_000 },
  async (t) => {
    const { repo, env, put, commit, revision, report, leavesNothing } = await repository(t, {
      check: CHECK,
    });
    const child = spawn(process.execPath, ["tests/snapshot.mjs"], { cwd: repo, env });
    t.after(() => child.kill());
    const ended = once(child, "exit");
    let output = "";
    await new Promise((started, fail) => {
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => {
          output += chunk;
          if (output.includes(STARTED)) started();
        });
      ended.then(() => fail(new Error(`ended before its check started:\n${output}`)));
    });
    await put("value", "after");
    await commit("move on");
    child.stdin.end("continue\n");
    assert.equal((await ended)[0], 1, output);
    const written = await report();
    assert.equal(written.revision, revision);
    assert.equal(written.result, "failed");
    assert.deepEqual(results(written), [
      ["check", "failed"],
      ["bundle", "not-run"],
    ]);
    assert.equal(written.steps[0].exit, 7, output);
    for (const lane of placed(profileLanes("weekly", VERSIONS), HERE))
      assert.ok(
        written.outstanding.some((item) => item.includes(resultName(lane))),
        resultName(lane),
      );
    await leavesNothing();
  },
);

test(
  "a release snapshot runs each lane of this system and names what it leaves open",
  { timeout: 180_000 },
  async (t) => {
    const { snapshot, revision, report, repo, leavesNothing } = await repository(t);
    const { code, output } = await snapshot(["--suite", "release"]);
    assert.equal(code, 0, output);
    const written = await report(),
      lanes = placed(profileLanes("weekly", VERSIONS), HERE);
    const here = lanes.filter(({ platform }) => platform === process.platform),
      elsewhere = lanes.filter(({ platform }) => platform !== process.platform);
    assert.equal(written.result, "passed");
    assert.deepEqual(results(written), [
      ["check", "passed"],
      ["bundle", "passed"],
      ...here.map((lane) => [resultName(lane), "passed"]),
    ]);
    assert.deepEqual(
      (await readdir(join(written.dir, "simulation"))).sort(),
      here.map(resultName).sort(),
    );
    for (const lane of elsewhere)
      assert.ok(
        written.outstanding.some((item) => item.includes(resultName(lane))),
        resultName(lane),
      );
    for (const platform of Object.keys(PLATFORMS))
      assert.ok(
        written.outstanding.some((item) => item.includes(platform)),
        platform,
      );
    for (const open of [/install.*GitHub/i, /update.*previous release/i, /web app/i])
      assert.ok(
        written.outstanding.some((item) => open.test(item)),
        String(open),
      );
    for (const item of written.outstanding) assert.ok(output.includes(item), item);
    assert.equal(written.revision, revision);
    assert.deepEqual(Object.keys(written.locks), LOCKS);
    assert.ok(!written.text.includes("canary-secret") && !written.text.includes(repo));
    await leavesNothing();
  },
);

test(
  "a lane that ends well without its complete evidence fails the release",
  { timeout: 180_000 },
  async (t) => {
    const { snapshot, report, leavesNothing } = await repository(t);
    assert.equal(
      (await snapshot(["--suite", "release"], { SNAPSHOT_TEST_INCOMPLETE: "1" })).code,
      1,
    );
    const written = await report();
    assert.equal(written.result, "failed");
    assert.deepEqual(written.steps.map(({ result }) => result).slice(0, 4), [
      "passed",
      "passed",
      "failed",
      "not-run",
    ]);
    await leavesNothing();
  },
);

test(
  "a release is refused on a system that has no lane, before any step runs",
  { timeout: 180_000 },
  async (t) => {
    const { snapshot, report, leavesNothing } = await repository(t, { places: ELSEWHERE });
    const { code, output } = await snapshot(["--suite", "release"]);
    assert.equal(code, 1);
    assert.ok(output.includes(`no simulation lane for ${process.platform}`), output);
    assert.ok(!output.includes(STARTED));
    const written = await report();
    assert.deepEqual([written.result, written.steps], ["failed", []]);
    await leavesNothing();
  },
);

test(
  "an earlier commit is tested by --ref, unless the installed dependencies are not its own",
  { timeout: 180_000 },
  async (t) => {
    const { snapshot, put, commit, revision, report, reports, git, repo, leavesNothing } =
      await repository(t);
    await put("value", "after");
    await commit("move on");
    assert.equal((await snapshot(["--ref", revision])).code, 0);
    assert.equal((await report()).revision, revision);
    await rm(join(repo, "test-results"), { recursive: true });
    for (const path of LOCKS) {
      const before = await git("rev-parse", "HEAD");
      await put(path, `{"changed":"${path}"}\n`);
      await commit("another lock");
      const { code, output } = await snapshot(["--ref", before]);
      assert.equal(code, 1);
      assert.ok(output.includes(path), output);
    }
    assert.deepEqual(await reports(), []);
    await leavesNothing();
  },
);

test(
  "nothing runs for an uncommitted change, missing dependencies or a mistyped option",
  { timeout: 180_000 },
  async (t) => {
    const { snapshot, put, git, repo, reports } = await repository(t);
    const refused = async (args, reason) => {
      const { code, output } = await snapshot(args);
      assert.equal(code, 1);
      assert.match(output, reason);
      assert.ok(!output.includes(STARTED));
    };
    await refused(["--sute", "release"], /--sute/);
    await refused(["--suite", "full"], /full/);
    await refused(["--ref"], /--ref/);
    await refused(["--ref", "missing"], /missing/);
    await put("new.mjs", "");
    await refused([], /commit/i);
    await git("clean", "-f");
    await rm(join(repo, "tests/simulation/node_modules"), { recursive: true });
    await refused([], /tests\/simulation\/node_modules.*ci/);
    assert.deepEqual(await reports(), []);
  },
);
