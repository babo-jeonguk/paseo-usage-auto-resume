import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { makeSandbox, pathEntries } from "../../e2e/support/sandbox.mjs";
import { CHECKS, RELEASE_SOURCE, checkProblems, isCommit } from "./signoff.mjs";

const SHARED = {
  candidate: "commit SHA",
  cli: "@getpaseo/cli directory",
  claude: "Claude Code binary",
};

// Rejects only what leaves an attempt without an identity. `requireInputs` covers the rest once the attempt is on record.
export function attemptArgs(required, defaults, argv = process.argv.slice(2)) {
  const needed = { ...SHARED, ...required };
  const optional = {
    source: RELEASE_SOURCE,
    out: "test-results/native-app",
    path: "",
    ...defaults,
  };
  const names = [...Object.keys(needed), ...Object.keys(optional)];
  const { values } = parseArgs({
    args: argv,
    options: {
      help: { type: "boolean" },
      ...Object.fromEntries(names.map((name) => [name, { type: "string" }])),
    },
  });
  if (values.help) {
    console.log(
      [
        ...Object.entries(needed).map(([name, hint]) => `--${name} <${hint}>`),
        ...Object.entries(optional).map(([name, value]) => `[--${name} ${value || "<value>"}]`),
      ].join(" "),
    );
    process.exit(0);
  }
  const requireInputs = (inputs = Object.keys(needed)) => {
    for (const name of inputs) assert(values[name], `Specify --${name} <${needed[name]}>`);
  };
  requireInputs(["candidate", "cli"]);
  assert(
    isCommit(values.candidate),
    "--candidate takes the full commit SHA of the release candidate",
  );
  return { args: { ...optional, ...values }, requireInputs };
}

export function releaseArgs(required, defaults, argv) {
  const { args, requireInputs } = attemptArgs(required, defaults, argv);
  requireInputs();
  return args;
}

async function requestedVersion(cli) {
  const path = join(cli, "package.json");
  try {
    const { version } = JSON.parse(await readFile(path, "utf8"));
    assert(typeof version === "string" && version, "it names no version");
    return version;
  } catch (error) {
    throw new Error(
      `No attempt recorded: ${path} does not give the Paseo version (${error.message})`,
      { cause: error },
    );
  }
}

export async function sha256(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

// `prepare` checks what the runner needs. `scenario` drives the checks. `clean` runs after its processes ended, whether it passed or not.
export async function releaseRun({
  platform,
  args,
  prepare = async () => {},
  use,
  scenario,
  screenshot = async () => {},
  clean = async () => {},
  log = console.log,
  remove = (path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }),
}) {
  const requested = await requestedVersion(args.cli);
  const parent = resolve(args.out);
  await mkdir(parent, { recursive: true });
  const out = await mkdtemp(join(parent, `${platform}-`));
  const report = {
    kind: "automated",
    platform,
    candidate: args.candidate,
    plugin: null,
    paseo: { requested, app: null, daemon: null },
    build: null,
    os: `${process.platform} ${process.arch}`,
    node: process.version,
    source: args.source,
    startedAt: new Date().toISOString(),
    result: "running",
    checks: [],
    errors: [],
  };
  const results = join(out, "results.json");
  let root,
    open = true,
    saving = Promise.resolve();
  // One write at a time, each replacing the file whole: a write that fails or is cut short leaves the last state on record.
  const save = () => {
    const text = JSON.stringify(report, null, 2) + "\n";
    saving = saving
      .catch(() => {})
      .then(async () => {
        await writeFile(results + ".tmp", text);
        await rename(results + ".tmp", results);
      });
    return saving;
  };
  const failed = (error) => {
    report.errors.push(String(error?.stack ?? error).slice(0, 4000));
  };
  const assertOpen = () => assert(open, "the run has ended");
  const check = async (id, work) => {
    assertOpen();
    assert(Object.hasOwn(CHECKS, id), `Unknown check ${id}`);
    const entry = { id, title: CHECKS[id], ok: false };
    report.checks.push(entry);
    const evidence = await work();
    assertOpen();
    Object.assign(entry, { evidence, ok: true });
    await save();
    log("OK  ", id, "::", JSON.stringify(entry.evidence ?? null));
  };
  await save();
  try {
    await prepare();
    // A home with a space and other letters is what many users have.
    root = await mkdtemp(join(tmpdir(), `Usage Auto Resume ${platform} 한글 `));
    const sandbox = await makeSandbox(root, pathEntries(args.path));
    const context = { sandbox, report, check, out };
    await use(context, async () => {
      try {
        await scenario(context);
      } catch (error) {
        // A scenario cut short by its deadline goes on until something it waits for fails.
        if (!open) return;
        failed(error);
        await screenshot(join(out, "failure.png")).catch(failed);
      }
    });
  } catch (error) {
    failed(error);
  }
  open = false;
  await clean().catch(failed);
  if (!report.errors.length) report.errors.push(...checkProblems(report.checks));
  if (!report.errors.length) await remove(root).catch(failed);
  report.result = report.errors.length ? "failed" : "passed";
  report.finishedAt = new Date().toISOString();
  if (report.errors.length)
    log([...report.errors, ...(root ? [`Run directory kept: ${root}`] : [])].join("\n"));
  await save();
  log(`${report.result} · ${out}`);
  return report;
}
