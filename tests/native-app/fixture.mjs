import assert from 'node:assert/strict';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { continueEvidence } from '../../e2e/continue-evidence.mjs';
import { patchEntry } from '../../e2e/patch-plugin.mjs';
import { startLocalServices, writeDaemonHome } from '../../e2e/support/daemon.mjs';
import { API, providerConfig } from '../../e2e/support/providers.mjs';
import { iso, sleep, waitFor } from '../../e2e/support/waits.mjs';
import { DEFAULT_CONTINUE_PROMPT } from '../../shared/prompt.ts';

export const PLUGIN = 'usage-auto-resume';
const CONTINUE_MARK = DEFAULT_CONTINUE_PROMPT.slice(0, DEFAULT_CONTINUE_PROMPT.indexOf('.') + 1);

// The app and the plugin can have the file open, and Windows then refuses to rename over it.
async function replaceFile(path, text) {
  await writeFile(path + '.tmp', text);
  for (const until = Date.now() + 10_000; ; await sleep(100)) {
    try { return await rename(path + '.tmp', path); } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || Date.now() > until) throw error;
    }
  }
}

// The plugin's own complaints in a daemon log: what it wrote to stderr, and anything it logged as failed.
export function pluginErrors(log) {
  return log.split(/\r?\n/).flatMap((line) => {
    if (!line.startsWith('{') || !line.includes(PLUGIN)) return [];
    let entry;
    try { entry = JSON.parse(line); } catch { return [line.slice(0, 300)]; }
    const text = String(entry.output ?? entry.message ?? entry.msg ?? '');
    const own = entry.pluginId === PLUGIN || text.startsWith(`[${PLUGIN}]`);
    if (!own || /e2e-(?:probe|outcome)/.test(text)) return [];
    return entry.stream === 'stderr' || entry.level >= 50 || /failed|could not|error|unreadable/i.test(text) ? [text.slice(0, 300)] : [];
  });
}

export async function startFixture({ resources, sandbox, args, paseoVersion }) {
  const { modelUrl, proxyUrl } = await startLocalServices(resources, sandbox.files);
  const providers = await providerConfig({ root: sandbox.root, suites: ['claude'], binaries: { claude: args.claude }, paseoVersion, modelUrl, proxyUrl });
  await writeDaemonHome(sandbox.home, { providers });
  await resources.start();
}

export function nativeFixture({ resources, host, sandbox, args, report, daemonLog }) {
  const { files, home, work } = sandbox;
  const rpc = (method, input = {}) => resources.client.invokePluginRpc(PLUGIN, method, input);
  const jobs = async () => (await rpc('auto-resume.list')).jobs;
  const jobOf = async (agent) => (await jobs()).find((job) => job.agentId === agent.id);
  const history = async (agent) => (await rpc('auto-resume.history')).entries.filter((entry) => entry.agentId === agent.id);
  const requests = () => readFileSync(files.modelLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const plugin = async () => {
    const listed = JSON.parse(await host.paseo('plugin', 'ls', PLUGIN, '--json'));
    return Array.isArray(listed) ? listed.find(({ id }) => id === PLUGIN) : listed;
  };
  const answering = () => waitFor(async () => (await rpc('auto-resume.list').catch(() => null))?.jobs, 'the plugin to answer', 90_000);
  let conversations = 0;
  return {
    jobOf, history,
    newContinues: continueEvidence({ requests, apis: API, defaultMark: CONTINUE_MARK, waitFor, sleep, handOver: () => rpc('auto-resume.list') }),
    async install() {
      await host.paseo('plugin', 'install', args.source, '--ref', args.candidate, '--json');
      const info = await plugin();
      report.plugin = info?.installation?.currentRevision ?? info?.commit ?? info?.revision ?? null;
      assert.equal(info?.status, 'running', JSON.stringify(info));
      assert.equal(report.plugin, args.candidate, 'the daemon installed another commit');
      assert.deepEqual(await answering(), [], 'the unmodified plugin answers with no reservations');
    },
    // The real account check treats a model on a local address as API billing, so the installed copy reads usage from a file.
    async patch(activate) {
      const info = await plugin();
      const entry = join(info.path ?? info.directory ?? info.dir, 'index.server.ts');
      await writeFile(entry, patchEntry(await readFile(entry, 'utf8'), files.usage));
      await activate();
      await answering();
    },
    // Each conversation has a workspace of its own, so the app's sidebar row opens it and no other.
    async conversation(title) {
      const cwd = join(work, String(++conversations));
      await mkdir(cwd, { recursive: true });
      const { workspace } = await resources.client.createWorkspace({ source: { kind: 'directory', path: cwd }, title });
      const agent = await resources.client.createAgent({ provider: 'claude', cwd, workspaceId: workspace.id, title });
      return { id: agent.id, title, row: `sidebar-workspace-row-${resources.client.getLastServerInfoMessage().serverId}:${workspace.id}` };
    },
    async limit(agent, resetInSec = 5400) {
      const before = new Set((await jobs()).map(({ id }) => id));
      await writeFile(files.modelControl, JSON.stringify({ claude: { mode: 'limit', resetInSec } }));
      try {
        await resources.client.sendAgentMessage(agent.id, 'Work on the task.');
        return await waitFor(async () => {
          const job = await jobOf(agent);
          return job && !job.sending && !before.has(job.id) ? job : null;
        }, `a reservation for ${agent.title}`, 120_000, 100);
      } finally {
        await writeFile(files.modelControl, '{}');
      }
    },
    setUsage: (usage) => writeFile(files.usage, JSON.stringify(usage)),
    async makeDue(job) {
      const path = join(home, 'plugin-data', PLUGIN, 'jobs.json');
      const saved = JSON.parse(await readFile(path, 'utf8'));
      assert(saved.jobs.some(({ id }) => id === job.id), 'the reservation is saved');
      await replaceFile(path, JSON.stringify({ ...saved, jobs: saved.jobs.map((row) => row.id === job.id
        ? { ...row, resetAt: iso(Date.now() - 120_000), dueAt: iso(Date.now() - 60_000) } : row) }));
    },
    async continuesIn(agent) {
      const timeline = await resources.client.fetchAgentTimeline(agent.id, { direction: 'tail', limit: 100 });
      return (timeline.entries ?? timeline.items ?? timeline.timeline ?? []).map((entry) => entry.item ?? entry)
        .filter((item) => item.type === 'user_message' && String(item.text ?? item.message ?? item.content ?? '').includes(CONTINUE_MARK)).length;
    },
    settled: (agent) => waitFor(async () => !(await jobOf(agent)), `the reservation of ${agent.title} to clear`, 200_000),
    async assertClean() { assert.deepEqual(pluginErrors(await readFile(daemonLog, 'utf8')), [], 'plugin errors in the daemon log'); },
  };
}
