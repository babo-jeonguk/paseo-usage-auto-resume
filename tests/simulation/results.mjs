import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { inspect } from "node:util";
import { expectedChecks } from "./suites.mjs";

const SCHEMA = 1;
const APIS = ["claude", "codex", "agy", "opencode", "other"];
const NOTES = ["limit-replayed-and-reserved-again"];
// What can stop a run before its first check, and what can go wrong after its last.
const KNOWN = [
  "cli-not-started",
  "cli-version",
  "paseo-not-installed",
  "network-open",
  "checkout-shallow",
  "checkout-modified",
  "log-unreadable",
  "cleanup-failed",
];
const only = (pattern, value) => pattern.exec(String(value ?? ""))?.[0] ?? null;
// `null` tells what could not be counted apart from none.
const count = (value) =>
  value === null ? null : Number.isInteger(value) && value >= 0 ? value : 0;

export class KnownFailure extends Error {
  name = "KnownFailure";
  constructor(kind, message, options) {
    super(message, options);
    this.kind = kind;
  }
}

// A result is published with the CI run, so a failure is told by its kind alone: messages can hold paths, prompts or
// request bodies. The run prints the message to its own output.
export function failureKind(error) {
  if (error?.name === "KnownFailure") return KNOWN.includes(error.kind) ? error.kind : "error";
  if (error?.name === "Interrupted") return "interrupted";
  if (error?.name === "DeadlinePassed") return "deadline";
  if (error?.code === "ERR_ASSERTION") return "assertion";
  if (/^E[A-Z]{2,15}$/.test(error?.code)) return error.code;
  // `execFile` sets `killed` on a command its own time limit ended.
  return error?.killed || String(error?.message).startsWith("Timeout:") ? "timeout" : "error";
}

const FATAL = new Map([
  ["Unhandled promise rejection — daemon crashing", "unhandled promise rejection"],
  ["Uncaught exception — daemon crashing", "uncaught exception"],
]);
const RESTART = "[DaemonRunner] Worker crashed (code 1). Restarting worker...";
const TASKKILL = /^Command failed: taskkill(?: \/(?:PID \d+|T|F))+(?:\r?\n|$)/;

function fatalRecord(line) {
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  const label = record?.level === 60 ? FATAL.get(record.msg) : undefined;
  if (!label) return null;
  const { code, message } = record.err ?? {};
  return [
    `Fatal record: ${label}`,
    ...(Number.isSafeInteger(code) ? [`error code ${code}`] : []),
    ...(typeof message === "string" && TASKKILL.test(message) ? ["failed command: taskkill"] : []),
  ].join("; ");
}

// Told in fixed words, since lines this far from the failure can hold prompts or paths.
function earlierCrash(lines, end) {
  const found = [];
  let fatal = null,
    restarted = false;
  for (let i = 0; i < end && !(fatal && restarted); i++) {
    if (!restarted && lines[i] === RESTART) {
      restarted = true;
      found.push("Supervisor record: worker crashed (code 1), restarting");
    } else if (!fatal && lines[i].startsWith("{") && (fatal = fatalRecord(lines[i])))
      found.push(fatal);
  }
  return found.length
    ? [
        "First crash record of each kind earlier in the daemon log, in log order and not necessarily one incident:",
        ...found,
      ]
    : [];
}

// For the run's own output, never for its result. The daemon and its log are gone when a CI run ends.
export function failureReport(error, { client, log }) {
  let text;
  // An unreadable log must not replace the failure being reported.
  try {
    text = log();
  } catch (cause) {
    text = `unreadable: ${cause?.message ?? cause}`;
  }
  const all = text.split(/\r?\n/).filter(Boolean);
  const lines = all
    .slice(-40)
    // The daemon writes a line's message at its end.
    .map((line) => (line.length > 1000 ? `${line.slice(0, 700)} … ${line.slice(-300)}` : line));
  const connection = client
    ? `${client.getConnectionState().status}; last error: ${client.lastError ?? "none"}`
    : "closed by the run";
  return [
    inspect(error),
    `Connection to the daemon: ${connection}`,
    ...earlierCrash(all, all.length - 40),
    `Last ${lines.length} lines of the daemon log:`,
    ...lines,
  ].join("\n");
}

export const resultName = ({ platform, paseo, provider, suite }) =>
  `${platform}-paseo-${paseo}-${provider}-${suite}.json`;

export function createResult({
  paseo,
  provider,
  suite,
  platform = process.platform,
  upgradeFrom,
  now = Date.now,
  ...facts
}) {
  const lane = { paseo, provider, suite, platform, ...(upgradeFrom ? { upgradeFrom } : {}) };
  const seen = new Map(),
    startedAt = now();
  const record = (id, result, ms, more) => {
    seen.set(id, { id, result, durationMs: Math.round(ms), ...more });
  };
  return {
    lane,
    // The commit, the CLI's version and digest, and the network, as the run finds them out.
    learned(more) {
      Object.assign(facts, more);
    },
    passed: (id, ms, note) => record(id, "passed", ms, NOTES.includes(note) ? { note } : {}),
    failed: (id, ms, error) => record(id, "failed", ms, { failure: failureKind(error) }),
    finish({ requests, refused, refusedRenames, error }) {
      const { sha, providerVersion, providerDigest, network } = facts;
      const checks = expectedChecks(lane).map(
        (id) => seen.get(id) ?? { id, result: "not-run", durationMs: 0 },
      );
      return {
        schema: SCHEMA,
        ...lane,
        result: !error && checks.every((check) => check.result === "passed") ? "passed" : "failed",
        ...(error ? { failure: failureKind(error) } : {}),
        sha: only(/^[0-9a-f]{40}$/, sha),
        providerVersion: only(/\d+\.\d+\.\d+(?:-[\w.]+)?/, providerVersion),
        providerDigest: only(/^[0-9a-f]{64}$/, providerDigest),
        arch: process.arch,
        node: process.versions.node,
        network: network === "loopback-only" ? network : "open",
        durationMs: Math.round(now() - startedAt),
        checks,
        requests: Object.fromEntries(
          APIS.map((api) => [api, requests === null ? null : count(requests?.[api])]),
        ),
        refusedConnections: count(refused),
        refusedRenames: count(refusedRenames),
      };
    },
  };
}

export async function writeResult(dir, result) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, resultName(result));
  await writeFile(`${path}.tmp`, `${JSON.stringify(result, null, 2)}\n`);
  await rename(`${path}.tmp`, path);
  return path;
}

// Reads the counts in `evidence`, cleans up and writes the result. What fails on the way is told in the result, unless
// the run had already failed.
export async function concludeRun(dir, recorder, { error, evidence = {}, cleanup }) {
  const attempt = async (kind, run) => {
    try {
      return await run();
    } catch (cause) {
      console.error(`FAIL ${kind}: ${cause?.stack ?? cause}`);
      error ??= new KnownFailure(kind, kind, { cause });
      return null;
    }
  };
  const counts = {};
  for (const [name, read] of Object.entries(evidence))
    counts[name] = await attempt("log-unreadable", read);
  const passed = recorder.finish({ ...counts, error }).result === "passed";
  await attempt("cleanup-failed", () => cleanup(passed));
  const result = recorder.finish({ ...counts, error });
  console.log(`${result.result.toUpperCase()} ${await writeResult(dir, result)}`);
  return result;
}

const same = (lane, result) =>
  ["paseo", "provider", "suite", "platform", "upgradeFrom"].every(
    (key) => lane[key] === result?.[key],
  );

// What keeps `results` from proving `lanes` on commit `sha`; empty when each lane passed exactly once, in full.
export function laneProblems(results, { lanes, sha }) {
  const problems = results
    .filter((result) => !lanes.some((lane) => same(lane, result)))
    .map((result) => `a result for ${resultName(result ?? {})} is not expected`);
  for (const lane of lanes) {
    const name = resultName(lane),
      found = results.filter((result) => same(lane, result));
    if (found.length !== 1) {
      problems.push(found.length ? `${name}: ${found.length} results` : `${name}: no result`);
      continue;
    }
    const [result] = found,
      ids = (result.checks ?? []).map(({ id }) => id);
    if (result.schema !== SCHEMA)
      problems.push(`${name}: schema ${result.schema}, expected ${SCHEMA}`);
    if (result.sha !== sha) problems.push(`${name}: another commit was tested`);
    if (result.result !== "passed")
      problems.push(`${name}: failed${result.failure ? ` (${result.failure})` : ""}`);
    if (JSON.stringify(ids) !== JSON.stringify(expectedChecks(lane)))
      problems.push(`${name}: the checks are not the suite's`);
    for (const check of result.checks ?? [])
      if (check.result !== "passed")
        problems.push(
          `${name}: ${check.id} ${check.result}${check.failure ? ` (${check.failure})` : ""}`,
        );
  }
  return problems;
}
