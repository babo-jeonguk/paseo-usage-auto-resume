// The Check workflow's last job: every job it needs passed, and every lane the plan has left evidence for this commit.
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { paseoPackages } from '../simulation/paseo-versions.mjs';
import { plannedLanes } from './sdk-locks.mjs';

export function gateProblems({ needs, expected, evidence, sha }) {
  const problems = Object.entries(needs).filter(([, { result }]) => result !== 'success').map(([job, { result }]) => `${job}: ${result}`);
  const planned = new Set(expected.map(({ lane }) => lane));
  for (const { lane } of evidence) if (!planned.has(lane)) problems.push(`${lane}: unexpected evidence`);
  for (const wanted of expected) {
    const found = evidence.filter(({ lane }) => lane === wanted.lane);
    if (found.length !== 1) problems.push(`${wanted.lane}: ${found.length ? 'duplicate' : 'no'} evidence`);
    else for (const [field, value] of Object.entries({ ...wanted, sha }))
      if (!isDeepStrictEqual(found[0][field], value)) problems.push(`${wanted.lane}: evidence differs in ${field}`);
  }
  return problems;
}

if (import.meta.main) {
  const [profile, folder] = process.argv.slice(2);
  const checks = await plannedLanes(profile);
  const expected = [
    ...checks.map(({ lane, platform, 'paseo-sdk': version }) => ({ lane, platform, paseo: [version] })),
    { lane: 'bundle', platform: 'linux', paseo: [...paseoPackages.keys()] },
  ];
  const evidence = [];
  for (const name of await readdir(folder, { recursive: true }))
    if (name.endsWith('.json')) evidence.push(JSON.parse(await readFile(join(folder, name), 'utf8')));
  const problems = gateProblems({ needs: JSON.parse(process.env.NEEDS), expected, evidence, sha: process.env.GITHUB_SHA });
  console.log(problems.length ? problems.join('\n') : `Check gate passed: ${expected.map(({ lane }) => lane).join(', ')}`);
  process.exitCode = problems.length ? 1 : 0;
}
