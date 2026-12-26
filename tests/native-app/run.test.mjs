import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { releaseArgs, releaseRun } from './run.mjs';
import { CHECKS } from './signoff.mjs';

const candidate = 'a'.repeat(40);
async function run(t, scenario, { cut, started, ...options } = {}) {
  const out = await mkdtemp(join(tmpdir(), 'uar-native-run-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const cli = await mkdtemp(join(tmpdir(), 'uar-native-cli-'));
  t.after(() => rm(cli, { recursive: true, force: true }));
  await writeFile(join(cli, 'package.json'), JSON.stringify({ version: '0.22.4' }));
  let root;
  const report = await releaseRun({ platform: 'desktop-linux', args: { candidate, out, cli, source: 'git:x', path: '' },
    log: () => {}, use: async ({ sandbox }, work) => { root = sandbox.root; await started?.(out); await work(); if (cut) throw cut; }, scenario, ...options });
  t.after(() => rm(root, { recursive: true, force: true }));
  const [folder] = await readdir(out);
  assert.deepEqual(JSON.parse(await readFile(join(out, folder, 'results.json'), 'utf8')), JSON.parse(JSON.stringify(report)), 'the file says what the run says');
  return { report, root };
}
const everyCheck = async ({ check }) => { for (const id of Object.keys(CHECKS)) await check(id, async () => 'seen'); };

test('a run passes only with every check, and then removes its directory', async (t) => {
  const passed = await run(t, everyCheck);
  assert.equal(passed.report.result, 'passed');
  assert.equal(existsSync(passed.root), false);
  const short = await run(t, async ({ check }) => { await check('identity', async () => 'seen'); });
  assert.equal(short.report.result, 'failed');
  assert.match(short.report.errors.join(), /live recorded 0 times/);
});

test('a failed check fails the run, is photographed while the app still runs, and keeps the directory', async (t) => {
  const order = [];
  const { report, root } = await run(t, async ({ check }) => { await check('live', async () => { throw new Error('no pill'); }); },
    { screenshot: async (path) => { order.push('screenshot'); assert(existsSync(dirname(path))); }, clean: async () => { order.push('clean'); } });
  assert.equal(report.result, 'failed');
  assert.deepEqual(report.checks.map(({ id, ok }) => [id, ok]), [['live', false]]);
  assert.match(report.errors[0], /no pill/);
  assert.deepEqual(order, ['screenshot', 'clean']);
  assert(existsSync(root));
});

test('a failure to clean up or a run cut short fails a run whose checks all passed', async (t) => {
  const dirty = await run(t, everyCheck, { clean: async () => { throw new Error('emulator still runs'); } });
  assert.equal(dirty.report.result, 'failed');
  const cut = await run(t, everyCheck, { cut: new Error('interrupted') });
  assert.equal(cut.report.result, 'failed');
});

test('a run whose directory cannot be removed is recorded as failed', async (t) => {
  const seen = [];
  const { report, root } = await run(t, everyCheck, { remove: async (path) => {
    const [folder] = await readdir(seen.out);
    seen.push(JSON.parse(await readFile(join(seen.out, folder, 'results.json'), 'utf8')).result);
    throw Object.assign(new Error(`EBUSY: ${path}`), { code: 'EBUSY' });
  }, started: async (out) => { seen.out = out; } });
  assert.deepEqual([...seen], ['running'], 'no pass is on record while the directory is being removed');
  assert.equal(report.result, 'failed');
  assert.match(report.errors.join(), /EBUSY/);
  assert(existsSync(root));
});

test('a run names its candidate, version and source before anything starts', async (t) => {
  let early;
  const { report } = await run(t, everyCheck, { started: async (out) => {
    const [folder] = await readdir(out);
    early = JSON.parse(await readFile(join(out, folder, 'results.json'), 'utf8'));
  } });
  assert.deepEqual({ candidate: early.candidate, source: early.source, paseo: early.paseo, result: early.result },
    { candidate, source: 'git:x', paseo: { requested: '0.22.4', app: null, daemon: null }, result: 'running' });
  assert.equal(report.paseo.requested, '0.22.4');
});

test('a moving ref is no release candidate', () => {
  const rest = ['--cli', 'cli', '--claude', 'claude', '--app', 'app'];
  assert.throws(() => releaseArgs({ app: 'app' }, {}, ['--candidate', 'main', ...rest]), /full commit SHA/);
  assert.throws(() => releaseArgs({ app: 'app' }, {}, ['--candidate', candidate, ...rest.slice(0, 4)]), /--app/);
  assert.equal(releaseArgs({ app: 'app' }, {}, ['--candidate', candidate, ...rest]).app, 'app');
});
