// The Check workflow's last job: every job it needs passed, and every lane the plan has left evidence for this commit.
// macos.mjs, which runs before it, alone decides when macOS may be missing.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { paseoPackages } from "../simulation/paseo-versions.mjs";
import { plannedLanes } from "./sdk-locks.mjs";

export const macosUnassigned = (macosGate, check) =>
  macosGate === "success" && ["failure", "cancelled", "abandoned"].includes(check);

export function gateProblems({ needs, expected: planned, evidence, sha, macosGate }) {
  const macosMissing = macosUnassigned(macosGate, needs.check.result);
  const expected = planned.filter(({ platform }) => !(macosMissing && platform === "darwin"));
  const problems = Object.entries(needs)
    .filter(([job, { result }]) => result !== "success" && !(macosMissing && job === "check"))
    .map(([job, { result }]) => `${job}: ${result}`);
  const lanes = new Set(expected.map(({ lane }) => lane));
  for (const { lane } of evidence)
    if (!lanes.has(lane)) problems.push(`${lane}: unexpected evidence`);
  for (const wanted of expected) {
    const found = evidence.filter(({ lane }) => lane === wanted.lane);
    if (found.length !== 1)
      problems.push(`${wanted.lane}: ${found.length ? "duplicate" : "no"} evidence`);
    else
      for (const [field, value] of Object.entries({ ...wanted, sha }))
        if (!isDeepStrictEqual(found[0][field], value))
          problems.push(`${wanted.lane}: evidence differs in ${field}`);
  }
  return problems;
}

if (import.meta.main) {
  const [profile, folder] = process.argv.slice(2);
  const checks = await plannedLanes(profile);
  const expected = [
    ...checks.map(({ lane, platform, "paseo-sdk": version }) => ({
      lane,
      platform,
      paseo: [version],
    })),
    ...checks
      .filter((check) => check.bundle)
      .map(({ platform }) => ({
        lane: `bundle-${platform}`,
        platform,
        paseo: [...paseoPackages.keys()],
      })),
  ];
  const evidence = [];
  for (const name of await readdir(folder, { recursive: true }))
    if (name.endsWith(".json"))
      evidence.push(JSON.parse(await readFile(join(folder, name), "utf8")));
  const problems = gateProblems({
    needs: JSON.parse(process.env.NEEDS),
    expected,
    evidence,
    sha: process.env.GITHUB_SHA,
    macosGate: process.env.MACOS_GATE,
  });
  console.log(
    problems.length
      ? problems.join("\n")
      : `Check gate passed: ${evidence.map(({ lane }) => lane).join(", ")}`,
  );
  process.exitCode = problems.length ? 1 : 0;
}
