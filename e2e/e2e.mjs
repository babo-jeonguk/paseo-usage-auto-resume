import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { runResources } from './run-resources.mjs';
import { paseoHost, startLocalServices, writeDaemonHome } from './support/daemon.mjs';
import { API, limitWith, providerConfig } from './support/providers.mjs';
import { makeSandbox, pathEntries } from './support/sandbox.mjs';
import { scenarios } from './support/scenarios.mjs';
import { PLUGIN, pluginErrors, pluginSession } from './support/session.mjs';
import { refuseShallowSource } from './support/source.mjs';
import { iso, sleep, waitFor } from './support/waits.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a, []));
const label = args.label ?? 'run';
const suites = (args.suites ?? 'claude').split(',');
const MIN = args.min === '1';
const UI = args.ui === '1';
const ONLY = (args.only ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const wants = (id) => ONLY.length === 0 || ONLY.includes(String(id));
const GIT_SOURCE = args.source ?? 'git:babo-jeonguk/paseo-usage-auto-resume';
const OLD_REF = args.from ?? 'v1.2.2', NEW_REF = args.to ?? 'main';
// Must be part of `DEFAULT_CONTINUE_PROMPT` in shared/prompt.ts: with another text the run would not recognize a
// continue sent with the built-in prompt. The check only looks for the text somewhere in that file.
const DEFAULT_MARK = 'Continue the unfinished work from where it stopped.';
if (!readFileSync(join(here, '..', 'shared', 'prompt.ts'), 'utf8').includes(DEFAULT_MARK)) {
  throw new Error('e2e DEFAULT_MARK drifted from shared/prompt.ts');
}
const RECOVERY_MARK = 'UAR-RECOVERY-MARK go on.';
const GONE_AGENT = 'gone-agent';

refuseShallowSource(GIT_SOURCE);
const sandbox = await makeSandbox(args.root, pathEntries(args.path));
const { root, home, env: baseEnv, files: { daemonLog, modelLog, proxyLog } } = sandbox;
const out = args.out ?? join(here, 'out-' + label);
await mkdir(out, { recursive: true });
const host = await paseoHost({ cliDir: args.cli, sandbox, webUi: UI, clientId: 'uar-e2e' });
const { paseo, run } = host;

const results = [];
const loopDelay = monitorEventLoopDelay({ resolution: 100 }); loopDelay.enable();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
// A later item may only use what an earlier one finished proving: `value` exists only when every check in `fn` passed.
const observe = async (item, suite, name, fn) => {
  try {
    const { detail, value } = await fn();
    results.push({ item, suite, ok: true, name, ev: String(detail ?? '') }); log(`OK   [${item}/${suite}] ${name} :: ${detail ?? ''}`);
    return { value };
  } catch (e) {
    const cause = String(e?.message ?? e);
    results.push({ item, suite, ok: false, name, ev: cause.slice(0, 700) }); log(`FAIL [${item}/${suite}] ${name} :: ${cause.slice(0, 400)}`);
    return { missing: cause.startsWith('unproved, ') ? cause : `unproved, item ${item} (${name}) failed: ${cause}` };
  }
};
const proved = (observation) => { assert.ok(!observation.missing, observation.missing); return observation.value; };
const step = async (item, suite, name, fn) => !(await observe(item, suite, name, async () => ({ detail: await fn() }))).missing;
const note = (item, suite, name, ev) => { results.push({ item, suite, ok: null, name, ev }); log(`NOTE [${item}/${suite}] ${name} :: ${ev}`); };

const resources = runResources(host);
const session = pluginSession({ resources, paseo, sandbox, defaultMark: DEFAULT_MARK, openCodeModel: args.model });
const { rpc, jobsFile, historyFile, readJobs, storedHistory, readHistory, writeJobs, jobOf, editJob, setUsage, setModel, allRequests, writeSettings, setResumeBackground, newContinues,
  pluginInfo, pluginDir, pluginRevision, patchInstalled, discovered, mkAgent, timelineText, agentStatus, agentCount, probeFor, hit } = session;
const scenario = scenarios(session);
// A release that predates a provider cannot discover it, so item 1 expects only the suites that release supports; item
// 2 checks the version under test.
const installedSources = async () => {
  const file = join(await pluginDir(), 'shared', 'settings.ts');
  const source = (await readFile(file, 'utf8').catch((e) => { throw new Error(`provider declaration: read failed, ${e.message}`); })).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const found = [...source.matchAll(/^(?:export\s+)?const\s+USAGE_SOURCES\b[^=]*=\s*\[([^\]]*)\]\s*(?:as\s+const\b)?(?=[^\S\n]*(?:;|$))(?!\s*[.[(+?|&])/gm)];
  assert.ok(found.length === 1, `provider declaration: no readable USAGE_SOURCES list in ${file}`);
  const names = found[0][1].split(',').map((name) => name.trim());
  if (names.at(-1) === '') names.pop();
  assert.ok(names.length && names.every((name) => /^(["'])[\w-]+\1$/.test(name)), 'provider declaration: USAGE_SOURCES is not a list of plain names');
  return names.map((name) => name.slice(1, -1));
};
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const isTime = (value) => isText(value) && Number.isFinite(Date.parse(value));
// The installation comes from Git, so its revision is a full commit. A branch or tag has no commit to compare with here.
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const installedRevision = async (ref) => {
  const revision = await pluginRevision();
  assert.ok(typeof revision === 'string' && FULL_COMMIT.test(revision), `installed revision for ${ref} is not a full commit: ${JSON.stringify(revision)}`);
  if (FULL_COMMIT.test(ref)) assert.equal(revision.toLowerCase(), ref.toLowerCase(), `installed commit: expected ${ref}, observed ${revision}`);
  return revision.toLowerCase();
};
const updateTo = async (ref) => {
  const printed = await paseo('plugin', 'update', PLUGIN, '--ref', ref, '--yes');
  // Paseo prints one row per plugin: its ID, the result and a detail.
  const results = printed.split(/\r?\n/).map((line) => line.trim().split(/\s{2,}/)).filter(([id]) => id === PLUGIN).map(([, result]) => result);
  assert.deepEqual(results, ['updated'], `plugin update to ${ref} was not acknowledged: ${printed.slice(0, 300)}`);
  return installedRevision(ref);
};
const listed = async (agentId) => {
  const jobs = (await rpc('auto-resume.list'))?.jobs;
  assert.ok(Array.isArray(jobs) && jobs.every((j) => isText(j?.agentId)), 'reservation list: the answer holds no list of identified jobs');
  return jobs.filter((j) => j.agentId === agentId).map(({ dueAt, enabled }) => ({ agentId, dueAt, enabled }));
};
const assertListed = async (agentId, expected, who) => {
  const observed = await listed(agentId);
  assert.deepEqual(observed, [expected], `${who} reservation list: expected ${JSON.stringify([expected])}, observed ${JSON.stringify(observed)}`);
};
// The plugin's own schemas. They load on first use, so that a failed load fails the item that needs them, and only in
// this process, so that the daemon and the CLIs start as they would without this run.
let contract;
const historyContract = () => contract ??= import('tsx/cjs/api')
  .then((tsx) => { const { HistoryEntrySchema, HistoryRowSchema } = tsx.require('../shared/rpc.ts', import.meta.url); return { stored: HistoryEntrySchema, shown: HistoryRowSchema }; })
  .catch((e) => { throw new Error(`history schema loader: ${e?.message ?? e}`); });
// Returns the entries as they were read. A bad one must fail here: dropped or repaired, it would count as evidence.
const historyRecords = async (kind, entries, what) => {
  const schema = (await historyContract())[kind];
  assert.ok(Array.isArray(entries), `${what}: entries is not an array`);
  entries.forEach((entry, index) => {
    const { error } = schema.safeParse(entry);
    assert.ok(!error, `${what} entry [${index}]: ${error?.issues[0].path.join('.') || 'record'} is missing or not valid`);
    assert.ok(entry.id.trim(), `${what} entry [${index}]: id is blank`);
  });
  return entries;
};
const onlyEntry = (entries, id, what) => {
  const found = entries.filter((entry) => entry.id === id);
  assert.ok(found.length === 1, `${what}: entry ${id} is ${found.length ? 'duplicated' : 'missing'}`);
  return found[0];
};
const differingFields = (expected, observed) => [...new Set([...Object.keys(expected), ...Object.keys(observed)])]
  .filter((key) => Object.hasOwn(expected, key) !== Object.hasOwn(observed, key) || !isDeepStrictEqual(expected[key], observed[key]));
const assertSameEntry = (expected, observed, what) => {
  const fields = differingFields(expected, observed);
  assert.ok(!fields.length, `${what}: entry ${expected.id} differs in ${fields.join(', ')}`);
};
const newAgent = async (title, suite) => {
  const agent = await mkAgent(title, suite);
  assert.ok(isText(agent?.id), `agent creation: no usable ID for ${title}`);
  return agent;
};
const noted = (item, suite, { note: text, evidence }) => { if (text) note(item, suite, 'row after the continue', text); return evidence; };

const checkProviderOff = (S, provider, title) => step(9, S, 'turning the provider off cancels its pending reservations (settings file edit)', () => scenario.providerOff(S, provider, title));
const checkStartupScan = (S, provider, title) => step(11, S, 'startup scan: agent stopped at a limit while the plugin was disabled gets a reservation after enabling', () => scenario.startupScan(S, provider, title));
const checkClosedAgent = (S, provider, title) => step(16, S, 'a reservation whose agent a daemon restart closed is continued at its due time, and by Resume now', () => scenario.closedAgent(S, provider, title));

// The daemon stores one JSON record per agent; a restart reads these fields.
const agentRecordFile = (id) => join(home, 'agents', sandbox.work.replace(/^\//, '').replace(/\//g, '-'), id + '.json');
const agentRecord = async (id) => JSON.parse(await readFile(agentRecordFile(id), 'utf8'));
const writeDaemonConfig = async (patch) => {
  const file = join(home, 'config.json');
  const current = JSON.parse(await readFile(file, 'utf8'));
  current.agents = { ...(current.agents ?? {}), ...patch };
  await writeFile(file, JSON.stringify(current, null, 2));
};
const recoveryPrompts = (provider) => allRequests().filter((r) => r.api === API[provider] && r.last.includes(RECOVERY_MARK)).length;

const stopAtLimit = async (agent, suite, state) => {
  await setModel(API[suite], state);
  await resources.client.sendAgentMessage(agent.id, 'Work on the task.');
  await waitFor(async () => (await agentStatus(agent.id)) !== 'running' && (await timelineText(agent.id)).some((l) => /limit|quota|free usage|429/i.test(l)), 'agent stopped at the limit', 240000, 1000);
  await setModel(API[suite], { mode: 'text' });
  await sleep(4000);
};

await resources.use(async () => {
try {
  const { modelUrl, proxyUrl } = await startLocalServices(resources, sandbox.files);
  const providers = await providerConfig({ root, suites, binaries: { claude: args.claude, codex: args.codex, antigravity: args.agy, opencode: args.opencode },
    paseoVersion: host.version, modelUrl, proxyUrl, openCodeModel: args.model, claudeExtra: args.overload ? { CLAUDE_CODE_MAX_RETRIES: '0' } : {} });
  if (UI && providers.claude) providers['claude-manual'] = { extends: 'claude', label: 'Claude Manual', env: { ANTHROPIC_BASE_URL: '' } };
  await writeDaemonHome(home, { providers, webUi: UI, recoveryMark: RECOVERY_MARK });
  const builtIns = suites.filter((s) => providers[s] && !providers[s].extends);
  await resources.start();
  log(`daemon up (Paseo ${host.version}) at ${host.target}; suites=${suites}; ui=${UI}; min=${MIN}`);
  await session.openWorkspace('UAR E2E');

  if (args.overload) {
    const source = join(root, 'source');
    await cp(dirname(here), source, { recursive: true, filter: p => !['node_modules', '.git', '.scratch', '.cache'].includes(p.split(/[\\/]/).at(-1)) });
    await resources.client.installPluginSource({ source });
    await patchInstalled();
    const { runOverload } = await import('./overload.mjs');
    await runOverload({ suites, step, client: () => resources.client, rpc, mkAgent, setModel, jobOf, readHistory, waitFor, sleep, API, out, paseoVersion: host.version, daemonLog, binaries: { claude: args.claude, codex: args.codex, antigravity: args.agy }, run, baseEnv });
  } else {
  const bootstrap = await observe(1, 'plugin', `install ${OLD_REF} through paseo plugin install (git source + ref)`, async () => {
    await paseo('plugin', 'install', GIT_SOURCE, '--ref', OLD_REF, '--json');
    assert.ok((await pluginInfo()).status === 'running', `status of ${PLUGIN} after the install`);
    const revision = await installedRevision(OLD_REF);
    assert.deepEqual(await rpc('auto-resume.list'), { jobs: [] }, 'the initial list is not empty');
    const supported = await installedSources();
    const eligibleIds = builtIns.filter((s) => supported.includes(s));
    // Provider discovery settles a few seconds after the daemon starts.
    if (eligibleIds.length) await discovered(eligibleIds, `provider discovery of ${eligibleIds.join(',')} on ${OLD_REF}`, 90000);
    const plog = await paseo('plugin', 'logs', PLUGIN);
    assert.doesNotMatch(plog, /error|failed/i, `install logs show an error: ${plog.slice(0, 300)}`);
    await patchInstalled();
    return { detail: `running at revision ${revision}, initial list empty, ${OLD_REF} supports ${supported.join(',')}, discovered ${eligibleIds.join(',') || '(none requested)'}, no error or failed line in the install logs`, value: { revision, eligibleIds } };
  });

  const legacyJob = async (agentId) => {
    const jobs = (await readJobs()).filter((j) => j?.agentId === agentId && j.state !== 'settled');
    assert.ok(jobs.length === 1, `stored reservation of agent ${agentId}: found ${jobs.length}`);
    return jobs[0];
  };
  const legacy = suites.includes('claude') ? await observe(2, 'claude', `reservation + history stored by ${OLD_REF} before the update`, async () => {
    proved(bootstrap);
    const agents = [];
    const addAgent = async (title) => { const { id } = await newAgent(title, 'claude'); agents.push(id); return id; };
    try {
      let agentId = await addAgent('Legacy reservation'), seed = null, broken = null;
      await setModel('claude', { mode: 'limit', resetInSec: 5 * 3600 });
      await resources.client.sendAgentMessage(agentId, 'Work on the task.');
      const pending = async () => { try { return (await jobOf(agentId))?.state === 'pending'; } catch (e) { broken = e; throw e; } };
      // Only a window that ended without a reservation allows the seed. A failed read says nothing about one.
      const made = await waitFor(pending, `${OLD_REF} reservation`, 90000, 1000).catch(() => { if (broken) throw broken; return false; });
      await setModel('claude', { mode: 'text' });
      await sleep(3000);
      const probe = await probeFor(agentId).catch(() => ['unreadable']), status = await agentStatus(agentId);
      note(2, 'claude', `${OLD_REF} baseline on Paseo ${host.version}`, `sent with the model in limit mode; pending reservation ${made ? 'observed after the send' : 'not observed in the window, so one is seeded'}; turn_end probe: ${probe.join(' | ') || 'none'}; agent status ${/^[a-z_]+$/i.test(status) ? status : 'unknown'}`);
      if (!made) {
        // v1.2.2 on Paseo 0.13 does not detect a normal turn end that carries only the notice: seed one.
        agentId = await addAgent('Seeded legacy reservation');
        seed = { dueAt: iso(Date.now() + 5 * 3600000), enabled: true };
        await writeJobs([{ agentId, provider: 'claude', resetAt: null, dueAt: seed.dueAt, baseline: null, attempts: 0, state: 'pending', enabled: seed.enabled, retries: 0 }]);
        await waitFor(async () => (await listed(agentId)).length, `seeded job listed by ${OLD_REF}`, 60000);
      }
      const ago = (m) => iso(Date.now() - m * 60000);
      const authored = [
        { id: 'e2e-h1', at: ago(90), agentId, provider: 'claude', outcome: 'canceled', reason: 'new_message', title: 'Old canceled' },
        { id: 'e2e-h2', at: ago(30), agentId: GONE_AGENT, provider: 'claude', outcome: 'continued', title: 'Old finished task' },
      ];
      const kept = await historyRecords('stored', await readHistory(), 'stored history before the seed');
      await writeFile(historyFile, JSON.stringify({ version: 1, entries: [...kept, ...authored] }, null, 2));
      const job = await legacyJob(agentId), what = `stored reservation of agent ${agentId}`;
      assert.ok(job.provider === 'claude', `${what}: provider`);
      assert.ok(job.state === 'pending', `${what}: state`);
      assert.ok(isTime(job.dueAt), `${what}: no usable due time`);
      assert.ok(typeof job.enabled === 'boolean', `${what}: enabled is not a switch`);
      if (seed) assert.deepEqual({ dueAt: job.dueAt, enabled: job.enabled }, seed, `${what}: not the seeded due time and switch`);
      const row = { agentId, dueAt: job.dueAt, enabled: job.enabled };
      await assertListed(agentId, row, OLD_REF);
      const { bytes, rows } = await storedHistory();
      const earlier = await historyRecords('stored', rows, 'stored history before the update');
      for (const entry of earlier) onlyEntry(earlier, entry.id, 'stored history before the update');
      for (const entry of authored) assertSameEntry(entry, onlyEntry(earlier, entry.id, 'stored history before the update'), 'stored history before the update');
      const origin = seed ? 'seeded' : 'observed after the send';
      return { detail: `reservation due ${job.dueAt} (${origin}), listed; ${earlier.length} stored history entries, both of this run among them`, value: { agents, agentId, origin, job, row, bytes, earlier } };
    } catch (e) {
      await setModel('claude', { mode: 'text' });
      for (const id of agents) await resources.client.archiveAgent(id).catch(() => {});
      throw e;
    }
  }) : null;

  const writer = await observe(2, 'plugin', `update to ${NEW_REF} and discover every requested provider`, async () => {
    const { revision: before } = proved(bootstrap);
    const revision = await updateTo(NEW_REF);
    assert.notEqual(revision, before, `installed revision: ${NEW_REF} is the one already installed from ${OLD_REF}, ${before}`);
    await patchInstalled({ observeNavigation: suites.includes('claude') && UI && !MIN });
    const discoveredIds = await discovered(suites, `provider discovery of ${suites.join(',')} after the update`, 120000);
    return { detail: `updated to ${NEW_REF} at revision ${revision}, from ${before}; providers ${discoveredIds.join(',')}`, value: { revision, discoveredIds } };
  });

  if (legacy) {
    await step(2, 'claude', `reservation + history on ${OLD_REF} survive the update to ${NEW_REF}`, async () => {
      const { agentId, origin, job, row, bytes, earlier } = proved(legacy), { revision } = proved(writer);
      assert.deepEqual(await legacyJob(agentId), job, 'stored job changed by the update');
      await assertListed(agentId, row, NEW_REF);
      const after = await storedHistory();
      assert.ok(after.bytes?.equals(bytes), 'history file changed by the update');
      const shown = await historyRecords('shown', (await rpc('auto-resume.history'))?.entries, 'history RPC');
      // The RPC shows a live agent's current title and adds fields of its own. Only the title of an agent that never
      // existed must be the saved one.
      const { title: _title, ...contentShape } = (await historyContract()).stored.shape;
      const content = (entry, gone) => Object.fromEntries([...Object.keys(contentShape), ...(gone ? ['title'] : [])].filter((key) => Object.hasOwn(entry, key)).map((key) => [key, entry[key]]));
      for (const entry of earlier) {
        const gone = entry.agentId === GONE_AGENT, answer = onlyEntry(shown, entry.id, 'history RPC');
        assertSameEntry(content(entry, gone), content(answer, gone), 'history RPC');
        if (gone) assertSameEntry({ id: entry.id, workspaceId: null, archived: false, background: false }, { id: answer.id, workspaceId: answer.workspaceId, archived: answer.archived, background: answer.background }, 'history RPC, gone agent');
      }
      return `reservation ${origin} on ${OLD_REF}; at ${revision.slice(0, 7)} the stored job is unchanged, the history file byte-identical and the new list matches; the history RPC returns each of the ${earlier.length} earlier entries`;
    });
    for (const id of legacy.value?.agents ?? []) await resources.client.archiveAgent(id).catch(() => {});
    await sleep(1500);
  }

  if (writer.missing) note('scenarios', 'plugin', `the items between 2 and 12 not run: they test ${NEW_REF}`, writer.missing);
  else {
  if (suites.includes('claude')) {
    const S = 'claude';
    const a = await mkAgent('Limit detect');
    let jobA;
    await step(3, S, 'real CLI limit -> reservation at stated reset + 2 min', async () => {
      const t0 = Date.now();
      jobA = await hit(a, S, { mode: 'limit', resetInSec: 5400 });
      const lim = allRequests().filter((r) => r.api === 'claude' && r.mode === 'limit').at(-1);
      const expectedReset = Date.parse(lim.t) + 5400 * 1000;
      const text = (await timelineText(a.id)).filter((l) => /hit your|limit/i.test(l)).join(' | ');
      assert.ok(Math.abs(Date.parse(jobA.resetAt) - expectedReset) < 90000, `resetAt ${jobA.resetAt} vs expected ~${iso(expectedReset)}`);
      assert.equal(Date.parse(jobA.dueAt) - Date.parse(jobA.resetAt), 120000, 'due = reset + 2m');
      const probes = await probeFor(a.id);
      return `notice [${text.slice(0, 120)}]; resetAt ${jobA.resetAt}, dueAt ${jobA.dueAt} (+2m); reservation after ${Math.round(jobA._latencyMs / 1000)}s; hook probe: ${probes.join(' | ')}; agent status ${await agentStatus(a.id)}; mode=real CLI 429 + unified rate-limit headers -> CLI-synthesized notice`;
    });
    if (jobA) {
      await step(3, S, 'turn_ended carried an empty timeline on 0.13 (only the new read finds the notice)', async () => {
        const probes = await probeFor(a.id);
        assert.ok(probes.length, 'no probe line');
        const tl = probes.map((p) => (p.match(/timeline\.length=(\S+)/) ?? [])[1]);
        if (host.version.startsWith('0.13')) assert.ok(tl.every((x) => x === '0'), 'timeline.length ' + tl);
        return `event timeline.length=${tl.join(',')} on Paseo ${host.version}; ${probes.join(' | ')}`;
      });
      if (args.hold) {
        await writeFile(join(root, 'hold.json'), JSON.stringify({ origin: `http://${host.target}`, agentId: a.id, title: a.title, job: jobA, workspace: session.workspace.id }));
        log('HOLD: daemon kept; touch ' + join(root, 'release') + ' to continue');
        await waitFor(() => existsSync(join(root, 'release')), 'release', 3 * 3600000, 2000);
      }
      await step(4, S, '+10m / +30m / +1h / Change time move the reservation own due time (reschedule RPC)', async () => {
        let cur = jobA.dueAt; const seen = [];
        for (const [name, ms] of [['+10m', 600000], ['+30m', 1800000], ['+1h', 3600000]]) {
          const want = iso(Date.parse(cur) + ms);
          const r = await rpc('auto-resume.reschedule', { agentId: a.id, id: jobA.id, dueAt: cur, newDueAt: want });
          assert.deepEqual(r, { changed: true, dueAt: want }, name + ' ' + JSON.stringify(r));
          assert.equal((await jobOf(a.id)).dueAt, want); cur = want; seen.push(`${name}->${want.slice(11, 16)}`);
        }
        const custom = iso(Date.parse(jobA.dueAt) + 3 * 3600000 + 7 * 60000);
        const r2 = await rpc('auto-resume.reschedule', { agentId: a.id, id: jobA.id, dueAt: cur, newDueAt: custom });
        assert.deepEqual(r2, { changed: true, dueAt: custom });
        const early = await rpc('auto-resume.reschedule', { agentId: a.id, id: jobA.id, dueAt: custom, newDueAt: iso(Date.now() + 120000) });
        assert.equal((await jobOf(a.id)).dueAt, custom, 'earlier than reset+2m must be refused: ' + JSON.stringify(early));
        const j = await jobOf(a.id); assert.equal(j.enabled, true);
        return `${seen.join(', ')}, Change time -> ${custom}; below reset+2m refused (${JSON.stringify(early)})`;
      });
    }
    const b = await mkAgent('Note and custom prompt');
    await step(5, S, 'extra instructions + custom continue prompt are sent together; note deleted after sending', async () => {
      const jobB = await hit(b, S);
      const NOTE = 'E2E-NOTE-' + Math.random().toString(36).slice(2, 8), CUSTOM = 'E2E-CUSTOM-PROMPT-' + Math.random().toString(36).slice(2, 8) + ' please carry on.';
      assert.deepEqual(await rpc('auto-resume.set-note', { agentId: b.id, id: jobB.id, note: NOTE }), { changed: true });
      assert.equal((await jobOf(b.id)).note, NOTE);
      await writeSettings('resume', 1, { continuePrompt: CUSTOM });
      await sleep(1500);
      const fresh = newContinues(S, CUSTOM);
      await editJob(b.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
      const req = await fresh.one();
      assert.ok(req.last.includes(NOTE), 'note missing in sent text');
      assert.ok(req.last.includes('Additional instructions from the user for this continue:'), 'heading missing');
      const after = await jobOf(b.id);
      assert.ok(!after || !after.note, 'note kept after sending: ' + JSON.stringify(after));
      assert.ok(!(await readFile(jobsFile, 'utf8')).includes(NOTE), 'note still in jobs.json');
      await waitFor(async () => !(await jobOf(b.id)), 'row cleared after next turn', 180000, 1000);
      await writeSettings('resume', 1, { continuePrompt: null });
      return `one continue with custom prompt + heading + note (${NOTE}); note absent from jobs.json after send; ${(await readHistory()).filter((h) => h.agentId === b.id).map((h) => h.outcome).join(',')}`;
    });
    const c = await mkAgent('Resume now');
    await step(6, S, 'Resume now: used_up / unverified leave the reservation and send nothing; ready sends exactly one (manual)', async () => {
      const jobC = await hit(c, S);
      const before = await jobOf(c.id), fresh = newContinues(S);
      const until = iso(Date.now() + 40 * 60000);
      await setUsage({ usage: 'limited', until });
      const r1 = await rpc('auto-resume.resume-now', { agentId: c.id, id: jobC.id, dueAt: jobC.dueAt });
      assert.deepEqual(r1, { result: 'used_up', until });
      await setUsage({ usage: 'auth' });
      const r2 = await rpc('auto-resume.resume-now', { agentId: c.id, id: jobC.id, dueAt: jobC.dueAt });
      assert.equal(r2.result, 'unverified', JSON.stringify(r2));
      assert.deepEqual(await jobOf(c.id), before, 'reservation changed by blocked Resume now');
      await sleep(2500);
      fresh.none();
      await setUsage({});
      const r3 = await rpc('auto-resume.resume-now', { agentId: c.id, id: jobC.id, dueAt: jobC.dueAt });
      assert.deepEqual(r3, { result: 'sent' });
      await fresh.one();
      await waitFor(async () => !(await jobOf(c.id)), 'row cleared', 180000, 1000);
      const h = (await readHistory()).find((e) => e.agentId === c.id && e.outcome === 'continued');
      assert.equal(h?.trigger, 'manual');
      return `used_up ${JSON.stringify(r1)}; unverified ${JSON.stringify(r2)}; job unchanged, 0 sent; ready -> ${JSON.stringify(r3)}, exactly 1 continue, history trigger=manual`;
    });
    const d = await mkAgent('Automatic tick');
    await step(7, S, 'tick sends exactly one continue to the same agent, no new agent, row clears after next turn', async () => {
      await hit(d, S);
      const n0 = await agentCount(), fresh = newContinues(S);
      await editJob(d.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
      await fresh.one();
      await waitFor(async () => !(await jobOf(d.id)), 'row cleared', 240000, 1000);
      const n1 = await agentCount();
      const tl = (await timelineText(d.id)).join('\n');
      assert.ok(tl.includes(DEFAULT_MARK), 'continue not in the same agent timeline');
      const h = (await readHistory()).find((e) => e.agentId === d.id && e.outcome === 'continued');
      assert.ok(h && h.trigger === undefined, 'history ' + JSON.stringify(h));
      return `1 continue, agent count ${n0} -> ${n1}, continue text found in the same agent timeline, history continued (no trigger); due moved by editing jobs.json, fired by the real tick`;
    });
    const e = await mkAgent('Turned off');
    await step(8, S, 'a reservation turned off is skipped at its due time', async () => {
      const jobE = await hit(e, S);
      assert.deepEqual(await rpc('auto-resume.set-enabled', { agentId: e.id, id: jobE.id, dueAt: jobE.dueAt, enabled: false }), { changed: true });
      const fresh = newContinues(S);
      await editJob(e.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
      await waitFor(async () => (await readHistory()).some((h) => h.agentId === e.id && h.outcome === 'skipped'), 'skipped', 240000, 1000);
      fresh.none();
      assert.equal(await jobOf(e.id), undefined);
      return 'history skipped, job removed, 0 continues';
    });
    if (!MIN) {
      await checkProviderOff(S, 'claude-sub', 'Provider off');
      const g = await mkAgent('New message');
      await step(10, S, 'a new user message cancels the reservation', async () => {
        await hit(g, S);
        await resources.client.sendAgentMessage(g.id, 'Actually, here is a new instruction.');
        await waitFor(async () => (await readHistory()).some((h) => h.agentId === g.id && h.outcome === 'canceled'), 'canceled', 120000, 1000);
        assert.equal(await jobOf(g.id), undefined);
        return 'history ' + (await readHistory()).filter((h) => h.agentId === g.id).map((h) => `${h.outcome}/${h.reason}`).join(',');
      });
      if (UI) { const m = await import(pathToFileURL(join(here, 'ui-steps.mjs'))); await m.uiPhase({ modelUrl, step, note, rpc, mkAgent, hit, setUsage, jobOf, editJob, readJobs, readHistory, newContinues, writeSettings, waitFor, sleep, origin: `http://${host.target}`, out, home }); }
      await checkStartupScan(S, 'claude', 'Missed while disabled');
      await checkClosedAgent(S, 'claude', 'Closed by a restart');
    }
  }

  // OpenCode has no reset in its limit message; items 19a-19c cover it.
  const limited = [];
  for (const S of suites.filter((s) => s !== 'claude' && s !== 'opencode')) {
    const a = await mkAgent(`${S} limit`, S);
    let job;
    await step(3, S, `real ${S} CLI limit -> reservation at stated reset + 2 min`, async () => {
      const reserved = await scenario.limitReserved(S, a);
      job = reserved.job;
      return reserved.evidence;
    });
    if (!job) continue;
    const tickAgent = await mkAgent(`${S} tick`, S);
    const tickJob = args['upgrade-cli'] ? await hit(tickAgent, S, limitWith(S, 7200)) : null;
    limited.push({ S, manual: { agent: a, job }, tick: { agent: tickAgent, job: tickJob } });
  }
  if (args['upgrade-cli'] && limited.length) {
    const upgraded = await step('upgrade', 'plugin', 'saved reservations survive restarting the daemon on the newer Paseo',
      () => scenario.upgrade(host, home, limited, args['upgrade-cli'], args.agy));
    // Items 6 and 7 must not run after a failed upgrade: they would test whatever daemon is left and prove nothing
    // about the upgrade.
    if (!upgraded) {
      note('upgrade', 'plugin', 'items 6 and 7 not run', 'the upgrade step failed');
      limited.length = 0;
    }
  }
  for (const { S, manual: { agent: a, job }, tick: { agent: b, job: tickJob } } of limited) {
    await step(6, S, 'Resume now sends exactly one continue (manual)', async () => noted(6, S, await scenario.resumeNow(S, a, job)));
    await step(7, S, 'tick sends exactly one continue to the same agent', async () => noted(7, S, await scenario.tick(S, b, tickJob ?? await hit(b, S, limitWith(S, 7200)))));
    if (!MIN) {
      await checkProviderOff(S, S, `${S} provider off`);
      await checkStartupScan(S, S, `${S} missed while disabled`);
      await checkClosedAgent(S, S, `${S} closed by a restart`);
    }
  }

  if (!MIN && suites.includes('claude') && wants(17)) {
    const mkBg = async (title) => mkAgent(title, 'claude', { background: true });
    const listed = async (id, options) => { const r = await resources.client.fetchAgents(options); return (r.entries ?? r.agents ?? []).some((a) => a.id === id); };
    const waitForRescan = async (agentId, idsBefore, resetInSec) => {
      const lim = allRequests().filter((r) => r.api === 'claude' && r.mode === 'limit').at(-1);
      assert.ok(lim, 'no claude limit request to compare the rescan row with');
      const expectedReset = Date.parse(lim.t) + resetInSec * 1000;
      const row = await waitFor(async () => {
        const j = await jobOf(agentId);
        return j?.state === 'pending' && !idsBefore.has(j.id) ? j : null;
      }, `switch-on rescan for ${agentId}`, 30000, 500);
      assert.equal(row.background, true, 'rescan row background: ' + JSON.stringify(row));
      assert.ok(Math.abs(Date.parse(row.resetAt) - expectedReset) < 90000, `rescan resetAt ${row.resetAt} vs ~${iso(expectedReset)}`);
      return { row, expectedReset };
    };
    let bgA, bgC;
    await step(17, 'claude-bg', '17a background agents are skipped while the switch is off, and a pending one is swept when it is turned off', async () => {
      await setResumeBackground(false);
      bgA = await mkBg('Background off');
      assert.equal((await agentRecord(bgA.id)).background, true, 'stored agent record background');
      assert.equal(await listed(bgA.id), false, 'the background agent is in the default agent list');
      await stopAtLimit(bgA, 'claude', { mode: 'limit', resetInSec: 5400 });
      assert.equal(await jobOf(bgA.id), undefined, 'reservation made while the switch was off');
      assert.ok(!(await readHistory()).some((h) => h.agentId === bgA.id), 'history written while the switch was off');

      const idsBeforeOn = new Set((await readJobs()).map((job) => job.id));
      await setResumeBackground(true);
      // Turning the switch on starts a rescan, which reserves the stop made while the switch was off. That row must be
      // awaited here, or `hit` could take it for the row of the next send.
      const rescan = await waitForRescan(bgA.id, idsBeforeOn, 5400);
      const cancelsBefore = (await readHistory()).filter((h) => h.agentId === bgA.id && h.outcome === 'canceled' && h.reason === 'new_message').length;
      const job = await hit(bgA, 'claude', { mode: 'limit', resetInSec: 5400 });
      assert.equal(job.background, true, 'stored row: ' + JSON.stringify({ background: job.background }));
      assert.notEqual(job.id, rescan.row.id, 'the new stop kept the rescan row instead of replacing it');
      const cancelsAfter = (await readHistory()).filter((h) => h.agentId === bgA.id && h.outcome === 'canceled' && h.reason === 'new_message').length;
      assert.equal(cancelsAfter, cancelsBefore + 1, 'the rescan row was not canceled as a newer message');
      await setResumeBackground(false);
      await waitFor(async () => (await readHistory()).some((h) => h.agentId === bgA.id && h.reason === 'background_off'), 'background_off sweep', 30000, 1000);
      assert.equal(await jobOf(bgA.id), undefined, 'row kept after the switch was turned off');
      return `off: background limit made no reservation and wrote no history; switch on: rescan reserved the stop made while off (${rescan.row.resetAt}), then the new stop replaced it (canceled/new_message, id ${rescan.row.id.slice(0, 8)} -> ${job.id.slice(0, 8)}); off again: canceled/background_off at once, row gone`;
    });
    await step(17, 'claude-bg', '17b with the switch on, the tick continues a background agent exactly once, in the same agent', async () => {
      assert.ok(bgA, '17a did not create the background agent');
      const idsBeforeOn = new Set((await readJobs()).map((job) => job.id));
      await setResumeBackground(true);
      // The last stop of 17a is still recent enough to be scanned, so turning the switch on reserves it again. That row
      // must be awaited here, or `hit` could take it for the row of the next send.
      const rescan = await waitForRescan(bgA.id, idsBeforeOn, 5400);
      const cancelsBefore = (await readHistory()).filter((h) => h.agentId === bgA.id && h.outcome === 'canceled' && h.reason === 'new_message').length;
      const job = await hit(bgA, 'claude', { mode: 'limit', resetInSec: 5400 });
      assert.equal(job.background, true);
      assert.notEqual(job.id, rescan.row.id, 'the new stop kept the rescan row instead of replacing it');
      const cancelsAfter = (await readHistory()).filter((h) => h.agentId === bgA.id && h.outcome === 'canceled' && h.reason === 'new_message').length;
      assert.equal(cancelsAfter, cancelsBefore + 1, 'the rescan row was not canceled as a newer message');
      const fresh = newContinues('claude');
      await editJob(bgA.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
      await fresh.one();
      await waitFor(async () => !(await jobOf(bgA.id)), 'row cleared', 240000, 1000);
      assert.ok((await timelineText(bgA.id)).join('\n').includes(DEFAULT_MARK), 'continue not in the background agent timeline');
      return `switch on: rescan reserved 17a's last stop (${rescan.row.resetAt}), then the new stop replaced it; tick: 1 continue, row cleared, continue text in the same background agent timeline; still hidden from the default list: ${!(await listed(bgA.id))}`;
    });
    await step(17, 'claude-bg', '17c with the switch on, the startup scan finds a NEW background agent stopped while the plugin was off', async () => {
      await setResumeBackground(true);
      bgC = await mkBg('Background missed while disabled');
      assert.equal((await agentRecord(bgC.id)).background, true, 'the second agent is not background');
      await resources.client.disablePlugin(PLUGIN);
      try {
        await stopAtLimit(bgC, 'claude', { mode: 'limit', resetInSec: 4 * 3600 });
        assert.equal(await jobOf(bgC.id), undefined, 'reservation made while the plugin was disabled');
      } finally {
        await setModel('claude', { mode: 'text' });
        await resources.client.enablePlugin(PLUGIN);
      }
      const job = await waitFor(async () => { await rpc('auto-resume.list').catch(() => {}); const j = await jobOf(bgC.id); return j?.state === 'pending' ? j : null; }, 'scan reservation for a background agent', 240000, 3000);
      assert.equal(job.background, true, 'stored row: ' + JSON.stringify({ background: job.background }));
      return `no job while disabled; after enable the scan created one with background=true: due ${job.dueAt} (resetAt ${job.resetAt})`;
    });
    try {
      const jobs = (await rpc('auto-resume.list')).jobs;
      note(17, 'claude-bg', '17d background agent: plugin list RPC and agent list visibility', JSON.stringify({
        agentId: bgC?.id ?? null,
        reservationInPluginList: !!jobs.find((j) => j.agentId === bgC?.id),
        backgroundOnThatRow: jobs.find((j) => j.agentId === bgC?.id)?.background ?? null,
        pluginListJobCount: jobs.length,
        shownByDefaultAgentList: bgC ? await listed(bgC.id) : null,
        shownWithIncludeBackground: bgC ? await listed(bgC.id, { includeBackground: true }) : null,
        shownWithFilterIncludeBackground: bgC ? await listed(bgC.id, { filter: { includeBackground: true } }) : null,
        storedBackground: bgC ? (await agentRecord(bgC.id)).background ?? null : null,
        fetchAgentStatus: bgC ? await agentStatus(bgC.id) : null,
        fetchAgentBackground: bgC ? (await resources.client.fetchAgent(bgC.id))?.agent?.background ?? null : null,
      }));
    } catch (e) {
      note(17, 'claude-bg', '17d background agent: plugin list RPC and agent list visibility', 'unreadable: ' + (e?.message ?? e));
    }
    await setResumeBackground(false);
  }

  const restartCase = async (name, provider, { recovery, crash, due }) => {
    const a = await mkAgent(name, provider);
    const R = await hit(a, API[provider], limitWith(provider, 4 * 3600));
    assert.ok(R, 'no reservation to start the case');
    const rId = R.id;
    await resources.client.disablePlugin(PLUGIN);
    await setModel(API[provider], { mode: 'hang', delayMs: 150000 });
    await resources.client.sendAgentMessage(a.id, 'Keep working while the daemon stops.');
    await waitFor(async () => (await agentStatus(a.id)) === 'running', 'a turn running when the daemon stops', 120000, 500);
    await resources.client.enablePlugin(PLUGIN);
    await sleep(8000);
    const kept = await jobOf(a.id);
    assert.ok(kept && kept.id === rId, 'the reservation was lost while the plugin was off: ' + JSON.stringify(kept));
    const before = await agentRecord(a.id);
    await writeDaemonConfig({ resumeOnStartup: recovery, resumePrompt: RECOVERY_MARK });
    // The daemon reads the setting when it captures running agents at a graceful stop, so the
    // running daemon has to learn about the edit before it stops.
    await paseo('reload').catch(() => {});
    await sleep(3000);
    if (crash) await resources.crash(); else await resources.stop();
    await setModel(API[provider], { mode: 'text' });
    if (due) await editJob(a.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
    const fresh = newContinues(provider), rec0 = recoveryPrompts(provider);
    await resources.start();
    // A connected app polls the plugin's list RPC, which hands the restarted plugin the Paseo API its tick needs; keep
    // polling while recovery and the tick settle.
    for (const until = Date.now() + 150000; Date.now() < until;) {
      await rpc('auto-resume.list').catch(() => {});
      await sleep(3000);
    }
    const out = {
      case: name, provider, recovery, crash, due,
      recoveryPrompts: recoveryPrompts(provider) - rec0,
      pluginContinues: fresh.count(),
      reservationLeft: await jobOf(a.id).then((j) => j ? `${j.id} due ${j.dueAt}` : null),
      history: (await readHistory()).filter((h) => h.agentId === a.id).map((h) => `${h.outcome}${h.reason ? '/' + h.reason : ''}`),
      recordBefore: { lastStatus: before.lastStatus, resumeOnStartup: before.resumeOnStartup, lastError: before.lastError ?? null },
      recordAfter: await agentRecord(a.id).then((r) => ({ lastStatus: r.lastStatus, resumeOnStartup: r.resumeOnStartup, lastError: r.lastError ?? null })).catch(() => null),
      agentStatusAfter: await agentStatus(a.id),
    };
    out.detail = JSON.stringify(out);
    return out;
  };
  const recoveryStep = (provider, title, opts, want) => step(18, provider, title, async () => {
    const r = await restartCase(`Recovery ${opts.id}`, provider, opts);
    assert.equal(r.recoveryPrompts, want.recovery, `recovery prompts: ${r.detail}`);
    assert.equal(r.pluginContinues, want.continues, `plugin continues: ${r.detail}`);
    assert.equal(r.reservationLeft, null, `reservation left: ${r.detail}`);
    assert.ok(r.history.some((h) => h.startsWith('canceled')), `no canceled history entry: ${r.detail}`);
    return r.detail;
  });
  if (!MIN && suites.includes('claude') && wants(18)) {
    await recoveryStep('claude', '18a recovery on, graceful stop, reservation not due: recovery once, plugin 0, reservation canceled', { id: '18a', recovery: true, crash: false, due: false }, { recovery: 1, continues: 0 });
    await recoveryStep('claude', '18b recovery on, crash, reservation due in the past: recovery once, plugin 0, reservation canceled', { id: '18b', recovery: true, crash: true, due: true }, { recovery: 1, continues: 0 });
    await recoveryStep('claude', '18c recovery off, graceful stop, reservation due in the past: recovery 0, plugin 0, reservation canceled', { id: '18c', recovery: false, crash: false, due: true }, { recovery: 0, continues: 0 });
  }
  if (!MIN && suites.includes('codex') && wants(18)) {
    await recoveryStep('codex', '18d recovery on, graceful stop, reservation not due (codex control): recovery once, plugin 0, reservation canceled', { id: '18d', recovery: true, crash: false, due: false }, { recovery: 1, continues: 0 });
  }

  if (!MIN && suites.includes('opencode') && wants(19)) {
    const mkOpenCode = (title) => mkAgent(title, 'opencode');
    let ocA;
    await step(19, 'opencode', '19a real opencode CLI limit (fake API) -> reservation; record resetAt and its evidence', async () => {
      ocA = await mkOpenCode('OpenCode limit');
      return (await scenario.limitWithoutReset(ocA)).evidence;
    });
    await step(19, 'opencode', '19b the tick continues the OpenCode agent exactly once, in the same agent', async () => {
      assert.ok(ocA, '19a did not create the agent');
      const fresh = newContinues('opencode');
      await editJob(ocA.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
      await fresh.one();
      await waitFor(async () => !(await jobOf(ocA.id)), 'row cleared', 240000, 1000);
      assert.ok((await timelineText(ocA.id)).join('\n').includes(DEFAULT_MARK), 'continue not in the same agent timeline');
      return `1 continue, row cleared, continue in the same OpenCode agent timeline; history ${(await readHistory()).filter((h) => h.agentId === ocA.id).map((h) => h.outcome).join(',')}`;
    });
    await step(19, 'opencode', '19c startup scan finds an OpenCode stop missed while the plugin was off', async () => {
      const b = await mkOpenCode('OpenCode missed while disabled');
      await resources.client.disablePlugin(PLUGIN);
      try {
        await setModel('opencode', { mode: 'limit', resetInSec: 3600 });
        await resources.client.sendAgentMessage(b.id, 'Work on the task.');
        await waitFor(async () => (await agentStatus(b.id)) !== 'running' && (await timelineText(b.id)).some((l) => /limit|free/i.test(l)), 'opencode stopped at the limit', 240000, 1000);
        await sleep(3000);
        assert.equal(await jobOf(b.id), undefined, 'reservation made while the plugin was disabled');
      } finally {
        await setModel('opencode', { mode: 'text' });
        await resources.client.enablePlugin(PLUGIN);
      }
      const job = await waitFor(async () => { await rpc('auto-resume.list').catch(() => {}); const j = await jobOf(b.id); return j?.state === 'pending' ? j : null; }, 'scan reservation', 240000, 3000);
      return `no job while disabled; after enable the scan created one: due ${job.dueAt} (resetAt ${job.resetAt})`;
    });
  }

  if (!MIN && suites.includes('opencode') && wants(20)) {
    const list = (await rpc('auto-resume.providers')).providers.map((p) => `${p.id}/${p.cli}`);
    note(20, 'opencode', 'auto-resume.providers after the run (item 1 retries discovery now)', JSON.stringify({ providers: list }));
  }
  }

  const prepared = await observe(13, 'plugin', `${NEW_REF} makes, moves and turns off the reservation to roll back with`, async () => {
    const { eligibleIds } = proved(bootstrap), { discoveredIds } = proved(writer);
    const settings = await rpc('settings.providers.read'), off = settings?.values?.disabledProviders;
    assert.ok(settings?.status === 'ready', 'provider settings: unreadable');
    assert.ok(Array.isArray(off) && off.every((id) => typeof id === 'string'), 'provider settings: disabledProviders is not a list of IDs');
    const configured = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).agents.providers;
    const suite = eligibleIds.find((id) => discoveredIds.includes(id) && !off.includes(id) && configured[id] && configured[id].enabled !== false);
    assert.ok(suite, `reservation compatibility not exercised: ${OLD_REF} and ${NEW_REF} share no enabled provider among ${suites.join(',')}`);
    const agent = await newAgent('Carried over the rollback', suite), agentId = agent.id;
    const stop = async (which) => {
      const job = await hit(agent, suite, limitWith(suite, 7200)), what = `${which} reservation`;
      assert.ok(job.agentId === agentId && job.provider === suite, `${what}: agent or provider`);
      assert.ok(isText(job.id), `${what}: no usable ID`);
      assert.ok((await readJobs()).filter((j) => j?.id === job.id).length === 1, `${what}: ID ${job.id} is not unique`);
      assert.ok(isTime(job.dueAt), `${what}: no usable due time`);
      return job;
    };
    const readReplaced = async () => {
      const all = await historyRecords('stored', await readHistory(), 'stored history');
      return { all, replaced: all.filter((h) => h.agentId === agentId && h.provider === suite && h.outcome === 'canceled' && h.reason === 'new_message' && h.kind === undefined) };
    };
    // The second prompt replaces the first reservation, so every run has a history entry to keep.
    const first = await stop('first'), before = new Set((await readReplaced()).replaced.map((h) => h.id));
    const { id, dueAt } = await stop('second');
    assert.notEqual(id, first.id, 'second reservation: it has the ID of the first');
    const { all, added } = await waitFor(async () => { const { all, replaced } = await readReplaced(), added = replaced.filter((h) => !before.has(h.id)); return added.length ? { all, added } : null; },
      'new history entry of the replaced reservation', 60000, 500);
    assert.ok(added.length === 1, 'history of the replaced reservation: ambiguous, more than one new entry');
    const witness = onlyEntry(all, added[0].id, 'history of the replaced reservation');
    // A rescan by the older version would make a reservation that is on and due at the stated reset.
    const newDueAt = iso(Date.now() + 5 * 3600000);
    assert.notEqual(Date.parse(newDueAt), Date.parse(dueAt), 'reschedule: the new due time is the original one');
    const moved = await rpc('auto-resume.reschedule', { agentId, id, dueAt, newDueAt });
    assert.deepEqual(moved, { changed: true, dueAt: newDueAt }, `reschedule to ${newDueAt} answered ${JSON.stringify(moved)}`);
    const switched = await rpc('auto-resume.set-enabled', { agentId, id, dueAt: newDueAt, enabled: false });
    assert.deepEqual(switched, { changed: true }, `switching off answered ${JSON.stringify(switched)}`);
    const expected = { agentId, dueAt: newDueAt, enabled: false };
    await assertListed(agentId, expected, NEW_REF);
    return { detail: `${suite}: due ${newDueAt} instead of ${dueAt}, off; history entry ${witness.id} of the replaced reservation`, value: { suite, expected, witness } };
  });

  await step(12, 'rpc', 'history RPC shows the outcomes', async () => {
    proved(writer);
    const entries = await historyRecords('shown', (await rpc('auto-resume.history'))?.entries, 'history RPC');
    assert.ok(entries.length, 'history RPC: no outcomes');
    return entries.map((h) => `${h.title ?? '(untitled)'}: ${h.outcome}${h.reason ? '/' + h.reason : ''}${h.trigger ? ' (' + h.trigger + ')' : ''}`).join(' ; ');
  });

  // Work still running may save an entry or log an error, and both belong to the version under test.
  await sleep(5000);
  const sharedSuite = prepared.value?.suite ?? 'plugin';
  const baseline = await observe(13, sharedSuite, 'stored history to compare after the rollback', async () => {
    const { witness } = proved(prepared), prefix = await historyRecords('stored', await readHistory(), 'stored history baseline');
    assertSameEntry(witness, onlyEntry(prefix, witness.id, 'stored history baseline'), 'stored history baseline');
    return { detail: `${prefix.length} entries`, value: prefix };
  });

  // The rollback must be the next thing the plugin does: the older version may rightly complain about data it does not know.
  await step(14, 'log', 'no classified plugin errors in the daemon log before the rollback', async () => {
    const text = await readFile(daemonLog, 'utf8'), bad = pluginErrors(text), all = text.split(/\r?\n/);
    const marked = all.filter((l) => l.includes(`[${PLUGIN}]`) && !/e2e-(probe|outcome)/.test(l));
    const level50 = all.filter((l) => /"level":(50|60)/.test(l)).map((l) => { try { const j = JSON.parse(l); return `${j.module ?? ''}: ${String(j.msg ?? '').slice(0, 160)}`; } catch { return l.slice(0, 160); } });
    results.push({ item: 14, suite: 'log-detail', ok: null, name: 'lines with the plugin marker / with a textual level 50 or 60', ev: JSON.stringify({ markedLines: marked.length, bad, level50: level50.slice(0, 20) }) });
    assert.equal(bad.length, 0, 'plugin error lines: ' + bad.join(' || '));
    return `none in this sample; ${marked.length} lines with the plugin marker (without the harness's own), ${level50.length} daemon lines with a textual level 50 or 60`;
  });

  const reader = await observe(13, 'plugin', `roll back to ${OLD_REF}: the first installed revision runs again`, async () => {
    const { revision } = proved(bootstrap);
    proved(writer);
    const back = await updateTo(OLD_REF);
    assert.equal(back, revision, `installed revision after the rollback: expected the original ${revision}, observed ${back}`);
    await patchInstalled();
    return { detail: `original revision ${revision} answers again`, value: revision };
  });

  await step(13, sharedSuite, `${OLD_REF} lists the reservation of ${NEW_REF} unchanged`, async () => {
    proved(reader);
    const { suite, expected } = proved(prepared);
    await assertListed(expected.agentId, expected, OLD_REF);
    await discovered([suite], `provider discovery of ${suite} on ${OLD_REF}`, 90000);
    return `due ${expected.dueAt}, off; provider ${suite} discovered`;
  });

  await step(13, sharedSuite, 'stored history prefix preserved by the rollback', async () => {
    proved(reader);
    const prefix = proved(baseline);
    await sleep(2000);
    const after = await readHistory();
    prefix.forEach((entry, index) => {
      const what = `stored history prefix mismatch at [${index}]`, observed = after[index];
      assert.ok(observed?.id === entry.id, `${what}: expected id ${entry.id}, observed ${index < after.length ? `id ${JSON.stringify(observed?.id ?? null)}` : 'none, the entry is missing'}`);
      assertSameEntry(entry, observed, what);
    });
    return `${prefix.length} stored history entries kept in order`;
  });
  }
} catch (e) {
  log('FATAL', e?.stack ?? e);
  results.push({ item: 'fatal', suite: '-', ok: false, name: 'harness', ev: String(e?.stack ?? e).slice(0, 800) });
}
  const reqs = existsSync(modelLog) ? allRequests() : [];
  const summary = { label, paseoVersion: host.version, platform: process.platform, node: process.version, suites, eventLoopMaxMs: Math.round(loopDelay.max / 1e6), fakeRequestsTotal: reqs.length,
    fakeRequestsCounted: reqs.filter((r) => r.counted).length, byApi: Object.fromEntries(['claude', 'codex', 'agy', 'other'].map((k) => [k, reqs.filter((r) => r.api === k).length])),
    proxyBlockedConnects: readFileSync(proxyLog, 'utf8').split('\n').filter(Boolean).length,
    proxyHosts: [...new Set(readFileSync(proxyLog, 'utf8').split('\n').filter(Boolean))].slice(0, 12), results };
  await writeFile(join(out, 'results.json'), JSON.stringify(summary, null, 2));
  await writeFile(join(out, 'daemon.log'), await readFile(daemonLog, 'utf8').catch(() => '')).catch(() => {});
  await writeFile(join(out, 'model.jsonl'), await readFile(modelLog, 'utf8').catch(() => '')).catch(() => {});
  console.log('SUMMARY ' + JSON.stringify({ label, loopMaxMs: summary.eventLoopMaxMs, fake: summary.fakeRequestsTotal, byApi: summary.byApi, blocked: summary.proxyBlockedConnects, hosts: summary.proxyHosts }));
});
console.log('DONE root=' + root);
if (results.some(r => r.ok === false)) process.exitCode = 1;
