import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { waitFor } from './waits.mjs';

function once(source, from, to) {
  assert.equal(source.split(from).length, 2, 'fixture seam changed');
  return source.replace(from, () => to);
}

async function withNativeFixtures(s, seats, control, run) {
  const file = join(await s.pluginDir(), 'server', 'accounts', 'codex-usage.ts');
  const original = await readFile(file, 'utf8');
  const inputs = JSON.stringify(seats);
  let patched = once(original, 'const codex = deps.codex ?? codexSnapshot;', [
    'const fixtures = ' + inputs + ';',
    'const codex: NonNullable<CodexDeps["codex"]> = async (binary, args, options) => {',
    '  const real = await codexSnapshot(binary, args, options);',
    '  const seat = fixtures.find(s => s.dir === real.home && s.dir === options.env.CODEX_HOME);',
    '  if (!seat || record(record(real.config).config).model_provider !== seat.route) throw new Error("unexpected simulation home");',
    '  return { home: real.home, account: { account: { type: "chatgpt", email: seat.email } },',
    '    config: { config: { model_provider: "openai" } }, authStatus: { authMethod: "chatgpt" } };',
    '};',
  ].join('\n'));
  patched = once(patched, 'const { json } = nativeHttp(deps.fetch ?? fetch);', [
    'const { json } = nativeHttp(async (url, init) => {',
    '  if (String(url) !== "https://chatgpt.com/backend-api/wham/usage") throw new Error("unexpected simulation URL");',
    '  const headers = new Headers(init?.headers);',
    '  const seat = fixtures.find(s => headers.get("ChatGPT-Account-Id") === s.id && headers.get("Authorization") === "Bearer " + s.access);',
    '  if (!seat) throw new Error("unexpected simulation account");',
    '  const state = JSON.parse(await readFile(' + JSON.stringify(control) + ', "utf8"))[seat.id];',
    '  return new Response(JSON.stringify({ account_id: seat.id, rate_limit: { primary_window: {',
    '    used_percent: state.used, reset_at: state.reset } } }), { status: 200 });',
    '});',
  ].join('\n'));
  const reload = async () => {
    await s.resources.client.reloadPlugin('usage-auto-resume');
    await waitFor(async () => (await s.rpc('auto-resume.list').catch(() => null))?.jobs,
      'plugin ready after fixture reload', 90000);
  };
  try {
    await writeFile(file, patched);
    await reload();
    return await run();
  } finally {
    await writeFile(file, original);
    await reload();
  }
}

export async function accountInstances(s, seats, root) {
  const control = join(root, 'account-windows.json');
  const now = Date.now();
  const ends = [new Date(now + 40 * 60000).toISOString(), new Date(now + 90 * 60000).toISOString()];
  const used = [100, 100];
  async function publish() {
    await s.replaceFile(control, JSON.stringify(Object.fromEntries(seats.map(({ id }, i) => [id, { used: used[i], reset: ends[i] }]))));
  }
  await publish();
  return withNativeFixtures(s, seats, control, async () => {
    const shown = (await s.rpc('auto-resume.providers')).providers;
    const jobs = [], agents = [];
    for (const [i, seat] of seats.entries()) {
      assert.equal(shown.find(p => p.id === seat.id)?.account, seat.email);
      const a = await s.mkAgent('Window ' + seat.id, seat.id, { model: 'gpt-fake' });
      agents.push(a);
      // Use a later notice than either usage window: manual's two answers cannot come from the notices.
      await s.setModel('codex', { mode: 'limit', resetInSec: (i + 2) * 7200 });
      try {
        await s.resources.client.sendAgentMessage(a.id, s.taskOf(a));
        const job = await waitFor(async () => {
          const row = await s.jobOf(a.id);
          return row?.state === 'pending' ? row : null;
        }, 'new account reservation ' + seat.id, 180000, 500);
        assert.equal(job.provider, seat.id);
        assert.equal(job.model, 'gpt-fake');
        const identity = createHash('sha256').update(JSON.stringify(['codex', seat.id, 'gpt-fake'])).digest('hex');
        assert.equal(job.identity, identity);
        jobs.push(job);
      } finally {
        await s.setModel('codex', { mode: 'text' });
      }
    }
    const press = async i => {
      const job = await s.jobOf(agents[i].id);
      return s.rpc('auto-resume.resume-now', { agentId: agents[i].id, id: job.id, dueAt: job.dueAt });
    };
    for (const i of [0, 1]) assert.deepEqual(await press(i), { result: 'used_up', until: ends[i] });
    const continued = async i => (await s.timelineRows(agents[i].id)).filter(line =>
      line.startsWith('user_message:') && line.includes(s.defaultMark)).length;
    assert.deepEqual(await Promise.all([continued(0), continued(1)]), [0, 0]);
    const makeDue = async indices => {
      const old = new Date(Date.now() - 300000).toISOString(), ids = new Set(indices.map(i => jobs[i].id));
      await s.writeJobs((await s.readJobs()).map(j => ids.has(j.id) ? { ...j, dueAt: old, resetAt: old } : j));
    };
    const first = s.newContinues('codex');
    used[0] = 0;
    await publish();
    await makeDue([0, 1]);
    await first.one();
    await waitFor(async () => (await continued(0)) === 1 &&
      (await s.jobOf(agents[1].id))?.resetAt === ends[1], 'only the early seat continued; later seat rechecked', 180000, 500);
    assert.equal(await continued(1), 0);
    assert.equal((await s.jobOf(agents[1].id)).id, jobs[1].id);
    assert.deepEqual(await press(1), { result: 'used_up', until: ends[1] });
    const second = s.newContinues('codex');
    used[1] = 0;
    await publish();
    await makeDue([1]);
    await second.one();
    await waitFor(async () => (await continued(1)) === 1 &&
      await Promise.all(agents.map(a => s.jobOf(a.id))).then(rows => rows.every(r => !r)), 'both turns settled', 180000, 500);
    assert.deepEqual(await Promise.all([continued(0), continued(1)]), [1, 1]);
    const history = await s.readHistory();
    for (const a of agents) assert.equal(history.filter(h => h.agentId === a.id && h.outcome === 'continued').length, 1);
    return 'two selected homes, two native seat bindings, distinct manual holds, exactly one automatic continue per same conversation';
  });
}
