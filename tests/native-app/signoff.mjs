// usage: node signoff.mjs verify --candidate <sha> --paseo <version> --evidence <directory>
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const CHECKS = {
  identity:
    "The app, the daemon and the plugin are the builds under test, and the unmodified plugin loads",
  allow: "The app shows the plugin once it is allowed",
  live: "A usage limit puts the Auto Resume pill into the conversation that is already open",
  edit: "+10m in the pill moves the reservation by ten minutes",
  blocked: "Resume now sends nothing and keeps the reservation while usage is used up",
  sent: "Resume now sends one continue to the same agent, and the pill goes away",
  history: "Recent activity on the Auto Resume screen shows the continue",
  reopen: "Closing and reopening the app keeps the reservation and sends nothing",
  due: "The due reservation sends one continue to the same agent",
  clean: "The app did not crash or update itself, and the plugin logged no error",
};

// The App Store gives the tester no file to hash.
export const PLATFORMS = {
  "desktop-linux": { automated: true },
  "desktop-windows": { automated: true },
  "desktop-macos": { automated: false },
  "android-emulator": { automated: true },
  "android-device": { automated: false },
  ios: { automated: false, storeBuild: true },
};

// Where users install from. A copy on this machine does not show that the candidate can be installed.
export const RELEASE_SOURCE = "git:babo-jeonguk/paseo-usage-auto-resume";

export const isCommit = (value) => /^[0-9a-f]{40}$/.test(value ?? "");
const filled = (value) => typeof value === "string" && value.trim() !== "";

export function manualTemplate({ platform, candidate, paseo, source }) {
  return {
    kind: "manual",
    platform,
    candidate,
    plugin: candidate,
    source,
    paseo: { requested: paseo, app: "", daemon: paseo },
    build: { name: "", sha256: "" },
    device: "",
    tester: "",
    date: "",
    cleanProfile: false,
    ...(PLATFORMS[platform].automated ? { automationBlocked: "" } : {}),
    checks: Object.entries(CHECKS).map(([id, title]) => ({ id, title, ok: null, observed: "" })),
  };
}

export function checkProblems(checks) {
  const list = Array.isArray(checks) ? checks : [];
  return [
    ...Object.keys(CHECKS).flatMap((id) => {
      const count = list.filter((check) => check.id === id).length;
      return count === 1 ? [] : [`${id} recorded ${count} times`];
    }),
    ...list.filter(({ id }) => !Object.hasOwn(CHECKS, id)).map(({ id }) => `unknown check ${id}`),
    ...list
      .filter(({ ok }) => ok !== true)
      .map(({ id, ok }) => `${id} ${ok === false ? "failed" : "not done"}`),
  ];
}

const isDay = (value, now) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value ?? "") &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value) &&
  Date.parse(value) <= now + 86_400_000;

function identityProblems(record, { candidate, paseo }) {
  return [
    ...(record.candidate === candidate && record.plugin === candidate
      ? []
      : ["another plugin commit"]),
    ...(record.paseo?.app === paseo && record.paseo?.daemon === paseo
      ? []
      : ["another Paseo version"]),
    ...(filled(record.build?.name) &&
    (PLATFORMS[record.platform].storeBuild || /^[0-9a-f]{64}$/.test(record.build?.sha256 ?? ""))
      ? []
      : ["app build not identified"]),
  ];
}

function manualProblems(record, now) {
  return [
    ...["device", "tester"]
      .filter((name) => !filled(record[name]))
      .map((name) => `${name} missing`),
    ...(isDay(record.date, now) ? [] : ["date missing or not a past day"]),
    ...(record.cleanProfile === true ? [] : ["clean profile not confirmed"]),
    ...(!PLATFORMS[record.platform].automated || filled(record.automationBlocked)
      ? []
      : ["reason the runner could not be used missing"]),
    ...checkProblems(record.checks),
    ...(record.checks ?? [])
      .filter(({ ok, observed }) => ok !== null && !filled(observed))
      .map(({ id }) => `${id} has no observation`),
  ];
}

function judgePlatform(platform, records, wanted) {
  const own = records.filter((record) => record.platform === platform);
  // A run that failed early never saw the app's version, so an attempt belongs to the version it asked for.
  const attempts = own.filter(
    (record) => record.candidate === wanted.candidate && record.paseo?.requested === wanted.paseo,
  );
  const current = attempts.filter(({ source }) => source === RELEASE_SOURCE);
  const run =
    PLATFORMS[platform].automated &&
    current
      .filter(({ kind }) => kind === "automated")
      .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)))
      .at(-1);
  if (run) {
    const problems = [
      ...identityProblems(run, wanted),
      ...(run.result === "passed" ? [] : [`run ${run.result}`]),
      ...checkProblems(run.checks),
    ];
    return { platform, status: problems.length ? "failed" : "passed", problems };
  }
  const signed = current
    .filter(({ kind }) => kind === "manual")
    .map((record) => ({
      record,
      problems: [...identityProblems(record, wanted), ...manualProblems(record, wanted.now)],
    }));
  const broken = signed.find(({ record }) => record.checks?.some(({ ok }) => ok === false));
  if (broken) return { platform, status: "failed", problems: broken.problems };
  if (signed.some(({ problems }) => problems.length === 0))
    return { platform, status: "signed-off", problems: [] };
  const missing = !own.length
    ? "no evidence"
    : !attempts.length
      ? "evidence is for another build"
      : !current.length
        ? "the plugin was not installed from the release repository"
        : "this platform needs a manual record";
  return { platform, status: "outstanding", problems: signed[0]?.problems ?? [missing] };
}

export function judge(records, { candidate, paseo, now = Date.now() }) {
  const platforms = Object.keys(PLATFORMS).map((platform) =>
    judgePlatform(platform, records, { candidate, paseo, now }),
  );
  return {
    candidate,
    paseo,
    complete: platforms.every(({ status }) => status === "passed" || status === "signed-off"),
    platforms,
  };
}

async function evidenceIn(dir) {
  const files = (await readdir(dir, { recursive: true }))
    .filter((name) => name.endsWith(".json"))
    .sort();
  const records = await Promise.all(
    files.map(async (name) => {
      try {
        return JSON.parse(await readFile(join(dir, name), "utf8"));
      } catch (error) {
        throw new Error(`${name} cannot be read as evidence`, { cause: error });
      }
    }),
  );
  return records.filter((record) => record?.kind === "automated" || record?.kind === "manual");
}

async function main([command, ...args]) {
  const { values } = parseArgs({
    args,
    options: Object.fromEntries(
      ["candidate", "paseo", "evidence"].map((name) => [name, { type: "string" }]),
    ),
  });
  assert(
    isCommit(values.candidate),
    "--candidate takes the full commit SHA of the release candidate",
  );
  assert(values.paseo, "Specify --paseo");
  assert.equal(command, "verify", "Use verify");
  assert(values.evidence, "Specify --evidence");
  const verdict = judge(await evidenceIn(values.evidence), values);
  for (const { platform, status, problems } of verdict.platforms)
    console.log([platform.padEnd(18), status.padEnd(12), problems.join("; ")].join(" ").trimEnd());
  console.log(verdict.complete ? "Native sign-off complete" : "Native sign-off incomplete");
  if (!verdict.complete) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
