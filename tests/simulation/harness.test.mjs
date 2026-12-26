import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { daemonPids, listeningPorts } from '../../e2e/support/daemon.mjs';
import { claimRoot, sandboxEnv } from '../../e2e/support/sandbox.mjs';
import { DeadlinePassed, runResources } from '../../e2e/run-resources.mjs';

const folder = async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'uar-harness-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async (pid) => {
  for (const until = Date.now() + 10_000; alive(pid) && Date.now() < until;) await new Promise((done) => setTimeout(done, 20));
  assert.equal(alive(pid), false, `process ${pid} still runs`);
};
const accepts = (port) => new Promise((done) => {
  const socket = createConnection({ port, host: '127.0.0.1' });
  socket.once('connect', () => { socket.destroy(); done(true); });
  socket.once('error', () => done(false));
});

test('a run directory is emptied only when an earlier run made it', async (t) => {
  const parent = await folder(t);
  const root = join(parent, 'run');
  await claimRoot(root);
  await writeFile(join(root, 'left-over'), 'x');
  await claimRoot(root);
  await assert.rejects(readFile(join(root, 'left-over')), { code: 'ENOENT' });

  const foreign = join(parent, 'documents');
  await mkdir(foreign);
  await claimRoot(foreign);
  const used = join(parent, 'used');
  await mkdir(used);
  await writeFile(join(used, 'keep.txt'), 'mine');
  await assert.rejects(claimRoot(used), /not made by an earlier run/);
  assert.equal(await readFile(join(used, 'keep.txt'), 'utf8'), 'mine');
});

test('a sandbox takes its folders from the run and nothing else from the caller', () => {
  const host = { SystemRoot: 'C:\\Windows', PATHEXT: '.EXE', HOME: '/real/home', USERPROFILE: 'C:\\real', TEMP: 'C:\\real\\temp',
    ANTHROPIC_API_KEY: 'canary', CODEX_HOME: '/real/codex', GITHUB_TOKEN: 'canary' };
  for (const platform of ['linux', 'win32']) {
    const text = JSON.stringify(sandboxEnv({ root: join('run', 'root'), platform, host }));
    assert.doesNotMatch(text, /canary|real/, platform);
  }
});

test('the port a daemon bound is read from its complete listening lines, newest last', () => {
  const line = (port, msg = `Server listening on http://127.0.0.1:${port}`) => JSON.stringify({ level: 30, port, msg });
  assert.deepEqual(listeningPorts(''), []);
  assert.deepEqual(listeningPorts(`starting\n${line(4001)}\r\n${line(9, 'connected')}\n{"port":\n${line(4002)}\n${line(4003)}`), [4001, 4002]);
});

test('the processes that wrote a daemon log are told by its own records', () => {
  const record = (pid, more) => JSON.stringify({ level: 30, pid, hostname: 'h', ...more });
  assert.deepEqual(daemonPids(`[Runner] worker {"pid":1}\n${record(50)}\n${record(50, { output: '{"pid":2}' })}\n${record(61)}\n{"pid":3}\n{"pid":\n`), [50, 61]);
});

test('what a daemon worker started ends with the run, though the worker is gone', { skip: process.platform === 'win32' && 'Windows has no process groups' }, async (t) => {
  const dir = await folder(t), pidFile = join(dir, 'pid');
  // As Paseo does: a supervisor whose worker leads a group of its own, and a child the worker leaves behind.
  const left = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const worker = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(left)}], { stdio: 'ignore' }).once('spawn', () => process.exit())`;
  let group;
  const daemon = `const w = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: 'ignore', detached: true }); process.send(w.pid); w.once('exit', () => process.exit())`;
  const resources = runResources({
    launchDaemon: () => spawn(process.execPath, ['-e', daemon], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true }),
    connect: async (child) => { [group] = await once(child, 'message'); return { close: async () => {} }; },
    requestStop: async () => {},
    daemonPids: () => [group],
  });
  await resources.use(async () => {
    await resources.start();
    for (const until = Date.now() + 20_000; Date.now() < until && !(await readFile(pidFile, 'utf8').catch(() => '')); ) await new Promise((done) => setTimeout(done, 20));
  });
  await gone(Number(await readFile(pidFile, 'utf8')));
});

test('a helper takes a free port and gives it up with the run', async () => {
  let child, port;
  const resources = runResources({ launchHelper: (script, args) => child = spawn(process.execPath, [fileURLToPath(new URL(`../../e2e/${script}`, import.meta.url)), ...args],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: process.platform !== 'win32', windowsHide: true }) });
  await resources.use(async () => {
    [{ port }] = await once(resources.helper('fake-models.mjs', ['0', '', '']), 'message');
    assert.equal(await accepts(port), true);
  });
  assert.ok(child.exitCode !== null || child.signalCode !== null, 'the run ended before its helper');
  assert.equal(await accepts(port), false);
});

test('a run past its deadline ends what it started, and starts nothing more', async () => {
  let child, late;
  const resources = runResources({ launchHelper: () => child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true }) });
  await assert.rejects(resources.use(() => {
    resources.helper('model', []);
    return new Promise((done) => { late = done; });
  }, { deadlineMs: 50 }), DeadlinePassed);
  await gone(child.pid);
  late();
  assert.throws(() => resources.helper('model', []), /the run has ended/);
  await assert.rejects(resources.start(), /the run has ended/);
});

const endedRun = async (during, act = () => {}) => {
  const script = `
    import { spawn } from 'node:child_process';
    import { runResources } from ${JSON.stringify(new URL('../../e2e/run-resources.mjs', import.meta.url).href)};
    const resources = runResources({ launchHelper: () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: process.platform !== 'win32' }) });
    await resources.use(async () => {
      console.log(resources.helper('model', []).pid);
      ${during}
      await new Promise((done) => setTimeout(done, 60000));
    });`;
  const run = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const [helper] = await once(run.stdout, 'data');
  const ended = once(run, 'exit');
  act(run);
  const [code] = await ended;
  assert.equal(code, 1);
  await gone(Number(helper));
};

test('an interrupted run ends what it started and fails', { skip: process.platform === 'win32' && 'Windows cannot send a signal to another process' }, () =>
  endedRun('', (run) => run.kill('SIGINT')));

test('an error no scenario step awaits ends the run and what it started', () => endedRun("void Promise.reject(new Error('a page handler failed'));"));
