// usage: node tests/simulation/verify.mjs <pr|weekly> <results directory> <commit>. Fails unless every lane of the
// profile has one complete, passing result for the commit.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { macosUnassigned } from "../ci/gate.mjs";
import { lanes } from "./lanes.mjs";
import { laneProblems } from "./results.mjs";

const [profile, dir, sha] = process.argv.slice(2);
if (!sha)
  throw new Error(
    "usage: node tests/simulation/verify.mjs <pr|weekly> <results directory> <commit>",
  );
const files = (await readdir(dir, { recursive: true })).filter((name) => name.endsWith(".json"));
const results = await Promise.all(
  files.map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8"))),
);
const missingMac = macosUnassigned(process.env.MACOS_GATE, process.env.CHECK);
const expected = lanes(profile).filter(({ platform }) => !(missingMac && platform === "darwin"));
const problems = laneProblems(results, { lanes: expected, sha });
for (const result of results)
  for (const check of result.checks ?? [])
    if (check.note)
      console.log(`NOTE ${result.provider} on Paseo ${result.paseo}: ${check.id} ${check.note}`);
for (const problem of problems) console.error(problem);
if (problems.length) process.exitCode = 1;
else console.log(`${expected.length} lanes passed for ${sha}`);
