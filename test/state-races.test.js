'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createService } = require('../src/plugin/index.js');
const { harness, connected, addConnect, addLiveSession, session, response } = require('./helpers');

const STATE = 'opencode.plugin.state.v1';
const mark = (service, id) => service.action({
  action: 'mark_chat_read', args: { session_id: id, message_id: `msg_${id}` }
});

function hold(h, path, data) {
  let enter, release;
  const started = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  h.route('GET', path, async () => {
    enter();
    await gate;
    return response(data);
  });
  return { started, release };
}

for (const type of ['test', 'select', 'save_session']) {
  test(`disconnect wins over a delayed ${type}`, async () => {
    const h = harness();
    await connected(h);
    const gate = type === 'test' ? hold(h, '/api/info', { version: '2.2.1' }) :
      hold(h, '/api/session/ses_a', { data: session('ses_a') });
    const pending = h.service.config({ type, session_id: 'ses_a', nickname: 'A' });
    await gate.started;
    await h.service.config({ type: 'disconnect' });
    gate.release();
    await assert.rejects(pending, { code: 'PLUGIN_UNAVAILABLE' });
    assert.equal(h.storage.values.has(STATE), false);
  });
}

test('testing an unchanged server does not rewrite credentials', async () => {
  const h = harness();
  await connected(h);
  h.storage.setItem = async () => { throw Error('unexpected write'); };
  h.route('GET', '/api/info', response({ version: '2.2.1' }));
  assert.equal((await h.service.config({ type: 'test' })).connected, true);
});

test('live jobs from a disconnected server are discarded', async () => {
  const h = harness();
  await connected(h);
  const gate = hold(h, '/api/experimental/job', { data: [
    { kind: 'shell', id: 'old', sessionID: 'ses_old', status: 'running', time: { started: 1 } }
  ] });
  const pending = h.service.source({ category: 'opencode', item: 'job' });
  await gate.started;
  await h.service.config({ type: 'disconnect' });
  gate.release();
  await assert.rejects(pending, { code: 'AUTH_REQUIRED' });
});

test('overlapping marker writes and settings updates merge across service instances', async () => {
  const h = harness();
  await connected(h);
  const other = createService({ storage: h.storage, fetch: async () => response({ data: session('ses_b') }) });
  addLiveSession(h, 'ses_a');
  await Promise.all([mark(h.service, 'ses_a'), mark(other, 'ses_b'),
    h.service.config({ type: 'default_delivery', delivery: 'steer' })]);
  const saved = JSON.parse(h.storage.values.get(STATE));
  assert.deepEqual(saved.last_seen, { ses_a: 'msg_ses_a', ses_b: 'msg_ses_b' });
  assert.equal(saved.default_delivery, 'steer');
});

test('an old read marker cannot cross reconnect, even with the same credentials', async () => {
  const h = harness();
  await connected(h);
  const gate = hold(h, '/api/session/ses_old', { data: session('ses_old') });
  const pending = mark(h.service, 'ses_old');
  await gate.started;
  await h.service.config({ type: 'disconnect' });
  await addConnect(h);
  gate.release();
  await assert.rejects(pending, { code: 'PLUGIN_UNAVAILABLE' });
  assert.deepEqual(JSON.parse(h.storage.values.get(STATE)).last_seen, {});
});
