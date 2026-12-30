// Installs the checked-out commit into an isolated Paseo daemon and drives it with one real provider CLI against a fake
// model API. See README.md for the options.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runResources } from "../../e2e/run-resources.mjs";
import { paseoHost, startLocalServices, writeDaemonHome } from "../../e2e/support/daemon.mjs";
import { addCodexAccountFixtures, providerConfig } from "../../e2e/support/providers.mjs";
import { makeSandbox } from "../../e2e/support/sandbox.mjs";
import { scenarios } from "../../e2e/support/scenarios.mjs";
import { pluginSession } from "../../e2e/support/session.mjs";
import { refuseShallowSource } from "../../e2e/support/source.mjs";
import { DEFAULT_CONTINUE_PROMPT } from "../../shared/prompt.ts";
import { PROVIDERS } from "./lanes.mjs";
import { readOptions } from "./options.mjs";
import { paseoPackages } from "./paseo-versions.mjs";
import { concludeRun, createResult, failureReport, KnownFailure } from "./results.mjs";
import { runsAccountInstances, suiteChecks, suiteNames } from "./suites.mjs";

const MINUTE = 60_000;
const DEADLINE_MS = { smoke: 15 * MINUTE, full: 35 * MINUTE, upgrade: 25 * MINUTE };
const here = dirname(fileURLToPath(import.meta.url)),
  checkout = resolve(here, "../.."),
  source = pathToFileURL(checkout).href;

const value = readOptions(process.argv.slice(2), {
  values: [
    "--paseo",
    "--provider",
    "--cli-path",
    "--suite",
    "--upgrade-from",
    "--expect-cli",
    "--tools",
    "--report-dir",
  ],
  flags: ["--require-isolated-network"],
});
const required = (name) => {
  const given = value(name);
  if (!given) throw new Error(`${name} is required`);
  return given;
};
const oneOf = (name, given, allowed) => {
  if (!allowed.includes(given)) throw new Error(`${name} must be one of ${allowed.join(", ")}`);
  return given;
};

const paseoVersion = required("--paseo"),
  upgradeFrom = value("--upgrade-from");
const provider = oneOf("--provider", required("--provider"), PROVIDERS);
const suite = oneOf("--suite", value("--suite", upgradeFrom ? "upgrade" : "smoke"), suiteNames);
if ((suite === "upgrade") !== Boolean(upgradeFrom))
  throw new Error("--suite upgrade and --upgrade-from go together");
for (const version of [paseoVersion, upgradeFrom])
  if (version && !paseoPackages.has(version))
    throw new Error(`Paseo ${version} is not pinned in paseo-versions.mjs`);
const cliPath = required("--cli-path");
const reportDir = resolve(value("--report-dir", join(checkout, "test-results", "simulation")));

const recorder = createResult({ paseo: paseoVersion, provider, suite, upgradeFrom });
const setupStep = async (kind, run) => {
  try {
    return await run();
  } catch (error) {
    throw new KnownFailure(kind, error.message, { cause: error });
  }
};
const git = (...args) =>
  execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();

function paseoCli(version) {
  const alias = paseoPackages.get(version);
  const manifest = createRequire(join(resolve(value("--tools", here)), "package.json")).resolve(
    `${alias}/package.json`,
  );
  const installed = JSON.parse(readFileSync(manifest, "utf8")).version;
  if (installed !== version) throw new Error(`${alias} holds Paseo ${installed}, not ${version}`);
  return dirname(manifest);
}

async function prepare() {
  const sha = git("rev-parse", "HEAD");
  recorder.learned({ sha });
  root = await mkdtemp(join(realpathSync.native(tmpdir()), "uar-sim-"));
  const sandbox = await makeSandbox(
    root,
    process.platform === "win32"
      ? [dirname(execFileSync("where", ["git"], { encoding: "utf8" }).split(/\r?\n/)[0])]
      : [],
  );
  const { binary, providerVersion } = await setupStep("cli-not-started", async () => {
    const found = realpathSync(cliPath),
      digest = createHash("sha256");
    await pipeline(createReadStream(found), digest);
    recorder.learned({ providerDigest: digest.digest("hex") });
    return {
      binary: found,
      providerVersion: execFileSync(found, ["--version"], {
        encoding: "utf8",
        env: sandbox.env,
        timeout: 2 * MINUTE,
      }).trim(),
    };
  });
  recorder.learned({ providerVersion });
  const expected = value("--expect-cli");
  if (
    expected &&
    !providerVersion.split(/\s+/).some((word) => word === expected || word === `v${expected}`)
  )
    throw new KnownFailure(
      "cli-version",
      `${provider} CLI is ${providerVersion}, expected ${expected}`,
    );
  const [cliDir, upgradeCli] = await setupStep("paseo-not-installed", () => [
    paseoCli(upgradeFrom ?? paseoVersion),
    upgradeFrom && paseoCli(paseoVersion),
  ]);
  const isolated = Object.values(networkInterfaces())
    .flat()
    .every((address) => address.internal);
  recorder.learned({ network: isolated ? "loopback-only" : "open" });
  if (value("--require-isolated-network") && !isolated)
    throw new KnownFailure(
      "network-open",
      "This host has a network interface other than loopback; run in a network namespace (see README.md)",
    );
  await setupStep("checkout-shallow", () => refuseShallowSource(source));
  // Paseo installs the commit, so an edit that is not in it would go untested behind a passing result.
  const { files: shipped } = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  if (git("status", "--porcelain", "--", ...shipped))
    throw new KnownFailure(
      "checkout-modified",
      "The plugin has uncommitted changes, and the simulation installs the commit; commit them first",
    );
  console.log(
    `${process.platform}/${process.arch}, Node ${process.version}, Paseo ${paseoVersion}, ${provider} ${providerVersion}, commit ${sha}`,
  );
  return {
    sha,
    sandbox,
    binary,
    upgradeCli,
    host: await paseoHost({ cliDir, sandbox, clientId: "uar-simulation" }),
  };
}

let root;
const removeRoot = () =>
  root && rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 400 });
const end = async (conclusion) => {
  const { result } = await concludeRun(reportDir, recorder, conclusion);
  // A scenario cut short may still be waiting, and would hold the process open.
  for (const stream of [process.stdout, process.stderr])
    await new Promise((done) => stream.write("", done));
  process.exit(result === "passed" ? 0 : 1);
};
const { sha, sandbox, binary, upgradeCli, host } = await prepare().catch((error) => {
  console.error(`FAIL the setup: ${error?.stack ?? error}`);
  return end({ error, cleanup: removeRoot });
});

const resources = runResources(host);
const session = pluginSession({
  resources,
  paseo: host.paseo,
  sandbox,
  defaultMark: DEFAULT_CONTINUE_PROMPT,
});
const context = {
  session,
  resources,
  host,
  provider,
  sha,
  upgradeCli,
  scenario: scenarios(session),
  state: {},
  source,
};
const ports = [];
const told = new WeakSet();
const connected = () => {
  try {
    return resources.client;
  } catch {
    return null;
  }
};
const timed = async (id, run) => {
  const started = performance.now(),
    ms = () => performance.now() - started;
  console.log(`RUN  ${id}`);
  try {
    const seen = await run();
    recorder.passed(id, ms(), seen?.note);
    console.log(`PASS ${id}${seen?.note ? ` (${seen.note})` : ""}: ${seen?.evidence ?? seen}`);
  } catch (error) {
    recorder.failed(id, ms(), error);
    console.error(
      `FAIL ${id}: ${failureReport(error, { client: connected(), log: () => readFileSync(sandbox.files.daemonLog, "utf8") })}`,
    );
    told.add(error);
    throw error;
  }
};
const portOf = (url) => Number(new URL(url).port);
// Every process of the run has folders under its root in its environment; only Linux lets another process read that.
const processesOf = (path) =>
  process.platform !== "linux"
    ? []
    : readdirSync("/proc").filter((pid) => {
        if (!/^\d+$/.test(pid)) return false;
        try {
          return readFileSync(`/proc/${pid}/environ`, "utf8").includes(`${path}/`);
        } catch {
          return false;
        }
      });
const accepts = (port) =>
  new Promise((done) => {
    const socket = createConnection({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      done(true);
    });
    socket.once("error", () => done(false));
  });

let failure;
try {
  await resources.use(
    async () => {
      const { modelUrl, proxyUrl } = await startLocalServices(resources, sandbox.files);
      ports.push(portOf(modelUrl), portOf(proxyUrl));
      const providers = await providerConfig({
        root,
        suites: [provider],
        binaries: { [provider]: binary },
        modelUrl,
        proxyUrl,
      });
      if (runsAccountInstances({ suite, provider, paseo: paseoVersion })) {
        context.seats = await addCodexAccountFixtures(providers, root, modelUrl);
        context.root = root;
      }
      await writeDaemonHome(sandbox.home, { recoveryMark: "unused", providers });
      await resources.start();
      await session.openWorkspace("UAR simulation");
      for (const { id, run } of suiteChecks({ suite, provider, paseo: paseoVersion }))
        await timed(id, () => run(context));
    },
    { deadlineMs: DEADLINE_MS[suite] },
  );
} catch (error) {
  failure = error;
  if (!told.has(error)) console.error(`FAIL the run: ${error?.stack ?? error}`);
}
if (host.target) ports.push(Number(host.target.split(":").at(-1)));
await timed("released", async () => {
  const open = [];
  for (const port of ports) if (await accepts(port)) open.push(port);
  if (open.length) throw new Error(`ports ${open.join(", ")} still accept connections`);
  const left = processesOf(root);
  if (left.length) throw new Error(`processes ${left.join(", ")} still run`);
  return "the daemon, what it started, the fake API and the proxy are gone";
}).catch((error) => {
  failure ??= error;
});

const lines = (path) => readFileSync(path, "utf8").split("\n").filter(Boolean);
await end({
  error: failure,
  evidence: {
    requests: () => {
      const seen = {};
      for (const { api } of session.allRequests()) seen[api] = (seen[api] ?? 0) + 1;
      return seen;
    },
    refused: () => lines(sandbox.files.proxyLog).length,
    refusedRenames: () =>
      lines(sandbox.files.daemonLog).filter((line) =>
        /EPERM: operation not permitted, rename/.test(line),
      ).length,
  },
  cleanup: (passed) =>
    passed ? removeRoot() : console.error(`The run directory is kept: ${root}`),
});
