import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { continueEvidence } from '../continue-evidence.mjs';
import { patchEntry, patchNavigation } from '../patch-plugin.mjs';
import { API, OPENCODE_MODEL } from './providers.mjs';
import { sleep, waitFor } from './waits.mjs';

export const PLUGIN = 'usage-auto-resume';
const LIMIT_NOTICE = /\b429\b|RESOURCE_EXHAUSTED|usage limit/i;
const isErrorNotice = (line) => {
  const [type, ...rest] = line.split(':');
  const text = rest.join(':').trim();
  return (type === 'error' || (type === 'assistant_message' && /^(?:\[System Error\]|⚠)/.test(text))) && LIMIT_NOTICE.test(text);
};

// The plugin's own complaints in a daemon log: what it wrote to stderr, and anything it logged as failed.
export function pluginErrors(log) {
  const mark = `[${PLUGIN}]`;
  return log.split(/\r?\n/).flatMap((line) => {
    if (!line.includes(PLUGIN)) return [];
    let entry;
    if (line.startsWith('{')) { try { entry = JSON.parse(line); } catch { return [line.slice(0, 300)]; } }
    else if (line.includes(mark)) entry = { message: line.slice(line.indexOf(mark)) };
    else return [];
    const text = String(entry.output ?? entry.message ?? entry.msg ?? '');
    if ((entry.pluginId !== PLUGIN && !text.startsWith(mark)) || /e2e-(?:probe|outcome)/.test(text)) return [];
    return entry.stream === 'stderr' || entry.level >= 50 || /failed|could not|error|unreadable/i.test(text) ? [text.slice(0, 300)] : [];
  });
}

// The installed plugin as a scenario sees and drives it: its RPCs, its files, the agents and what reached the fake API.
export function pluginSession({ resources, paseo, sandbox: { home, work, files }, defaultMark, openCodeModel = OPENCODE_MODEL }) {
  const data = join(home, 'plugin-data', PLUGIN);
  const jobsFile = join(data, 'jobs.json'), historyFile = join(data, 'history.json');
  const settingsDir = join(home, 'plugin-settings', PLUGIN);
  const rpc = async (method, input = {}) => resources.client.invokePluginRpc(PLUGIN, method, input);

  const rowsOf = (bytes, field) => {
    let file;
    try { file = JSON.parse(bytes.toString('utf8')); } catch { throw new Error(`stored ${field}: the file is not JSON`); }
    assert.ok(file?.version === 1, `stored ${field}: unknown file version`);
    assert.ok(Array.isArray(file[field]), `stored ${field}: ${field} is not an array`);
    return file[field];
  };
  // The plugin writes neither file before it has a row to keep. Any other failed read says nothing about the rows.
  const stored = async (path, field) => {
    const bytes = await readFile(path).catch((e) => { if (e.code === 'ENOENT') return null; throw new Error(`stored ${field}: read failed, ${e.message}`); });
    return { bytes, rows: bytes ? rowsOf(bytes, field) : [] };
  };
  const storedHistory = () => stored(historyFile, 'entries');
  const readJobs = async () => (await stored(jobsFile, 'jobs')).rows;
  const readHistory = async () => (await storedHistory()).rows;
  // Windows can refuse to rename over a file that another process (the plugin) has open, unlike POSIX, so a refused
  // rename must be tried again.
  const replace = async (path, text) => {
    await writeFile(path + '.tmp', text);
    for (const until = Date.now() + 10000; ; await sleep(100)) {
      try { return await rename(path + '.tmp', path); } catch (e) { if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || Date.now() > until) throw e; }
    }
  };
  const writeJobs = async (jobs) => { await mkdir(data, { recursive: true }); await replace(jobsFile, JSON.stringify({ version: 1, jobs }, null, 2)); };
  const jobOf = async (id) => (await readJobs()).find((j) => j.agentId === id && j.state !== 'settled');
  const editJob = async (id, patch) => writeJobs((await readJobs()).map((j) => j.agentId === id ? { ...j, ...patch } : j));
  const setUsage = (v) => replace(files.usage, JSON.stringify(v));
  const modelState = {};
  const setModel = (api, v) => { modelState[api] = v; return replace(files.modelControl, JSON.stringify(modelState)); };
  const allRequests = () => readFileSync(files.modelLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const writeSettings = async (id, version, values) => { await mkdir(settingsDir, { recursive: true }); await writeFile(join(settingsDir, id + '.json'), JSON.stringify({ version, values })); };
  // Through Paseo's settings API: a file edit does not notify subscribers, and the background switch's sweep and rescan
  // hang off that notification.
  const setResumeBackground = async (resumeBackground) => {
    const current = await rpc('settings.providers.read');
    assert.equal(current.status, 'ready', JSON.stringify(current));
    const saved = await rpc('settings.providers.write', { revision: current.revision, values: { ...current.values, resumeBackground } });
    assert.equal(saved.status, 'saved', JSON.stringify(saved));
    return saved.values;
  };

  const newContinues = continueEvidence({ requests: allRequests, apis: API, defaultMark, waitFor, sleep, handOver: () => rpc('auto-resume.list') });
  const pluginInfo = async () => {
    const records = [JSON.parse(await paseo('plugin', 'ls', PLUGIN, '--json'))].flat();
    const named = records.filter((p) => p?.id === PLUGIN);
    const anonymous = records.length === 1 && records[0] && typeof records[0] === 'object' && records[0].id === undefined ? records : [];
    const found = named.length ? named : anonymous;
    assert.ok(found.length === 1, `plugin lookup: paseo plugin ls does not show one ${PLUGIN}: ${JSON.stringify(records).slice(0, 300)}`);
    return found[0];
  };
  const pluginDir = async () => {
    const i = await pluginInfo(), dir = i.path ?? i.directory ?? i.dir;
    assert.ok(typeof dir === 'string' && isAbsolute(dir), `plugin lookup: no usable path for ${PLUGIN}: ${JSON.stringify(dir)}`);
    return dir;
  };
  const pluginRevision = async () => { const i = await pluginInfo(); return i.installation?.currentRevision ?? i.commit ?? i.revision ?? ''; };
  const patchInstalled = async ({ observeNavigation = false } = {}) => {
    const dir = await pluginDir();
    if (observeNavigation) {
      const client = join(dir, 'index.client.tsx');
      await writeFile(client, patchNavigation(await readFile(client, 'utf8')));
    }
    const entry = join(dir, 'index.server.ts');
    await writeFile(entry, patchEntry(await readFile(entry, 'utf8'), files));
    await resources.client.reloadPlugin(PLUGIN);
    await waitFor(async () => Array.isArray((await rpc('auto-resume.list').catch(() => null))?.jobs), 'plugin list answering after reload', 90000);
  };
  const discovered = (wanted, what, timeout) => waitFor(async () => {
    const answer = await rpc('auto-resume.providers').catch(() => null);
    if (!answer) return null;
    assert.ok(Array.isArray(answer.providers) && answer.providers.every((p) => typeof p?.id === 'string' && p.id.trim()), 'provider discovery answered without usable IDs');
    const ids = answer.providers.map((p) => p.id);
    return wanted.every((s) => ids.includes(s)) ? ids : null;
  }, what, timeout, 3000);
  const pluginLogLines = async () => (await readFile(files.daemonLog, 'utf8')).split(/\r?\n/).filter((l) => l.includes('[usage-auto-resume]'));
  const logErrors = async () => ({ lines: (await pluginLogLines()).filter((l) => !/e2e-(probe|outcome)/.test(l)), bad: pluginErrors(await readFile(files.daemonLog, 'utf8')) });

  let workspace;
  const openWorkspace = async (title) => { workspace = (await resources.client.createWorkspace({ source: { kind: 'directory', path: work }, title })).workspace; };
  const mkAgent = async (title, provider = 'claude', options = {}) => resources.client.createAgent({ provider, cwd: work, workspaceId: workspace.id, title,
    ...(provider === 'opencode' ? { model: openCodeModel } : {}), ...options });
  const timelineText = async (id) => {
    try {
      const t = await resources.client.fetchAgentTimeline(id, { direction: 'tail', limit: 30 });
      const items = t.entries ?? t.items ?? t.timeline ?? [];
      return items.map((e) => { const i = e.item ?? e; return `${i.type}:${String(i.text ?? i.message ?? i.content ?? '').slice(0, 400)}`; });
    } catch (e) { return ['timeline unreadable: ' + e.message]; }
  };
  // A request names no agent, so those of every agent are listed.
  const agentEvents = async (id) => {
    const plugin = (await pluginLogLines()).flatMap((line) => {
      try { const entry = JSON.parse(line); return [{ at: entry.timestamp, text: String(entry.message ?? entry.output ?? '').slice(0, 200) }]; } catch { return []; }
    }).filter(({ at, text }) => at && text.includes(id));
    const requests = allRequests().filter((r) => r.counted).map((r) => ({ at: r.t, text: `${r.api} API received a request ${[r.last, ...r.turns].some((turn) => turn.includes(defaultMark)) ? 'with' : 'without'} a continue, mode ${r.mode}` }));
    return [...plugin.slice(-12), ...requests.slice(-8)].sort((a, b) => a.at.localeCompare(b.at)).map(({ at, text }) => `${at} ${text}`);
  };
  const agentStatus = async (id) => { try { const r = await resources.client.fetchAgent(id); return r?.agent?.status ?? r?.status ?? JSON.stringify(r).slice(0, 80); } catch (e) { return 'err ' + e.message; } };
  const agentCount = async () => { try { const r = await resources.client.fetchAgents(); return (r.entries ?? r.agents ?? []).length; } catch { return -1; } };
  // A log line can hold the message as JSON inside JSON, so its quotes may be escaped.
  const outcomeCount = async (agentId) => (await pluginLogLines()).filter((l) => l.replaceAll('\\', '').includes(`e2e-outcome {"agentId":"${agentId}"`)).length;
  const probeFor = async (id) => (await pluginLogLines()).filter((l) => l.includes('e2e-probe') && l.includes(`agent=${id} `)).map((l) => l.replace(/^.*e2e-probe /, '').replace(/".*$/, '').trim());

  const afterContinue = async (id, continuedId, waitMs) => {
    const sinceContinue = async () => {
      const tail = await timelineText(id);
      const mark = tail.findLastIndex((line) => line.startsWith('user_message:') && line.includes(defaultMark));
      const answers = mark < 0 ? [] : tail.slice(mark + 1).filter((line) => line.startsWith('assistant_message:') || line.startsWith('error:'));
      const unknown = tail[0]?.startsWith('timeline unreadable') ? 'timeline unreadable' : mark < 0 ? "continue not in the timeline's tail" : null;
      return { tail, answers, unknown };
    };
    const outcome = (wait) => wait.then(() => null, (e) => String(e?.message ?? e).startsWith('Timeout:') ? 'timed out' : `read failed: ${String(e?.message ?? e).slice(0, 120)}`);
    const endedFailure = await outcome(waitFor(async () => (await sinceContinue()).answers.length > 0 && ['idle', 'error', 'closed'].includes(await agentStatus(id)),
      'continue turn ended', waitMs, 1000));
    const delivered = (row) => row?.id === continuedId && ['sent', 'sending'].includes(row.state);
    const handledFailure = await outcome(waitFor(async () => !delivered(await jobOf(id)), 'turn end handled by the plugin', waitMs, 1000));
    const ended = !endedFailure, handled = !handledFailure;
    const { tail, answers, unknown } = await sinceContinue();
    const notice = unknown ? null : answers.some(isErrorNotice);
    const row = (await jobOf(id)) ?? null;
    const rowText = !row ? 'cleared' : `${row.id === continuedId ? 'the continued reservation' : 'a new reservation'} left (${row.state}, due ${row.dueAt})`;
    const text = `turn ended ${ended ? 'yes' : `NO (${endedFailure})`}; turn end handled ${handled ? 'yes' : `NO (${handledFailure})`}; `
      + `new limit notice ${notice === null ? `unknown (${unknown})` : notice ? 'YES' : 'no'}; row ${rowText}`;
    const failed = ended && handled ? text : [text, `agent ${await agentStatus(id)}`, ...await agentEvents(id).catch((e) => [`events unreadable: ${e.message}`])].join('\n  ');
    return { ended, handled, notice, row, continuedId, tail, text, failed };
  };
  // Returns the note a run must show when agy replays the earlier 429 and the plugin reserves it again.
  const judgeContinue = (suite, after) => {
    assert.ok(after.ended && after.handled, after.failed);
    if (!after.row) {
      assert.equal(after.notice, false, after.text);
      return null;
    }
    assert.ok(suite === 'antigravity' && after.notice === true && after.row.state === 'pending' && after.row.id !== after.continuedId, after.text);
    return `${after.text}; timeline ${JSON.stringify(after.tail.slice(-3))}`;
  };

  // The mode must stay until this turn has ended, so that the turn's own request gets the limit. Only a row that did not
  // exist before the send may count, because an earlier rescan may have made another one.
  const hit = async (a, suite, state = { mode: 'limit' }, timeout = 240000) => {
    await setModel(API[suite], state);
    const t0 = Date.now();
    const turnsBefore = await outcomeCount(a.id);
    const rowsBefore = new Set((await readJobs()).map((job) => job.id));
    try {
      await resources.client.sendAgentMessage(a.id, 'Work on the task.');
      await waitFor(async () => (await outcomeCount(a.id)) > turnsBefore, `turn end for ${a.title}`, timeout, 500);
      const job = await waitFor(async () => {
        const j = await jobOf(a.id);
        return j?.state === 'pending' && !rowsBefore.has(j.id) ? j : null;
      }, `reservation for ${a.title}`, timeout, 1000);
      job._latencyMs = Date.now() - t0;
      return job;
    } finally {
      await setModel(API[suite], { mode: 'text' });
    }
  };

  return {
    resources, paseo, defaultMark, jobsFile, historyFile, get workspace() { return workspace; }, rpc, readJobs, storedHistory, readHistory, writeJobs, jobOf, editJob, setUsage, setModel, allRequests,
    writeSettings, setResumeBackground, newContinues, pluginInfo, pluginDir, pluginRevision, patchInstalled, discovered, pluginLogLines, pluginErrors: logErrors, openWorkspace, mkAgent, timelineText,
    agentStatus, agentCount, outcomeCount, probeFor, afterContinue, judgeContinue, hit,
  };
}
