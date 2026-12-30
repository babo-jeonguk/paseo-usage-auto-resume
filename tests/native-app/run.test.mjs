import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { releaseArgs, releaseRun } from "./run.mjs";
import { CHECKS } from "./signoff.mjs";

const candidate = "a".repeat(40);
const onRecord = async (out) => {
  const [folder] = await readdir(out);
  return JSON.parse(await readFile(join(out, folder, "results.json"), "utf8"));
};
async function run(t, scenario, { cut, prepared, started, ...options } = {}) {
  const out = await mkdtemp(join(tmpdir(), "uar-native-run-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const cli = await mkdtemp(join(tmpdir(), "uar-native-cli-"));
  t.after(() => rm(cli, { recursive: true, force: true }));
  await writeFile(join(cli, "package.json"), JSON.stringify({ version: "0.22.4" }));
  let root;
  const report = await releaseRun({
    platform: "desktop-linux",
    args: { candidate, out, cli, source: "git:x", path: "" },
    log: () => {},
    prepare: async () => {
      await prepared?.(out);
    },
    use: async ({ sandbox }, work) => {
      root = sandbox.root;
      await started?.(out);
      await work();
      if (cut) throw cut;
    },
    scenario,
    ...options,
  });
  if (root) t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(
    await onRecord(out),
    JSON.parse(JSON.stringify(report)),
    "the file says what the run says",
  );
  return { report, root, out };
}
const everyCheck = async ({ check }) => {
  for (const id of Object.keys(CHECKS)) await check(id, async () => "seen");
};

test("a run passes only with every check, and then removes its directory", async (t) => {
  const passed = await run(t, everyCheck);
  assert.equal(passed.report.result, "passed");
  assert.equal(existsSync(passed.root), false);
  const short = await run(t, async ({ check }) => {
    await check("identity", async () => "seen");
  });
  assert.equal(short.report.result, "failed");
  assert.match(short.report.errors.join(), /live recorded 0 times/);
});

test("a failed check fails the run, is photographed while the app still runs, and keeps the directory", async (t) => {
  const order = [];
  const { report, root } = await run(
    t,
    async ({ check }) => {
      await check("live", async () => {
        throw new Error("no pill");
      });
    },
    {
      screenshot: async (path) => {
        order.push("screenshot");
        assert(existsSync(dirname(path)));
      },
      clean: async () => {
        order.push("clean");
      },
    },
  );
  assert.equal(report.result, "failed");
  assert.deepEqual(
    report.checks.map(({ id, ok }) => [id, ok]),
    [["live", false]],
  );
  assert.match(report.errors[0], /no pill/);
  assert.deepEqual(order, ["screenshot", "clean"]);
  assert(existsSync(root));
});

test("a failure to clean up or a run cut short fails a run whose checks all passed", async (t) => {
  const dirty = await run(t, everyCheck, {
    clean: async () => {
      throw new Error("emulator still runs");
    },
  });
  assert.equal(dirty.report.result, "failed");
  const cut = await run(t, everyCheck, { cut: new Error("interrupted") });
  assert.equal(cut.report.result, "failed");
});

test("a run whose directory cannot be removed is recorded as failed", async (t) => {
  const seen = [];
  const { report, root } = await run(t, everyCheck, {
    remove: async (path) => {
      const [folder] = await readdir(seen.out);
      seen.push(JSON.parse(await readFile(join(seen.out, folder, "results.json"), "utf8")).result);
      throw Object.assign(new Error(`EBUSY: ${path}`), { code: "EBUSY" });
    },
    started: async (out) => {
      seen.out = out;
    },
  });
  assert.deepEqual(
    [...seen],
    ["running"],
    "no pass is on record while the directory is being removed",
  );
  assert.equal(report.result, "failed");
  assert.match(report.errors.join(), /EBUSY/);
  assert(existsSync(root));
});

test("a run names its candidate, version and source before anything starts", async (t) => {
  let early;
  const { report } = await run(t, everyCheck, {
    started: async (out) => {
      const [folder] = await readdir(out);
      early = JSON.parse(await readFile(join(out, folder, "results.json"), "utf8"));
    },
  });
  assert.deepEqual(
    { candidate: early.candidate, source: early.source, paseo: early.paseo, result: early.result },
    {
      candidate,
      source: "git:x",
      paseo: { requested: "0.22.4", app: null, daemon: null },
      result: "running",
    },
  );
  assert.equal(report.paseo.requested, "0.22.4");
});

test("what a runner lacks is recorded as a failure, and nothing starts", async (t) => {
  let early;
  const { report, root } = await run(t, everyCheck, {
    prepared: async (out) => {
      early = await onRecord(out);
      throw new Error("no display");
    },
  });
  assert.equal(early.result, "running");
  assert.equal(report.result, "failed");
  assert.match(report.errors[0], /no display/);
  assert.equal(root, undefined);
});

test("a run that gets no directory is recorded as failed", async (t) => {
  const saved = ["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]]),
    missing = join(tmpdir(), "uar-does-not-exist");
  const restore = () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const { report, root } = await run(t, everyCheck, {
    prepared: () => {
      for (const [name] of saved) process.env[name] = missing;
    },
  }).finally(restore);
  assert.equal(report.result, "failed");
  assert.match(report.errors.join(), /ENOENT/);
  assert.equal(root, undefined);
});

test("a check that ends after its run was cut short changes nothing on record", async (t) => {
  let finish, late;
  const { out } = await run(
    t,
    async ({ check }) => {
      late = check(
        "live",
        () =>
          new Promise((done) => {
            finish = done;
          }),
      );
    },
    { cut: new Error("deadline") },
  );
  const before = await onRecord(out);
  assert.deepEqual(
    before.checks.map(({ id, ok }) => [id, ok]),
    [["live", false]],
  );
  finish("seen");
  await assert.rejects(late, /the run has ended/);
  assert.deepEqual(await onRecord(out), before);
});

test("a result that cannot be saved is not reported as a pass", async (t) => {
  const said = [];
  let evidence;
  await assert.rejects(
    run(t, everyCheck, {
      log: (...words) => said.push(words.join(" ")),
      started: (out) => {
        evidence = out;
      },
      remove: async (root) => {
        for (const path of [root, evidence]) await rm(path, { recursive: true, force: true });
      },
    }),
    { code: "ENOENT" },
  );
  assert(said.some((line) => line.startsWith("OK")));
  assert(!said.some((line) => line.startsWith("passed")));
});

async function command(t, runner, args, env = {}) {
  const dir = await mkdtemp(join(tmpdir(), "uar-native-command-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const temp = join(dir, "tmp"),
    out = join(dir, "out");
  await mkdir(temp);
  await mkdir(join(dir, "tools", "node_modules", "playwright-core"), { recursive: true });
  await writeFile(
    join(dir, "tools", "node_modules", "playwright-core", "index.js"),
    "exports.chromium = {};",
  );
  await writeFile(join(dir, "package.json"), JSON.stringify({ version: "0.22.4" }));
  const here = (value) => value.replace("<dir>", dir);
  const { code, output } = await new Promise((done) =>
    execFile(
      process.execPath,
      [fileURLToPath(new URL(runner + ".mjs", import.meta.url)), ...args.map(here), "--out", out],
      {
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          TMPDIR: temp,
          ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, here(value)])),
        },
        timeout: 30_000,
      },
      (error, stdout, stderr) => done({ code: error ? error.code : 0, output: stdout + stderr }),
    ),
  );
  return {
    code,
    output,
    record: existsSync(out) ? await onRecord(out) : null,
    left: (await readdir(temp)).filter((name) => name.startsWith("Usage Auto Resume")),
  };
}
const release = ["--candidate", candidate, "--cli", "<dir>"],
  claude = ["--claude", "claude"];
const app = ["--app", "<dir>/missing-app"],
  apk = ["--apk", "<dir>/package.json"];
const display = { DISPLAY: ":0" },
  playwright = { PW_ROOT: "<dir>/tools/node_modules" };

for (const [lacks, runner, platform, args, env, error] of [
  ["PW_ROOT", "desktop", "desktop-linux", [...claude, ...app], display, /Set PW_ROOT/],
  [
    "playwright-core",
    "desktop",
    "desktop-linux",
    [...claude, ...app],
    { ...display, PW_ROOT: "<dir>/tmp" },
    /playwright-core/,
  ],
  [
    "its app folder",
    "desktop",
    "desktop-linux",
    [...claude, ...app],
    { ...display, ...playwright },
    /missing-app/,
  ],
  ["--app", "desktop", "desktop-linux", claude, { ...display, ...playwright }, /Specify --app/],
  ["--claude", "desktop", "desktop-linux", app, { ...display, ...playwright }, /Specify --claude/],
  [
    "the requested system",
    "desktop",
    "desktop-windows",
    [...claude, ...app, "--expect-platform", "win32"],
    { ...display, ...playwright },
    /Node of the system under test/,
  ],
  ["--apk", "android", "android-emulator", claude, {}, /Specify --apk/],
  [
    "a known approval mode",
    "android",
    "android-emulator",
    [...claude, ...apk, "--expect-plugin-approval", "maybe"],
    {},
    /takes optional or required/,
  ],
]) {
  test(
    `the ${runner} runner without ${lacks} records a failed ${platform} run`,
    { skip: process.platform !== "linux" },
    async (t) => {
      const { code, record, left } = await command(t, runner, [...release, ...args], env);
      assert.equal(code, 1);
      assert.deepEqual(
        [record.platform, record.candidate, record.paseo.requested, record.result, record.checks],
        [platform, candidate, "0.22.4", "failed", []],
      );
      assert.match(record.errors.join(), error);
      assert.deepEqual(left, []);
    },
  );
}

test(
  "a command that names no attempt records none",
  { skip: process.platform !== "linux" },
  async (t) => {
    for (const [runner, args, code, says] of [
      ["desktop", ["--help"], 0, /--app/],
      ["android", ["--help"], 0, /--apk/],
      ["desktop", ["--candidate", "main", "--cli", "<dir>"], 1, /full commit SHA/],
      [
        "desktop",
        ["--candidate", candidate, "--cli", "<dir>/tmp"],
        1,
        /does not give the Paseo version/,
      ],
      ["android", ["--candidate", candidate], 1, /Specify --cli/],
      ["desktop", [...release, "--expect-platform", "darwin"], 1, /sign off macOS by hand/],
      ["android", [...release, "--unknown"], 1, /unknown/i],
    ]) {
      const ran = await command(t, runner, args);
      assert.equal(ran.code, code, args.join(" "));
      assert.match(ran.output, says);
      assert.equal(ran.record, null, args.join(" "));
    }
  },
);

test("a moving ref is no release candidate", () => {
  const rest = ["--cli", "cli", "--claude", "claude", "--app", "app"];
  assert.throws(
    () => releaseArgs({ app: "app" }, {}, ["--candidate", "main", ...rest]),
    /full commit SHA/,
  );
  assert.throws(
    () => releaseArgs({ app: "app" }, {}, ["--candidate", candidate, ...rest.slice(0, 4)]),
    /--app/,
  );
  assert.equal(releaseArgs({ app: "app" }, {}, ["--candidate", candidate, ...rest]).app, "app");
});
