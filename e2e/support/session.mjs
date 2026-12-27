import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { continueEvidence } from '../continue-evidence.mjs';
import { patchEntry } from '../patch-plugin.mjs';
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

  const readJobs = async () => existsSync(jobsFile) ? JSON.parse(await readFile(jobsFile, 'utf8')).jobs : [];
  const readHistory = async () => existsSync(historyFile) ? JSON.parse(await readFile(historyFile, 'utf8')).entries : [];
  // Windows can refuse to rename over a file that another process (the plugin) has open, unlike POSIX, so a refused
  // rename must be tried again.
  const replace = async (path, text) => {
    await writeFile(path + '.tmp', text);
    for (const until = Date.now() + 10000; ; await sleep(100)) {
      try { return await rename(path + '.tmp', path); } catch (e) { if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || Date.now() > until) throw e; }
    }
  };
  const writeJobs = async (jobs) => { await mkdir(data, { recursive: true }); await replace(jobsFile, JSON.stringify({ version: 1, jobs }, null, 2)); };
  const jobOf = async (id) => (await readJobs()).find((j) => j.agentId === id);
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
  const pluginInfo = async () => { const j = JSON.parse(await paseo('plugin', 'ls', PLUGIN, '--json')); return Array.isArray(j) ? j.find((p) => p.id === PLUGIN) ?? j[0] : j; };
  const pluginDir = async () => { const i = await pluginInfo(); return i.path ?? i.directory ?? i.dir; };
  const pluginRevision = async () => { const i = await pluginInfo(); return i.installation?.currentRevision ?? i.commit ?? i.revision ?? ''; };
  const patchInstalled = async () => {
    const entry = join(await pluginDir(), 'index.server.ts');
    await writeFile(entry, patchEntry(await readFile(entry, 'utf8'), files.usage));
    // Temporary diagnosis: why a turn end was or was not applied. Removed before review.
    const turns = join(await pluginDir(), 'server', 'stops', 'turn-observation.ts');
    if (existsSync(turns)) {
      const before = await readFile(turns, 'utf8');
      const after = before.replace(/ {4}if \(stale\) return;\r?\n/, () => `    console.log("[usage-auto-resume] e2e-probe judged " + JSON.stringify({ agentId, kind, seen: seenRow?.state ?? null, stale, tail: !!evidence?.stale, identified: evidence?.identified, activeConflict, markerAdvanced, turnId, first: [initialAgent?.status, initialAgent?.activeTurn?.turnId, initialMarker], second: [agent?.status, agent?.activeTurn?.turnId, agent?.lastUserMessageAt] }));\n    if (stale) return;\n`);
      assert.notEqual(after, before, 'diagnosis patch');
      await writeFile(turns, after);
    }
    await resources.client.reloadPlugin(PLUGIN);
    await waitFor(async () => (await rpc('auto-resume.list').catch(() => null))?.jobs, 'plugin answering after reload', 90000);
  };
  const discovered = (wanted, what, timeout) => waitFor(async () => {
    const ids = (await rpc('auto-resume.providers').catch(() => ({ providers: [] }))).providers.map((p) => p.id);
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
  const agentEvents = async (id) => {
    const plugin = (await pluginLogLines()).flatMap((line) => {
      try { const entry = JSON.parse(line); return [{ at: entry.timestamp, text: String(entry.message ?? entry.output ?? '') }]; } catch { return []; }
    }).filter(({ at, text }) => at && text.includes(id));
    const requests = allRequests().map((r) => ({ at: r.t, text: `${r.api} request answered with ${r.mode}: ${r.last.slice(0, 40)}` }));
    return [...plugin, ...requests].sort((a, b) => a.at.localeCompare(b.at)).slice(-24).map(({ at, text }) => `${at} ${text.slice(0, 700)}`);
  };
  const agentStatus = async (id) => { try { const r = await resources.client.fetchAgent(id); return r?.agent?.status ?? r?.status ?? JSON.stringify(r).slice(0, 80); } catch (e) { return 'err ' + e.message; } };
  const agentCount = async () => { try { const r = await resources.client.fetchAgents(); return (r.entries ?? r.agents ?? []).length; } catch { return -1; } };
  const outcomeCount = async (agentId) => (await pluginLogLines()).filter((l) => l.includes('e2e-outcome') && l.includes(agentId)).length;
  const probeFor = async (id) => (await pluginLogLines()).filter((l) => l.includes('e2e-probe') && l.includes(id)).map((l) => l.replace(/^.*e2e-probe /, '').replace(/".*$/, '').trim());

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
    const failed = ended && handled ? text : [text, `agent ${await agentStatus(id)}`, ...await agentEvents(id)].join('\n  ');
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
    resources, paseo, defaultMark, jobsFile, historyFile, get workspace() { return workspace; }, rpc, readJobs, readHistory, writeJobs, jobOf, editJob, setUsage, setModel, allRequests,
    writeSettings, setResumeBackground, newContinues, pluginDir, pluginRevision, patchInstalled, discovered, pluginLogLines, pluginErrors: logErrors, openWorkspace, mkAgent, timelineText,
    agentStatus, agentCount, outcomeCount, probeFor, afterContinue, judgeContinue, hit,
  };
}
