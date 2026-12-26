import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { observeResumeNow, resumeAnswers } from './resume-wire.mjs';
import { pluginErrors } from './fixture.mjs';

const frame = (message) => JSON.stringify({ type: 'session', message });
const ask = (requestId, id, change = {}) => frame({ type: 'plugin.rpc.invoke.request', requestId, pluginId: 'usage-auto-resume', method: 'auto-resume.resume-now', input: { id }, ...change });
const answer = (requestId, result) => frame({ type: 'plugin.rpc.invoke.response', payload: { requestId, output: { result } } });

test('an answer belongs to the reservation its own connection asked for', () => {
  const wire = resumeAnswers(), one = wire.connection(), two = wire.connection();
  one('sent', ask('1', 'a'));
  two('sent', ask('1', 'b'));
  one('sent', ask('2', 'c', { method: 'auto-resume.list' }));
  one('sent', ask('3', 'd', { pluginId: 'other' }));
  one('received', 'not JSON');
  for (const requestId of ['2', '3', '1', '1']) one('received', answer(requestId, 'used_up'));
  two('received', frame({ type: 'rpc_error', payload: { requestId: '1', error: 'closed' } }));
  assert.deepEqual(wire.answers, [{ id: 'a', result: 'used_up' }, { id: 'b', result: 'no result' }]);
});

test('the observer passes frames on unchanged in both directions', async (t) => {
  const daemon = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(daemon, 'listening');
  daemon.on('connection', (socket) => socket.on('message', (data, binary) => {
    socket.send(binary ? data : answer(JSON.parse(data).message.requestId, 'sent'), { binary });
  }));
  const observer = await observeResumeNow({ cliDir: fileURLToPath(new URL('../../', import.meta.url)), target: `127.0.0.1:${daemon.address().port}` });
  t.after(() => { observer.close(); daemon.close(); });
  const phone = new WebSocket(`ws://127.0.0.1:${observer.port}/ws`);
  await once(phone, 'open');
  phone.send(ask('1', 'a'));
  assert.equal(String((await once(phone, 'message'))[0]), answer('1', 'sent'));
  phone.send(Buffer.from([1, 0, 255]));
  const [data, binary] = await once(phone, 'message');
  assert.deepEqual([[...data], binary], [[1, 0, 255], true]);
  assert.deepEqual(observer.answers, [{ id: 'a', result: 'sent' }]);
  phone.terminate();
});

test('only the plugin\'s own failures count as plugin errors in a daemon log', () => {
  const line = (entry) => JSON.stringify({ level: 30, pluginId: 'usage-auto-resume', msg: 'Plugin output', stream: 'stdout', ...entry });
  assert.deepEqual(pluginErrors([
    line({ message: '[usage-auto-resume] e2e-outcome {"kind":"error"}' }), line({ message: '[usage-auto-resume] ready' }),
    line({ pluginId: 'other', stream: 'stderr', message: 'other failed' }), 'text usage-auto-resume failed', '',
    line({ stream: 'stderr', message: 'broken' }), line({ message: '[usage-auto-resume] could not save' }),
  ].join('\r\n')), ['broken', '[usage-auto-resume] could not save']);
});
