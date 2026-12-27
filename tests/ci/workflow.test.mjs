import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { parse } from 'yaml';
import { nativeLanes, simulationInstalls } from '../providers/catalog.mjs';
import { lanes } from '../simulation/lanes.mjs';
import { plannedLanes } from './sdk-locks.mjs';

const { jobs } = parse(await readFile(new URL('../../.github/workflows/check.yml', import.meta.url), 'utf8'));
const scripts = (job, script) => job.steps.filter(step => step.run?.startsWith('node tests/ci/' + script + '.mjs '));

// Newer Paseo versions make a partial clone of the checkout. From a shallow one, Git looks for the missing parent
// commits by starting fetches that start more fetches.
test('a job that installs the plugin from its checkout has the full history', () => {
  const installing = Object.values(jobs).filter(job => scripts(job, 'simulate').length);
  assert.ok(installing.length > 0);
  for (const job of installing) assert.equal(job.steps.find(step => step.uses?.startsWith('actions/checkout@')).with['fetch-depth'], 0);
});

test('Check groups simulations by SDK and native probes by OS', () => {
  assert.deepEqual(Object.keys(jobs), ['plan', 'check', 'native-cli', 'gate']);
  assert.deepEqual(jobs.gate.needs, ['plan', 'check', 'native-cli']);
  const simulations = scripts(jobs.check, 'simulate'), probes = scripts(jobs['native-cli'], 'native');
  assert.deepEqual(simulations.map(step => step.run.split(' ').at(-1)), simulationInstalls().map(({ provider }) => provider));
  for (const step of [...simulations, ...probes]) assert.match(step.if, /!cancelled\(\)/);
  assert.match(jobs.check.steps.find(step => step.run === 'npm run test:bundle').if, /matrix.bundle/);
  assert.deepEqual(jobs['native-cli'].strategy.matrix.os.flatMap(os => probes.map(step => [os, step.run.split(' ').at(-1)])),
    nativeLanes().map(({ os, id }) => [os, id]));
});

for (const profile of ['pr', 'weekly']) test(`every ${profile} simulation belongs to exactly one SDK job`, async () => {
  const plan = await plannedLanes(profile);
  assert.deepEqual(plan.filter(job => job.bundle).map(job => job.platform).sort(), ['darwin', 'linux', 'win32']);
  for (const lane of lanes(profile))
    assert.equal(plan.filter(job => job.os === lane.os && job.platform === lane.platform && job['paseo-sdk'] === lane.paseo).length, 1);
});
