// Runs one lane of the end-to-end simulation with the pinned CLIs: FROM=<release> TO=<commit> node tests/ci/e2e.mjs <lane>
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { simulationInstalls } from "../providers/catalog.mjs";
import { installCli } from "../providers/install.mjs";
import { paseoPackages } from "../simulation/paseo-versions.mjs";

const versions = [...paseoPackages.keys()],
  oldest = versions[0],
  newest = versions.at(-1);
const every = ["claude", "codex", "antigravity", "opencode"];
const LANES = {
  oldest: { paseo: oldest, suites: every, flags: ["--ui", "1"] },
  newest: { paseo: newest, suites: every, flags: ["--ui", "1"] },
  upgrade: {
    paseo: oldest,
    suites: ["codex", "antigravity"],
    flags: ["--min", "1", "--upgrade-cli", paseoCli(newest)],
  },
};

function paseoCli(version) {
  return resolve("tests/simulation/node_modules", paseoPackages.get(version));
}

const lane = process.argv[2],
  { FROM, TO, RUNNER_TEMP } = process.env;
if (!Object.hasOwn(LANES, lane))
  throw new Error(`unknown lane ${lane}; choose one of ${Object.keys(LANES).join(", ")}`);
if (!FROM || !TO)
  throw new Error("FROM and TO must name the release to update from and the commit to test");
const { paseo, suites, flags } = LANES[lane];
const binaries = [];
for (const provider of suites) {
  const { id } = simulationInstalls().find((install) => install.provider === provider);
  const cli = await installCli({ id, root: join(RUNNER_TEMP, id) });
  console.log(`${provider} ${cli.version}`);
  binaries.push(provider === "antigravity" ? "--agy" : `--${provider}`, cli.cliPath);
}
console.log(`Paseo ${paseo}${lane === "upgrade" ? ` -> ${newest}` : ""}, plugin ${FROM} -> ${TO}`);
const { status, error } = spawnSync(
  process.execPath,
  [
    "e2e/e2e.mjs",
    "--label",
    lane,
    "--cli",
    paseoCli(paseo),
    "--root",
    join(RUNNER_TEMP, "uar-e2e"),
    "--out",
    resolve("test-results/e2e", lane),
    "--suites",
    suites.join(","),
    ...binaries,
    "--from",
    FROM,
    "--to",
    TO,
    ...flags,
  ],
  { stdio: "inherit" },
);
if (error) throw error;
process.exitCode = status ?? 1;
