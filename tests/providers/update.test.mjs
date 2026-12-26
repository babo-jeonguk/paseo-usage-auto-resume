import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { INSTALLS, PINS, readPin, updateLanes } from './catalog.mjs';
import { main } from './update-cli.mjs';
import { failureText, githubReleases, judgeLanes, npmReleases, prBody, selectCandidate, STAGES } from './update.mjs';

const DAY = 86_400_000;
const NOW = Date.parse('2030-01-10T00:00:00Z');
const MAIN = { GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ID: '7', GITHUB_REPOSITORY_OWNER: 'owner' };
const BOT = { login: 'github-actions[bot]', type: 'Bot' };
const RUN_URL = 'https://github.com/o/r/actions/runs/7';
const old = '2030-01-01T00:00:00Z';

test('the newest release that is old enough, stable and not beyond latest is chosen', () => {
  const releases = npmReleases({
    'dist-tags': { latest: '1.4.0' },
    versions: { '1.0.0': {}, '1.1.0': {}, '1.2.0': {}, '1.3.0': { deprecated: 'broken' }, '1.4.0': {}, '1.5.0': {}, '1.2.1-beta.1': {}, '1.2.2': {} },
    time: { '1.0.0': old, '1.1.0': old, '1.2.0': old, '1.3.0': old, '1.4.0': '2030-01-08T00:00:00Z', '1.5.0': old, '1.2.1-beta.1': old, '1.2.2': 'unknown' },
  });
  assert.equal(selectCandidate(releases, '1.0.0', NOW, 3 * DAY), '1.2.0');
  assert.equal(selectCandidate(releases, '1.0.0', NOW, DAY), '1.4.0');
  assert.equal(selectCandidate(releases, '1.2.0', NOW, 3 * DAY), null);
  assert.throws(() => npmReleases({ versions: {} }), /registry/);
});

test('GitHub drafts, prereleases and tags that are not versions are no candidates', () => {
  const release = (tag_name, over) => ({ tag_name, published_at: old, draft: false, prerelease: false, ...over });
  const releases = githubReleases([release('1.6.3'), release('1.6.4', { draft: true }), release('1.6.5', { prerelease: true }), release('cli-rs-v2.0.0'), release('1.10.0')]);
  assert.equal(selectCandidate(releases, '1.6.0', NOW, DAY), '1.10.0');
});

const lanes = updateLanes('claude', ['0.16.0', '0.22.1']);
const step = (name, conclusion) => ({ name, conclusion });
const passed = (lane) => ({ name: lane.name, conclusion: 'success', steps: Object.keys(STAGES).map((name) => step(name, 'success')) });
const failedAt = (lane, name) => ({ name: lane.name, conclusion: 'failure', steps: [step(name, 'failure')] });
const [install, account, simulation] = Object.keys(STAGES);

test('an update passes only when every lane passed, and is blamed only for its own stages', () => {
  assert.deepEqual(judgeLanes(lanes, lanes.map(passed)), { result: 'passed', failures: [], incomplete: [] });
  const [first, ...rest] = lanes;
  for (const [name, stage] of [[install, 'install'], [account, 'account'], [simulation, 'simulation']]) {
    const verdict = judgeLanes(lanes, [failedAt(first, name), ...rest.map(passed)]);
    assert.deepEqual([verdict.result, verdict.failures], ['failed', [{ lane: first.name, stage }]]);
  }
  for (const jobs of [
    rest.map(passed),
    [passed(first), passed(first), ...rest.map(passed)],
    [{ ...passed(first), conclusion: 'cancelled' }, ...rest.map(passed)],
    [{ ...passed(first), conclusion: null }, ...rest.map(passed)],
    [failedAt(first, 'Run npm ci'), ...rest.map(passed)],
  ]) assert.deepEqual([judgeLanes(lanes, jobs).result, judgeLanes(lanes, jobs).incomplete], ['incomplete', [first.name]]);
});

test('the workflow names the steps and jobs the report reads', async () => {
  const text = await readFile(fileURLToPath(new URL('../../.github/workflows/provider-update.yml', import.meta.url)), 'utf8');
  for (const name of Object.keys(STAGES)) assert.equal(text.split(`- name: ${name}\n`).length, 2, name);
  assert.ok(text.includes('name: ${{ matrix.name }}'));
});

async function world(t, { issues = [], pulls = [], comments = {}, jobs = [], latest = '99.0.0', changed = true, fail } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'uar-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pins = join(dir, 'pins'), out = join(dir, 'out');
  await cp(PINS, pins, { recursive: true });
  const calls = [], outputs = {};
  const io = {
    env: MAIN, pins, now: () => NOW, log: () => {},
    output: async (values) => { Object.assign(outputs, values); },
    json: async (url) => url.startsWith('https://registry.npmjs.org/')
      ? { 'dist-tags': { latest }, versions: { [latest]: {} }, time: { [latest]: old } }
      : { version: latest, platforms: { 'linux-x64': { binary: 'claude', checksum: 'a'.repeat(64) }, 'win32-x64': { binary: 'claude.exe', checksum: 'b'.repeat(64) } } },
    npmLock: async (manifest) => {
      const { dependencies } = JSON.parse(manifest);
      const [[name, version]] = Object.entries(dependencies);
      const entry = (path, more) => ({ version, resolved: `https://registry.npmjs.org/${path}/-/x-${version}.tgz`, integrity: 'sha512-eA==', ...more });
      return JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies }, [`node_modules/${name}`]: entry(name),
        'node_modules/linux': entry('linux', { os: ['linux'], cpu: ['x64'] }), 'node_modules/windows': entry('windows', { os: ['win32'], cpu: ['x64'] }) } });
    },
    gh: async (args, input) => {
      const line = args.join(' ');
      if (args[0] === 'api') {
        if (line.includes('/pulls?')) return JSON.stringify([pulls]);
        if (line.includes('/comments?')) return JSON.stringify([comments[/issues\/(\d+)\//.exec(line)[1]] ?? []]);
        if (line.includes('/issues?')) return JSON.stringify([issues]);
        if (line.includes('/jobs?')) return JSON.stringify([{ jobs }]);
        if (line.includes('/releases?')) return JSON.stringify([]);
        throw new Error(`unexpected read ${line}`);
      }
      calls.push([`gh ${args[0]} ${args[1]}`, args, input]);
      if (fail === `${args[0]} ${args[1]}`) throw new Error('refused');
      return '';
    },
    git: async (args) => {
      if (args[0] === 'rev-parse') return 'base\n';
      if (args[0] === 'status') return changed ? ' M file\n' : '';
      calls.push([`git ${args.find((word, index) => word !== '-c' && args[index - 1] !== '-c')}`, args]);
      return '';
    },
  };
  const select = (...more) => main(['select', '--out', out, ...more], io);
  const report = (...more) => main(['report', '--dir', out, '--proposals', outputs.proposals, '--run-url', RUN_URL, ...more], io);
  return { io, pins, out, calls, outputs, select, report, setJobs: (next) => { jobs = next; } };
}

test('selecting reads GitHub, writes nothing to it and describes lanes and pins of each newer release', async (t) => {
  const { calls, outputs, select } = await world(t);
  await select();
  const proposals = JSON.parse(outputs.proposals);
  assert.deepEqual(proposals.map(({ provider, candidate }) => [provider, candidate]), [['claude', '99.0.0'], ['codex', '99.0.0'], ['opencode', '99.0.0']]);
  assert.equal(JSON.parse(outputs.lanes).length, proposals.flatMap(({ provider }) => updateLanes(provider, ['a', 'b'])).length);
  assert.deepEqual(calls, []);
});

test('a release already proposed or already reported is left alone until a manual run', async (t) => {
  const proposed = { pulls: [{ number: 5, body: prBody({ provider: 'claude', candidate: '99.0.0', pinned: '1.0.0', runUrl: RUN_URL, lanes }) }] };
  const reported = { issues: [{ number: 6, user: BOT, body: 'x' }], comments: { 6: [{ user: BOT, body: failureText({ provider: 'claude', candidate: '99.0.0', pinned: '1.0.0', runUrl: RUN_URL, failures: [] }) }] } };
  for (const records of [proposed, reported]) {
    const { outputs, select } = await world(t, records);
    await select('--provider', 'claude');
    assert.equal(outputs.lanes, '[]');
    await select('--provider', 'claude', '--force');
    assert.notEqual(outputs.lanes, '[]');
  }
  const stranger = await world(t, { issues: [{ ...reported.issues[0], user: { login: 'someone', type: 'User' }, body: reported.comments[6][0].body }] });
  await stranger.select('--provider', 'claude');
  assert.notEqual(stranger.outputs.lanes, '[]', 'only the bot\'s own records count');
});

test('a proposal is applied only as it was selected', async (t) => {
  const { io, outputs, out, pins, select } = await world(t);
  await select('--provider', 'codex');
  const [{ sha256 }] = JSON.parse(outputs.proposals);
  const apply = (digest) => main(['apply', '--dir', out, '--provider', 'codex', '--sha256', digest], io);
  await assert.rejects(apply('0'.repeat(64)), /sha256/);
  const held = await readPin('codex-npm', pins);
  await apply(sha256);
  assert.equal((await readPin('codex-npm-current', pins)).version, '99.0.0');
  assert.deepEqual(await readPin('codex-npm', pins), held, 'a held pin does not move');
});

test('a passed update becomes one branch and one pull request that change only that provider\'s pins', async (t) => {
  const run = await world(t);
  await run.select('--provider', 'claude');
  run.setJobs(lanesOf(run).map(passed));
  await run.report();
  assert.deepEqual(run.calls.map(([name]) => name), ['git checkout', 'git add', 'git commit', 'git push', 'gh label create', 'gh pr create']);
  const [checkout, add, , push, , create] = run.calls;
  assert.deepEqual(checkout[1], ['checkout', '-B', 'chore/provider-update-claude', 'base']);
  assert.deepEqual(add[1], ['add', '--', 'tests/providers/pins/claude-native', 'tests/providers/pins/claude-npm']);
  assert.deepEqual(push[1], ['push', '--force', 'origin', 'HEAD:refs/heads/chore/provider-update-claude']);
  assert.match(create[2], /version=99\.0\.0/);
  assert.match(create[2], new RegExp(RUN_URL));
});

test('an open proposal is updated in place', async (t) => {
  const run = await world(t, { pulls: [{ number: 5, body: '<!-- provider-update provider=claude version=98.0.0 -->' }] });
  await run.select('--provider', 'claude');
  run.setJobs(lanesOf(run).map(passed));
  await run.report();
  assert.deepEqual(run.calls.at(-1)[1].slice(0, 3), ['pr', 'edit', '5']);
});

test('a failed update is reported with its stage and moves no pin', async (t) => {
  for (const [records, command] of [[{}, 'gh issue create'], [{ issues: [{ number: 6, user: BOT, body: '<!-- provider-update-failure provider=claude version=98.0.0 -->' }] }, 'gh issue comment']]) {
    const run = await world(t, records);
    await run.select('--provider', 'claude');
    const [first, ...rest] = lanesOf(run);
    run.setJobs([failedAt(first, simulation), ...rest.map(passed)]);
    await run.report();
    assert.equal(run.calls.at(-1)[0], command);
    assert.ok(run.calls.at(-1)[2].includes(`${first.name}: simulation`));
    assert.ok(!run.calls.some(([name]) => name.startsWith('git')));
  }
});

test('an update that was not fully checked fails the run and writes nothing', async (t) => {
  const run = await world(t);
  await run.select('--provider', 'claude');
  run.setJobs(lanesOf(run).slice(1).map(passed));
  await assert.rejects(run.report(), /not fully checked/);
  assert.deepEqual(run.calls, []);
});

test('one provider\'s refused write does not hide another\'s outcome', async (t) => {
  const run = await world(t, { fail: 'pr create' });
  await run.select();
  run.setJobs(lanesOf(run).map((lane) => lane.provider === 'opencode' ? failedAt(lane, install) : passed(lane)));
  await assert.rejects(run.report(), /refused/);
  assert.equal(run.calls.at(-1)[0], 'gh issue create');
});

test('a preview and a pin that did not change write nothing', async (t) => {
  for (const [options, more, writes] of [[{}, ['--dry-run'], []], [{ changed: false }, [], ['git checkout']]]) {
    const run = await world(t, options);
    await run.select('--provider', 'claude');
    run.setJobs(lanesOf(run).map(passed));
    await run.report(...more);
    assert.deepEqual(run.calls.map(([name]) => name), writes);
  }
});

test('updates run from the base branch only', async (t) => {
  const { io, out } = await world(t);
  for (const args of [['select', '--out', out], ['report', '--dir', out, '--proposals', '[]', '--run-url', RUN_URL]])
    await assert.rejects(main(args, { ...io, env: { GITHUB_REF: 'refs/heads/feature' } }), /main/);
});

test('every install of the catalog can be pinned again by hand', async (t) => {
  const { io, pins } = await world(t);
  for (const { id } of INSTALLS.filter(({ provider }) => provider !== 'antigravity')) {
    await main(['pin', '--id', id, '--version', '98.0.0'], io);
    assert.equal((await readPin(id, pins)).version, '98.0.0', id);
  }
});

function lanesOf({ outputs }) { return JSON.parse(outputs.lanes); }
