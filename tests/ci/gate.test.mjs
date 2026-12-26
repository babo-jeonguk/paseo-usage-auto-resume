import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gateProblems } from './gate.mjs';

const expected = [
  { lane: 'sdk-0.16.0-linux', platform: 'linux', paseo: ['0.16.0'] },
  { lane: 'bundle', platform: 'linux', paseo: ['0.16.0', '0.22.1'] },
];
const run = () => ({
  needs: { plan: { result: 'success' }, check: { result: 'success' }, bundle: { result: 'success' } },
  expected,
  evidence: expected.map(item => ({ ...item, sha: 'head' })),
  sha: 'head',
});

test('a run whose jobs passed and whose lanes all left evidence passes', () => {
  assert.deepEqual(gateProblems(run()), []);
});

for (const result of ['failure', 'cancelled', 'skipped'])
  test(`a job that ended as ${result} blocks`, () => {
    const changed = run();
    changed.needs.check.result = result;
    assert.deepEqual(gateProblems(changed), [`check: ${result}`]);
  });

for (const [name, change, problems] of [
  ['a lane without evidence', ({ evidence }) => evidence.pop(), ['bundle: no evidence']],
  ['evidence of a lane the plan does not have', ({ evidence }) => evidence.push({ lane: 'other', sha: 'head' }), ['other: unexpected evidence']],
  ['the same lane twice', ({ evidence }) => evidence.push(evidence[0]), ['sdk-0.16.0-linux: duplicate evidence']],
  ['evidence of another commit', ({ evidence }) => { evidence[0].sha = 'older'; }, ['sdk-0.16.0-linux: evidence differs in sha']],
  ['evidence of another platform', ({ evidence }) => { evidence[0].platform = 'win32'; }, ['sdk-0.16.0-linux: evidence differs in platform']],
  ['evidence that lacks a Paseo version', ({ evidence }) => { evidence[1].paseo = ['0.16.0']; }, ['bundle: evidence differs in paseo']],
])
  test(`${name} blocks`, () => {
    const changed = run();
    change(changed);
    assert.deepEqual(gateProblems(changed), problems);
  });
