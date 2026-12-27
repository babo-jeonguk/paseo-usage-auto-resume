import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const workflow = await readFile(new URL('../../.github/workflows/check.yml', import.meta.url), 'utf8');
const jobs = workflow.slice(workflow.search(/^jobs:/m)).split(/^(?= {2}[\w-]+:\r?$)/m).slice(1);

// Newer Paseo versions make a partial clone of the checkout. From a shallow one, Git looks for the missing parent
// commits by starting fetches that start more fetches.
test('a job that installs the plugin from its checkout has the full history', () => {
  const installing = jobs.filter(job => job.includes('tests/simulation/run.mjs'));
  assert.ok(installing.length > 0);
  for (const job of installing) assert.match(job, /^ +fetch-depth: 0\r?$/m, job.split(':')[0]);
});
