import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { makeSandbox, pathEntries } from '../../e2e/support/sandbox.mjs';
import { CHECKS, RELEASE_SOURCE, checkProblems, isCommit } from './signoff.mjs';

const SHARED = { candidate: 'commit SHA', cli: '@getpaseo/cli directory', claude: 'Claude Code binary' };

export function releaseArgs(required, defaults, argv = process.argv.slice(2)) {
  const needed = { ...SHARED, ...required };
  const optional = { source: RELEASE_SOURCE, out: 'test-results/native-app', path: '', ...defaults };
  const names = [...Object.keys(needed), ...Object.keys(optional)];
  const { values } = parseArgs({ args: argv, options: { help: { type: 'boolean' }, ...Object.fromEntries(names.map((name) => [name, { type: 'string' }])) } });
  if (values.help) {
    console.log([...Object.entries(needed).map(([name, hint]) => `--${name} <${hint}>`), ...Object.entries(optional).map(([name, value]) => `[--${name} ${value || '<value>'}]`)].join(' '));
    process.exit(0);
  }
  for (const [name, hint] of Object.entries(needed)) assert(values[name], `Specify --${name} <${hint}>`);
  assert(isCommit(values.candidate), '--candidate takes the full commit SHA of the release candidate');
  return { ...optional, ...values };
}

export async function sha256(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

// `scenario` drives the checks. `clean` runs after its processes ended, whether it passed or not.
export async function releaseRun({ platform, args, use, scenario, screenshot = async () => {}, clean = async () => {}, log = console.log,
  remove = (path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) }) {
  const requested = JSON.parse(await readFile(join(args.cli, 'package.json'), 'utf8')).version;
  const parent = resolve(args.out);
  await mkdir(parent, { recursive: true });
  const out = await mkdtemp(join(parent, `${platform}-`));
  // A home with a space and other letters is what many users have.
  const root = await mkdtemp(join(tmpdir(), `Usage Auto Resume ${platform} 한글 `));
  const report = { kind: 'automated', platform, candidate: args.candidate, plugin: null, paseo: { requested, app: null, daemon: null }, build: null,
    os: `${process.platform} ${process.arch}`, node: process.version, source: args.source, startedAt: new Date().toISOString(), result: 'running', checks: [], errors: [] };
  const save = () => writeFile(join(out, 'results.json'), JSON.stringify(report, null, 2) + '\n');
  const failed = (error) => { report.errors.push(String(error?.stack ?? error).slice(0, 4000)); };
  const check = async (id, work) => {
    assert(Object.hasOwn(CHECKS, id), `Unknown check ${id}`);
    const entry = { id, title: CHECKS[id], ok: false };
    report.checks.push(entry);
    entry.evidence = await work();
    entry.ok = true;
    await save();
    log('OK  ', id, '::', JSON.stringify(entry.evidence ?? null));
  };
  await save();
  try {
    const sandbox = await makeSandbox(root, pathEntries(args.path));
    const context = { sandbox, report, check, out };
    await use(context, async () => {
      try { await scenario(context); } catch (error) {
        failed(error);
        await screenshot(join(out, 'failure.png')).catch(failed);
      }
    });
  } catch (error) { failed(error); }
  await clean().catch(failed);
  if (!report.errors.length) report.errors.push(...checkProblems(report.checks));
  if (!report.errors.length) await remove(root).catch(failed);
  report.result = report.errors.length ? 'failed' : 'passed';
  report.finishedAt = new Date().toISOString();
  await save();
  if (report.errors.length) log([...report.errors, `Run directory kept: ${root}`].join('\n'));
  log(`${report.result} · ${out}`);
  return report;
}
