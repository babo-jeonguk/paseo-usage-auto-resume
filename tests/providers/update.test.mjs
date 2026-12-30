import { parse } from "yaml";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { INSTALLS, PINS, readPin, updateLanes } from "./catalog.mjs";
import { main } from "./update-cli.mjs";
import {
  failureText,
  githubReleases,
  judgeLanes,
  npmReleases,
  prBody,
  selectCandidate,
  STAGES,
} from "./update.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2030-01-10T00:00:00Z");
const TESTED = "a".repeat(40),
  MOVED = "b".repeat(40),
  PUSHED = "c".repeat(40);
const MAIN = {
  GITHUB_REF: "refs/heads/main",
  GITHUB_SHA: TESTED,
  GITHUB_RUN_ID: "7",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REPOSITORY: "o/r",
  GITHUB_REPOSITORY_OWNER: "owner",
};
const BOT = { login: "github-actions[bot]", type: "Bot" };
const RUN_URL = "https://github.com/o/r/actions/runs/7";
const old = "2030-01-01T00:00:00Z";

test("the newest release that is old enough, stable and not beyond latest is chosen", () => {
  const releases = npmReleases({
    "dist-tags": { latest: "1.4.0" },
    versions: {
      "1.0.0": {},
      "1.1.0": {},
      "1.2.0": {},
      "1.3.0": { deprecated: "broken" },
      "1.4.0": {},
      "1.5.0": {},
      "1.2.1-beta.1": {},
      "1.2.2": {},
    },
    time: {
      "1.0.0": old,
      "1.1.0": old,
      "1.2.0": old,
      "1.3.0": old,
      "1.4.0": "2030-01-08T00:00:00Z",
      "1.5.0": old,
      "1.2.1-beta.1": old,
      "1.2.2": "unknown",
    },
  });
  assert.equal(selectCandidate(releases, "1.0.0", NOW, 3 * DAY), "1.2.0");
  assert.equal(selectCandidate(releases, "1.0.0", NOW, DAY), "1.4.0");
  assert.equal(selectCandidate(releases, "1.2.0", NOW, 3 * DAY), null);
  assert.throws(() => npmReleases({ versions: {} }), /registry/);
});

test("GitHub drafts, prereleases and tags that are not versions are no candidates", () => {
  const release = (tag_name, over) => ({
    tag_name,
    published_at: old,
    draft: false,
    prerelease: false,
    ...over,
  });
  const releases = githubReleases([
    release("1.6.3"),
    release("1.6.4", { draft: true }),
    release("1.6.5", { prerelease: true }),
    release("cli-rs-v2.0.0"),
    release("1.10.0"),
  ]);
  assert.equal(selectCandidate(releases, "1.6.0", NOW, DAY), "1.10.0");
});

const lanes = updateLanes("claude", ["0.16.0", "0.22.4"]);
const step = (name, conclusion) => ({ name, conclusion });
const passed = (lane) => ({
  name: lane.name,
  conclusion: "success",
  steps: Object.keys(STAGES).map((name) => step(name, "success")),
});
const failedAt = (lane, name) => ({
  name: lane.name,
  conclusion: "failure",
  steps: [step(name, "failure")],
});
const install = "Install the candidate CLI",
  account = "Check launch and account",
  simulation = "Simulate usage limits";

test("an update passes only when every lane passed, and is blamed only for its own stages", () => {
  assert.deepEqual(judgeLanes(lanes, lanes.map(passed)), {
    result: "passed",
    failures: [],
    incomplete: [],
  });
  const [first, ...rest] = lanes;
  for (const [name, stage] of [
    [install, "install"],
    [account, "account"],
    [simulation, "simulation"],
  ]) {
    const verdict = judgeLanes(lanes, [failedAt(first, name), ...rest.map(passed)]);
    assert.deepEqual([verdict.result, verdict.failures], ["failed", [{ lane: first.name, stage }]]);
  }
  for (const jobs of [
    rest.map(passed),
    [passed(first), passed(first), ...rest.map(passed)],
    [{ ...passed(first), conclusion: "cancelled" }, ...rest.map(passed)],
    [{ ...passed(first), conclusion: null }, ...rest.map(passed)],
    [failedAt(first, "Run npm ci"), ...rest.map(passed)],
    [failedAt(first, "Run npm ci"), failedAt(rest[0], install), ...rest.slice(1).map(passed)],
  ])
    assert.deepEqual(
      [judgeLanes(lanes, jobs).result, judgeLanes(lanes, jobs).incomplete],
      ["incomplete", [first.name]],
    );
});

test("the workflow names the steps and jobs the report reads", async () => {
  const text = await readFile(
    fileURLToPath(new URL("../../.github/workflows/provider-update.yml", import.meta.url)),
    "utf8",
  );
  const { jobs } = parse(text);
  const { name, steps } = jobs.validate;
  assert.deepEqual(Object.keys(STAGES), [install, account, simulation]);
  for (const stage of [install, account, simulation])
    assert.equal(steps.filter((step) => step.name === stage).length, 1, stage);
  assert.equal(name, "${{ matrix.name }}");
  assert(steps.some((step) => step.run?.includes('--expect-cli "$CLI_VERSION"')));
  const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(
    checkout?.with?.["fetch-depth"],
    0,
    "Paseo cannot partially clone a shallow checkout",
  );
  for (const job of Object.values(jobs)) {
    for (const step of job.steps.filter((step) => step.uses?.startsWith("actions/checkout@"))) {
      assert.equal(step.with?.ref, undefined, "each job checks out the triggering commit");
      assert.equal(step.with?.["persist-credentials"], false);
    }
  }
});

async function world(
  t,
  {
    issues = [],
    pulls = [],
    comments = {},
    jobs = [],
    latest = "99.0.0",
    fail,
    refusal = "refused",
    remote = { main: TESTED },
    branches = [],
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "uar-update-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pins = join(dir, "pins"),
    out = join(dir, "out");
  await cp(PINS, pins, { recursive: true });
  const calls = [],
    outputs = {},
    summaries = [];
  const io = {
    env: MAIN,
    pins,
    now: () => NOW,
    log: () => {},
    summary: async (text) => {
      summaries.push(text);
    },
    output: async (values) => {
      Object.assign(outputs, values);
    },
    json: async (url) =>
      url.startsWith("https://registry.npmjs.org/")
        ? { "dist-tags": { latest }, versions: { [latest]: {} }, time: { [latest]: old } }
        : {
            version: latest,
            platforms: {
              "linux-x64": { binary: "claude", checksum: "a".repeat(64) },
              "win32-x64": { binary: "claude.exe", checksum: "b".repeat(64) },
            },
          },
    npmLock: async (manifest) => {
      const { dependencies } = JSON.parse(manifest);
      const [[name, version]] = Object.entries(dependencies);
      const entry = (path, more) => ({
        version,
        resolved: `https://registry.npmjs.org/${path}/-/x-${version}.tgz`,
        integrity: "sha512-eA==",
        ...more,
      });
      return JSON.stringify({
        lockfileVersion: 3,
        packages: {
          "": { dependencies },
          [`node_modules/${name}`]: entry(name),
          "node_modules/mac-arm": entry("mac-arm", { os: ["darwin"], cpu: ["arm64"] }),
          "node_modules/mac-intel": entry("mac-intel", { os: ["darwin"], cpu: ["x64"] }),
          "node_modules/linux": entry("linux", { os: ["linux"], cpu: ["x64"] }),
          "node_modules/windows": entry("windows", { os: ["win32"], cpu: ["x64"] }),
        },
      });
    },
    gh: async (args, input) => {
      const line = args.join(" ");
      if (args[0] === "api") {
        if (line.includes("/matching-refs/")) {
          const prefix = `refs/${/matching-refs\/(\S+)/.exec(line)[1]}`;
          return JSON.stringify([
            branches
              .map((name) => ({ ref: `refs/heads/${name}` }))
              .filter(({ ref }) => ref.startsWith(prefix)),
          ]);
        }
        if (line.includes("/pulls?")) return JSON.stringify([pulls]);
        if (line.includes("/comments?"))
          return JSON.stringify([comments[/issues\/(\d+)\//.exec(line)[1]] ?? []]);
        if (line.includes("/issues?")) return JSON.stringify([issues]);
        if (line.includes("/jobs?")) return JSON.stringify([{ jobs }]);
        if (line.endsWith("/releases/tags/98.0.0")) {
          const names = [
            "agy_cli_linux_x64.tar.gz",
            "agy_cli_windows_x64.zip",
            "agy_cli_mac_arm64.tar.gz",
            "agy_cli_mac_x64.tar.gz",
          ];
          return JSON.stringify({
            assets: names.map((name) => ({
              name,
              browser_download_url: `https://example.test/98.0.0/${name}`,
              digest: "sha256:" + "d".repeat(64),
            })),
          });
        }
        if (line.includes("/releases?")) return JSON.stringify([]);
        throw new Error(`unexpected read ${line}`);
      }
      calls.push([`gh ${args[0]} ${args[1]}`, args, input]);
      if (fail === `${args[0]} ${args[1]}`) throw new Error(refusal);
      return "";
    },
    git: async (args) => {
      if (args[0] === "rev-parse")
        return `${calls.some(([name]) => name === "git commit") ? PUSHED : TESTED}\n`;
      if (args[0] === "ls-remote")
        return args
          .slice(2)
          .map((ref) => ref.replace("refs/heads/", ""))
          .filter((name) => remote[name])
          .map((name) => `${remote[name]}\trefs/heads/${name}\n`)
          .join("");
      calls.push([
        `git ${args.find((word, index) => word !== "-c" && args[index - 1] !== "-c")}`,
        args,
      ]);
      return "";
    },
  };
  const select = (...more) => main(["select", "--out", out, ...more], io);
  const report = (...more) =>
    main(
      ["report", "--dir", out, "--proposals", outputs.proposals, "--run-url", RUN_URL, ...more],
      io,
    );
  return {
    io,
    pins,
    out,
    calls,
    outputs,
    summaries,
    branches,
    select,
    report,
    setJobs: (next) => {
      jobs = next;
    },
  };
}

test("selecting reads GitHub, writes nothing to it and describes lanes and pins of each newer release", async (t) => {
  const { calls, outputs, select } = await world(t);
  await select();
  const proposals = JSON.parse(outputs.proposals);
  assert.deepEqual(
    proposals.map(({ provider, candidate }) => [provider, candidate]),
    [
      ["claude", "99.0.0"],
      ["codex", "99.0.0"],
      ["opencode", "99.0.0"],
    ],
  );
  assert.equal(
    JSON.parse(outputs.lanes).length,
    proposals.flatMap(({ provider }) => updateLanes(provider, ["a", "b"])).length,
  );
  assert.deepEqual(calls, []);
});

test("a release already proposed or already reported is left alone until a manual run", async (t) => {
  const proposed = {
    pulls: [
      {
        number: 5,
        state: "open",
        user: BOT,
        head: { ref: "chore/provider-update-claude-99.0.0-5-1" },
        body: prBody({
          provider: "claude",
          candidate: "99.0.0",
          pinned: "1.0.0",
          runUrl: RUN_URL,
          lanes,
        }),
      },
    ],
  };
  const reported = {
    issues: [{ number: 6, user: BOT, body: "x" }],
    comments: {
      6: [
        {
          user: BOT,
          body: failureText({
            provider: "claude",
            candidate: "99.0.0",
            pinned: "1.0.0",
            runUrl: RUN_URL,
            failures: [],
          }),
        },
      ],
    },
  };
  for (const records of [proposed, reported]) {
    const { outputs, select } = await world(t, records);
    await select("--provider", "claude");
    assert.equal(outputs.lanes, "[]");
    await select("--provider", "claude", "--force");
    assert.notEqual(outputs.lanes, "[]");
  }
  const someone = { login: "someone", type: "User" };
  for (const records of [
    { pulls: [{ ...proposed.pulls[0], user: someone }] },
    { issues: [{ ...reported.issues[0], user: someone, body: reported.comments[6][0].body }] },
  ]) {
    const stranger = await world(t, records);
    await stranger.select("--provider", "claude");
    assert.notEqual(stranger.outputs.lanes, "[]", "only the bot's own records count");
  }
});

test("a proposal is applied only as it was selected", async (t) => {
  const { io, outputs, out, pins, select } = await world(t);
  await select("--provider", "codex");
  const [{ sha256 }] = JSON.parse(outputs.proposals);
  const apply = (digest) =>
    main(["apply", "--dir", out, "--provider", "codex", "--sha256", digest], io);
  await assert.rejects(apply("0".repeat(64)), /sha256/);
  const held = await readPin("codex-npm", pins);
  await apply(sha256);
  assert.equal((await readPin("codex-npm-current", pins)).version, "99.0.0");
  assert.deepEqual(await readPin("codex-npm", pins), held, "a held pin does not move");
});

const botPull = (version, over) => ({
  number: 5,
  state: "open",
  user: BOT,
  head: { ref: `chore/provider-update-claude-${version}-5-1` },
  body: `<!-- provider-update provider=claude version=${version} -->`,
  ...over,
});
const BRANCH = "chore/provider-update-claude-99.0.0-7-2";

test("a passed update becomes one branch and one pull request that change only that provider's pins", async (t) => {
  const run = await world(t);
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).map(passed));
  await run.report();
  assert.deepEqual(
    run.calls.map(([name]) => name),
    ["git checkout", "git add", "git commit", "git push", "gh label create", "gh pr create"],
  );
  const [checkout, add, , push, , create] = run.calls;
  assert.deepEqual(checkout[1], ["checkout", "-b", BRANCH, TESTED]);
  assert.deepEqual(add[1], [
    "add",
    "--",
    "tests/providers/pins/claude-native",
    "tests/providers/pins/claude-npm",
  ]);
  assert.deepEqual(push[1], ["push", "origin", `HEAD:refs/heads/${BRANCH}`]);
  assert.equal(create[1][create[1].indexOf("--head") + 1], BRANCH);
  assert.match(create[2], /version=99\.0\.0/);
  assert.match(create[2], new RegExp(RUN_URL));
});

test("an open proposal keeps its branch and text, and a newer release gets its own", async (t) => {
  const open = (version) => ({ pulls: [botPull(version)], branches: [botPull(version).head.ref] });
  const newer = await world(t, open("98.0.0"));
  await newer.select("--provider", "claude");
  newer.setJobs(lanesOf(newer).map(passed));
  await newer.report();
  assert.equal(newer.calls.at(-1)[0], "gh pr create");
  assert.match(newer.calls.at(-1)[2], /#5/);
  const same = await world(t, open("99.0.0"));
  await same.select("--provider", "claude", "--force");
  same.setJobs(lanesOf(same).map(passed));
  await same.report();
  assert.deepEqual(same.calls, []);
});

test("nothing is published once main has left the commit the release was checked on", async (t) => {
  for (const outcome of [passed, (lane) => failedAt(lane, install)]) {
    const run = await world(t, { remote: { main: MOVED } });
    await run.select("--provider", "claude");
    run.setJobs(lanesOf(run).map(outcome));
    await assert.rejects(run.report(), /main moved/);
    assert.deepEqual(run.calls, []);
  }
});

test("a report from another checkout than the checked commit publishes nothing", async (t) => {
  const run = await world(t, { remote: { main: MOVED } });
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).map(passed));
  run.io.env = { ...MAIN, GITHUB_SHA: MOVED };
  await assert.rejects(run.report(), /checkout/);
  assert.deepEqual(run.calls, []);
});

const NOT_PERMITTED =
  "gh pr create failed: pull request create failed: GraphQL: GitHub Actions is not permitted to create or approve pull requests (createPullRequest)";
const compareLink = (summary) => new URL(/\]\((https:[^)]+)\)/.exec(summary)[1]);

test("when Actions may not open pull requests, the run fails and links the pushed branch for a maintainer", async (t) => {
  const run = await world(t, { fail: "pr create", refusal: NOT_PERMITTED });
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).map(passed));
  await assert.rejects(run.report(), /no pull request was opened/);
  assert.equal(run.calls.filter(([name]) => name === "git push").length, 1);
  assert.equal(run.summaries.length, 1);
  assert.match(run.summaries[0], /No pull request was opened/);
  const link = compareLink(run.summaries[0]);
  assert.equal(link.origin + link.pathname, `https://github.com/o/r/compare/main...${BRANCH}`);
  assert.match(link.searchParams.get("title"), /Claude Code 99\.0\.0/);
  assert.match(link.searchParams.get("body"), /validate \(claude-npm/);
  for (const text of [run.summaries[0], link.searchParams.get("body")])
    assert.ok(
      text.includes(PUSHED),
      "what passed is a commit, not whatever the branch holds later",
    );
});

test("any other refusal is not taken for the setting", async (t) => {
  for (const refusal of [
    "HTTP 502",
    "HTTP 403: Resource not accessible by integration",
    "a pull request already exists",
  ]) {
    const run = await world(t, { fail: "pr create", refusal });
    await run.select("--provider", "claude");
    run.setJobs(lanesOf(run).map(passed));
    await assert.rejects(run.report(), (error) => error.message.includes(refusal));
    assert.deepEqual(run.summaries, []);
  }
});

const EARLIER = "chore/provider-update-claude-98.0.0-5-1";
const manual = (ref, state) => ({
  number: 6,
  state,
  user: { login: "someone", type: "User" },
  head: { ref },
  body: "<!-- provider-update provider=claude version=99.0.0 -->",
});

test("a branch without the bot's pull request is no evidence: its release is checked again, not pushed over, and linked as unverified", async (t) => {
  for (const [branch, pulls] of [
    [BRANCH.replace("-7-2", "-5-1"), []],
    [EARLIER, []],
    [EARLIER, [manual(EARLIER, "open")]],
    [BRANCH.replace("-7-2", "-5-1"), [manual(BRANCH.replace("-7-2", "-5-1"), "closed")]],
  ]) {
    const run = await world(t, { branches: [branch], pulls });
    await run.select("--provider", "claude");
    assert.equal(JSON.parse(run.outputs.proposals)[0]?.candidate, "99.0.0", branch);
    run.setJobs(lanesOf(run).map(passed));
    await assert.rejects(run.report(), /99\.0\.0 passed.*nothing was pushed/);
    assert.deepEqual(run.calls, []);
    const [summary, ...others] = run.summaries;
    assert.deepEqual(others, []);
    assert.match(summary, /99\.0\.0 passed/);
    assert.ok(summary.includes(RUN_URL));
    assert.match(summary, /not verified/);
    const link = compareLink(summary.slice(summary.indexOf("[Compare it")));
    assert.equal(link.pathname, `/o/r/compare/main...${branch}`);
    assert.equal(
      link.searchParams.get("body"),
      null,
      "no text vouches for a branch this run did not push",
    );
  }
});

test("a newer release that fails while an earlier branch waits still becomes an issue", async (t) => {
  const run = await world(t, { branches: [EARLIER] });
  await run.select("--provider", "claude");
  const [first, ...rest] = lanesOf(run);
  run.setJobs([failedAt(first, simulation), ...rest.map(passed)]);
  await run.report();
  assert.deepEqual(
    run.calls.map(([name]) => name),
    ["gh label create", "gh issue create"],
  );
  assert.match(run.calls.at(-1)[2], /version=99\.0\.0/);
});

test("the bot's own pull request, open or closed, settles its release and does not hold back a newer one", async (t) => {
  for (const state of ["open", "closed"]) {
    const same = await world(t, {
      pulls: [botPull("99.0.0", { state })],
      branches: [botPull("99.0.0").head.ref],
    });
    await same.select("--provider", "claude");
    assert.equal(same.outputs.lanes, "[]", state);
    const newer = await world(t, { pulls: [botPull("98.0.0", { state })], branches: [EARLIER] });
    await newer.select("--provider", "claude");
    newer.setJobs(lanesOf(newer).map(passed));
    await newer.report();
    assert.equal(newer.calls.at(-1)[0], "gh pr create", state);
    assert.equal(newer.calls.at(-1)[2].includes("#5"), state === "open");
  }
});

test("branches for a pinned release or of another name hold nothing back", async (t) => {
  const run = await world(t, {
    branches: ["chore/provider-update-claude-0.0.1-5-1", "chore/provider-update-claude-notes"],
  });
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).map(passed));
  await run.report();
  assert.equal(run.calls.at(-1)[0], "gh pr create");
});

test("a branch that already exists is left as it is", async (t) => {
  const run = await world(t, { remote: { main: TESTED, [BRANCH]: MOVED } });
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).map(passed));
  await assert.rejects(run.report(), /already exists/);
  assert.deepEqual(run.calls, []);
});

test("a failed update is reported with its stage and moves no pin", async (t) => {
  for (const [records, command] of [
    [{}, "gh issue create"],
    [
      {
        issues: [
          {
            number: 6,
            user: BOT,
            body: "<!-- provider-update-failure provider=claude version=98.0.0 -->",
          },
        ],
      },
      "gh issue comment",
    ],
  ]) {
    const run = await world(t, records);
    await run.select("--provider", "claude");
    const [first, ...rest] = lanesOf(run);
    run.setJobs([failedAt(first, simulation), ...rest.map(passed)]);
    await run.report();
    assert.equal(run.calls.at(-1)[0], command);
    assert.ok(run.calls.at(-1)[2].includes(`${first.name}: simulation`));
    assert.ok(!run.calls.some(([name]) => name.startsWith("git")));
  }
});

test("an update that was not fully checked fails the run and writes nothing", async (t) => {
  const run = await world(t);
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).slice(1).map(passed));
  await assert.rejects(run.report(), /not fully checked/);
  assert.deepEqual(run.calls, []);
  const [first, second, ...rest] = lanesOf(run);
  run.setJobs([
    failedAt(first, install),
    failedAt(second, "Run actions/checkout@v7"),
    ...rest.map(passed),
  ]);
  await assert.rejects(
    run.report(),
    (error) =>
      error.message.includes(second.name) && error.message.includes(`${first.name}: install`),
  );
  assert.deepEqual(run.calls, []);
  await run.select("--provider", "claude");
  assert.notEqual(run.outputs.lanes, "[]", "the next run checks the release again");
});

test("one provider's refused write does not hide another's outcome", async (t) => {
  const run = await world(t, { fail: "pr create" });
  await run.select();
  run.setJobs(
    lanesOf(run).map((lane) =>
      lane.provider === "opencode" ? failedAt(lane, install) : passed(lane),
    ),
  );
  await assert.rejects(run.report(), /refused/);
  assert.equal(run.calls.at(-1)[0], "gh issue create");
});

test("a preview writes nothing", async (t) => {
  const run = await world(t);
  await run.select("--provider", "claude");
  run.setJobs(lanesOf(run).map(passed));
  await run.report("--dry-run");
  assert.deepEqual(run.calls, []);
});

test("updates run from the base branch only", async (t) => {
  const { io, out } = await world(t);
  for (const args of [
    ["select", "--out", out],
    ["report", "--dir", out, "--proposals", "[]", "--run-url", RUN_URL],
  ])
    await assert.rejects(main(args, { ...io, env: { GITHUB_REF: "refs/heads/feature" } }), /main/);
});

test("every install of the catalog can be pinned again by hand", async (t) => {
  const { io, pins } = await world(t);
  for (const { id } of INSTALLS) {
    await main(["pin", "--id", id, "--version", "98.0.0"], io);
    assert.equal((await readPin(id, pins)).version, "98.0.0", id);
  }
});

function lanesOf({ outputs }) {
  return JSON.parse(outputs.lanes);
}
