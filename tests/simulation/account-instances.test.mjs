import assert from 'node:assert/strict';
import { test } from 'node:test';
import { expectedChecks } from './suites.mjs';

test('only a host with account settings runs the two-seat decision on the native Codex lane', () => {
  for (const [paseo, provider, suite, included] of [
    ['0.18.2','codex','smoke',false], ['0.22.4','codex','full',false],
    ['0.23.0','codex','smoke',true], ['0.23.0','codex','full',true],
    ['0.23.0','codex','upgrade',false], ['0.23.0','claude','full',false],
  ]) {
    const checks = expectedChecks({ paseo, provider, suite });
    assert.equal(checks.includes('account-instances'), included);
    if (included) assert.ok(checks.indexOf('installed') < checks.indexOf('account-instances') &&
      checks.indexOf('account-instances') < checks.indexOf('limit-reserved'));
  }
});
