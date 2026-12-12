'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createService } = require('../src/plugin/index.js');
const { harness, response, session, page } = require('./helpers');

const STATE = 'opencode.plugin.state.v1';
const CACHE = 'opencode.plugin.cache.v1';
const active = h => h.service.source({ category: 'opencode', item: 'active_session' });

function setConnected(h, extra = {}) {
  h.storage.values.set(STATE, {
    url: 'http://localhost:4096', username: 'opencode', password: 'pässword', version: '2.2.1',
    mode: 'default_chat', directory: '/workspace', selected: null, lastSessionID: null, nicknames: {}, cache_generation: 'gen', ...extra
  });
}

function countCacheReads(h) {
  const counter = { count: 0 };
  const original = h.storage.getItem.bind(h.storage);
  h.storage.getItem = async key => {
    const value = await original(key);
    if (key === CACHE) counter.count += 1;
    return value;
  };
  return counter;
}

function countStorageReads(h) {
  const counter = { cache: 0, state: 0 };
  const original = h.storage.getItem.bind(h.storage);
  h.storage.getItem = async key => {
    const value = await original(key);
    if (key === CACHE) counter.cache += 1;
    else if (key === STATE) counter.state += 1;
    return value;
  };
  return counter;
}

function readCache(h) {
  const raw = h.storage.values.get(CACHE);
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

function writeCache(h, cache) {
  h.storage.values.set(CACHE, JSON.stringify(cache));
}

function addFreshReplyRoutes(h, ids) {
  ids.forEach((id, index) => h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: `msg_fresh_${index}`, type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: `fresh ${index}` }] }], cursor: { next: null }
  })));
}

function addActiveRoutes(h, count = 20) {
  for (let index = 0; index < count; index += 1) h.route('GET', '/api/session/active', response({ data: {} }));
}

function recreatedService(h, nowValue = 1700000000000) {
  return createService({ storage: h.storage, fetch: async (url, options) => {
    const parsed = new URL(url);
    const req = { path: parsed.pathname, method: options.method || 'GET', search: parsed.searchParams };
    h.requests.push(req);
    const index = h.routes.findIndex(route => route.method === req.method && route.match(req));
    if (index < 0) {
      h.unexpected.push(`Unexpected request: ${req.method} ${parsed.pathname}${parsed.search}`);
      throw new Error('unexpected');
    }
    const [route] = h.routes.splice(index, 1);
    return typeof route.result === 'function' ? route.result(req) : route.result;
  }, now: () => nowValue });
}

async function populateWarmReplies(h, ids) {
  const rows = ids.map(id => session(id, id, { time: { created: 1, updated: 1005 } }));
  setConnected(h, { reply_count: ids.length, selected: { session_id: ids[0], title: ids[0] } });
  h.route('GET', '/api/session', response(page(rows)));
  ids.forEach((id, index) => h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: `msg_${id}`, type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: `reply ${index}` }] }], cursor: { next: null }
  })));
  await h.service.source({ category: 'opencode', item: 'replies' });
  const cache = readCache(h);
  cache.entries['active-map'] = { expires: 1700000060000, written: 1700000000000, value: { ids: [] } };
  writeCache(h, cache);
  return { rows, cache };
}

test('active snapshot shares in-flight scan within one plugin instance', async () => {
  const h = harness();
  setConnected(h);
  let count = 0;
  const activeRoute = async () => {
    count += 1;
    await new Promise(resolve => setImmediate(resolve));
    return response({ data: {} });
  };
  h.route('GET', '/api/session/active', activeRoute);
  const [left, right] = await Promise.all([active(h), active(h)]);
  assert.deepEqual(left.instances, []);
  assert.deepEqual(right.instances, []);
  assert.equal(count, 1);
});

test('active and question sources share an overlapping live active-map GET', async () => {
  const h = harness();
  setConnected(h);
  let count = 0;
  h.route('GET', '/api/session/active', async () => {
    count += 1;
    await new Promise(resolve => setImmediate(resolve));
    return response({ data: {} });
  });
  const [activity, questions] = await Promise.all([
    h.service.source({ category: 'opencode', item: 'active_session' }),
    h.service.source({ category: 'opencode', item: 'question' })
  ]);
  assert.deepEqual(activity.instances, []);
  assert.deepEqual(questions.instances, []);
  assert.equal(count, 1);
});

test('active scan and question source share per-session form and metadata GETs', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session/active', async () => {
    await new Promise(resolve => setImmediate(resolve));
    return response({ data: { ses_shared: { type: 'running' } } });
  });
  let sessionFetched;
  const sessionStarted = new Promise(resolve => { sessionFetched = resolve; });
  h.route('GET', '/api/session/ses_shared', () => {
    sessionFetched();
    return response({ data: session('ses_shared', 'Shared') });
  });
  h.route('GET', '/api/session/ses_shared/permission', response({ data: [] }));
  let formFetched;
  const formStarted = new Promise(resolve => { formFetched = resolve; });
  let releaseForm;
  const formGate = new Promise(resolve => { releaseForm = resolve; });
  h.route('GET', '/api/session/ses_shared/form', async () => {
    formFetched();
    await formGate;
    return response({ data: [] });
  });
  const pending = Promise.all([
    h.service.source({ category: 'opencode', item: 'active_session' }),
    h.service.source({ category: 'opencode', item: 'question' })
  ]);
  await Promise.all([sessionStarted, formStarted]);
  await new Promise(resolve => setImmediate(resolve));
  releaseForm();
  const [activeResult, questionResult] = await pending;
  assert.equal(activeResult.instances.length, 1);
  assert.deepEqual(questionResult.instances, []);
  assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 1);
  assert.equal(h.requests.filter(req => req.path === '/api/session/ses_shared').length, 1);
  assert.equal(h.requests.filter(req => req.path === '/api/session/ses_shared/form').length, 1);
});

test('active-map seeded after a slow scan keeps expiry anchored to active-map validation', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session/active', response({ data: { ses_slowmap: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_slowmap', async () => {
    h.setNow(1700000006000);
    return response({ data: session('ses_slowmap', 'Slow map') });
  });
  h.route('GET', '/api/session/ses_slowmap/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_slowmap/form', response({ data: [] }));
  await h.service.source({ category: 'opencode', item: 'active_session' });
  const cache = readCache(h);
  assert.equal(cache && cache.entries['active-map'], undefined);
  assert.equal(cache && cache.entries.active, undefined);
});

test('active snapshot and active-map cache entries share one observed reading', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session/active', response({ data: { ses_sharedtime: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_sharedtime', response({ data: session('ses_sharedtime', 'Shared time') }));
  h.route('GET', '/api/session/ses_sharedtime/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_sharedtime/form', response({ data: [] }));
  await active(h);
  const cache = readCache(h);
  assert.equal(cache.entries.active.written, 1700000000000);
  assert.equal(cache.entries['active-map'].written, 1700000000000);
  assert.equal(cache.entries.active.expires, 1700000005000);
  assert.equal(cache.entries['active-map'].expires, 1700000005000);
});

test('in-flight source reads partition delimiter-containing credentials', async () => {
  const h = harness();
  setConnected(h);
  const originalGet = h.storage.getItem.bind(h.storage);
  let stateReads = 0;
  const stateA = { ...(h.storage.values.get(STATE)), username: 'a\nb', password: 'c', cache_generation: undefined };
  const stateB = { ...(h.storage.values.get(STATE)), username: 'a', password: 'b\nc', cache_generation: undefined };
  h.storage.values.set(STATE, stateA);
  h.storage.getItem = async key => {
    if (key !== STATE) return originalGet(key);
    stateReads += 1;
    return stateReads === 1 ? stateA : stateB;
  };
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    // Keep cache metadata unavailable so this test exercises the live
    // in-flight partition path, not the cache-generation retry path.
    if (key === 'opencode.plugin.cache.meta.v1') throw new Error('cache metadata unavailable');
    return originalSet(key, value);
  };
  let count = 0;
  const activeRoute = async () => {
    count += 1;
    await new Promise(resolve => setImmediate(resolve));
    return response({ data: {} });
  };
  h.route('GET', '/api/session/active', activeRoute);
  h.route('GET', '/api/session/active', activeRoute);
  // The first identity goes stale and must retry with the second credentials.
  h.route('GET', '/api/session/active', activeRoute);
  const [first, second] = await Promise.all([
    h.service.source({ category: 'opencode', item: 'active_session' }),
    h.service.source({ category: 'opencode', item: 'question' })
  ]);
  assert.deepEqual(first.instances, []);
  assert.deepEqual(second.instances, []);
  assert.equal(count, 3);
  assert.notEqual(h.requests[0].headers.Authorization, h.requests[1].headers.Authorization);
  assert.equal(h.requests[2].headers.Authorization, 'Basic ' + Buffer.from('a:b\nc').toString('base64'));
});

test('legacy cache metadata in-flight work partitions by password', async () => {
  const h = harness();
  setConnected(h);
  const firstState = { ...(h.storage.values.get(STATE)), password: 'first-secret', cache_generation: undefined };
  const secondState = { ...firstState, password: 'second-secret' };
  h.storage.values.set(STATE, firstState);
  const originalGet = h.storage.getItem.bind(h.storage);
  let legacyReadStarted;
  const started = new Promise(resolve => { legacyReadStarted = resolve; });
  let releaseLegacyRead;
  const gate = new Promise(resolve => { releaseLegacyRead = resolve; });
  let legacyReads = 0;
  h.storage.getItem = async key => {
    if (key === STATE && legacyReads < 2) return legacyReads++ === 0 ? firstState : secondState;
    if (key === 'opencode.plugin.cache.meta.v1') {
      legacyReads += 1;
      if (legacyReads === 2) {
        legacyReadStarted();
        await gate;
      }
    }
    return originalGet(key);
  };
  let activeReads = 0;
  const activeRoute = async () => {
    activeReads += 1;
    return response({ data: {} });
  };
  h.route('GET', '/api/session/active', activeRoute);
  h.route('GET', '/api/session/active', activeRoute);
  h.route('GET', '/api/session/active', activeRoute);
  const first = h.service.source({ category: 'opencode', item: 'active_session' });
  await started;
  h.storage.values.set(STATE, secondState);
  const second = h.service.source({ category: 'opencode', item: 'question' });
  await second;
  releaseLegacyRead();
  await first;
  assert.equal(activeReads, 3);
  assert.notEqual(h.requests[0].headers.Authorization, h.requests[1].headers.Authorization);
  assert.equal(h.requests[0].headers.Authorization, h.requests[2].headers.Authorization);
  assert.deepEqual(h.unexpected, []);
});

test('malformed secure snapshot cache falls back to fresh active scan without clearing settings', async () => {
  const h = harness();
  setConnected(h);
  h.storage.values.set(CACHE, '{bad json');
  h.route('GET', '/api/session/active', response({ data: {} }));
  assert.deepEqual((await active(h)).instances, []);
  const persisted = h.storage.values.get(STATE);
  assert.equal((typeof persisted === 'string' ? JSON.parse(persisted) : persisted).password, 'pässword');
  assert.deepEqual(h.unexpected, []);
});

test('legacy source load never writes credential state and cannot restore it after disconnect', async () => {
  const h = harness();
  setConnected(h, { cache_generation: undefined });
  const originalGet = h.storage.getItem.bind(h.storage);
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let delayFirstStateRead = true;
  h.storage.getItem = async key => {
    const value = await originalGet(key);
    if (key === STATE && delayFirstStateRead) {
      delayFirstStateRead = false;
      entered();
      await gate;
    }
    return value;
  };
  h.route('GET', '/api/session/active', response({ data: {} }));
  const pendingSource = active(h);
  await started;
  await h.service.config({ type: 'disconnect' });
  release();
  await assert.rejects(pendingSource, { code: 'AUTH_REQUIRED' });
  assert.equal(h.storage.values.has(STATE), false);
  assert.equal(h.storage.values.has(CACHE), false);
});

test('nonfinite expiry and oversized cache are ignored in favor of fresh source data', async t => {
  await t.test('nonfinite expiry', async () => {
    const h = harness();
    setConnected(h);
    h.storage.values.set(CACHE, { version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode', entries: {
      'active-map': { expires: Infinity, written: 1700000000000, value: { ids: [] } }
    } });
    h.route('GET', '/api/session/active', response({ data: {} }));
    assert.deepEqual((await active(h)).instances, []);
    assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 1);
  });
  await t.test('oversized serialized cache', async () => {
    const h = harness();
    setConnected(h);
    h.storage.values.set(CACHE, 'x'.repeat(262145));
    h.route('GET', '/api/session/active', response({ data: {} }));
    assert.deepEqual((await active(h)).instances, []);
    assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 1);
  });
  await t.test('cache storage unavailable', async () => {
    const h = harness();
    setConnected(h);
    const get = h.storage.getItem.bind(h.storage);
    h.storage.getItem = async key => {
      if (key === CACHE) throw new Error('storage unavailable');
      return get(key);
    };
    h.route('GET', '/api/session/active', response({ data: {} }));
    assert.deepEqual((await active(h)).instances, []);
    assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 1);
  });
});

test('reconnect and server-version change rotate cache generation', async () => {
  const h = harness();
  setConnected(h);
  h.storage.values.set(CACHE, { version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode', entries: {} });
  h.route('GET', '/api/info', response({ version: '2.2.2' }));
  await h.service.config({ type: 'connect', url: 'http://localhost:4096', username: 'opencode', password: 'new-password' });
  const rawAfterReconnect = h.storage.values.get(STATE);
  const afterReconnect = typeof rawAfterReconnect === 'string' ? JSON.parse(rawAfterReconnect) : rawAfterReconnect;
  assert.notEqual(afterReconnect.cache_generation, 'gen');
  assert.equal(h.storage.values.has(CACHE), false);

  const generation = afterReconnect.cache_generation;
  h.route('GET', '/api/info', response({ version: '2.3.0' }));
  await h.service.config({ type: 'test' });
  const rawAfterTest = h.storage.values.get(STATE);
  assert.notEqual((typeof rawAfterTest === 'string' ? JSON.parse(rawAfterTest) : rawAfterTest).cache_generation, generation);
  assert.equal(h.storage.values.has(CACHE), false);
});

test('late cache write after reconnect is rejected by persisted generation', async () => {
  const h = harness();
  setConnected(h);
  const originalSet = h.storage.setItem.bind(h.storage);
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let delayCacheWrite = true;
  h.storage.setItem = async (key, value) => {
    if (key === CACHE && delayCacheWrite) {
      delayCacheWrite = false;
      entered();
      await gate;
    }
    return originalSet(key, value);
  };
  h.route('GET', '/api/session/active', response({ data: {} }));
  const pendingSource = active(h);
  await started;
  h.route('GET', '/api/info', response({ version: '2.2.1' }));
  await h.service.config({ type: 'connect', url: 'http://localhost:4096', username: 'opencode', password: 'rotated' });
  h.route('GET', '/api/session/active', response({ data: {} }));
  release();
  await pendingSource;
  const rawLateCache = h.storage.values.get(CACHE);
  const lateCache = typeof rawLateCache === 'string' ? JSON.parse(rawLateCache) : rawLateCache;
  const rawFinalState = h.storage.values.get(STATE);
  const finalState = typeof rawFinalState === 'string' ? JSON.parse(rawFinalState) : rawFinalState;
  assert.equal(lateCache && lateCache.generation, finalState.cache_generation);

  h.route('GET', '/api/session/active', response({ data: {} }));
  await active(h);
  assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 2);
});

test('active-session metric properties match declared value shapes and omit unknown outcome', async () => {
  const h = harness();
  setConnected(h, { directory: '/workspace' });
  h.route('GET', '/api/session/active', response({ data: { ses_metrics: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_metrics', response({ data: session('ses_metrics', 'Metrics', {
    outcome: 'unknown', cost: 1.25, tokens: { input: 2, output: 3, reasoning: 4, cache: { read: 5, write: 6 } }
  }) }));
  h.route('GET', '/api/session/ses_metrics/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_metrics/form', response({ data: [] }));
  const result = await h.service.source({ category: 'opencode', item: 'active_session' });
  const props = result.instances[0].properties;
  assert.equal(props.outcome, undefined);
  assert.deepEqual(props.cost.numericValue, { value: 1.25, min: 0, unit: 'USD' });
  assert.equal(props.cost.shortText.text, '$1.25');
  for (const key of ['tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write']) {
    assert.deepEqual(Object.keys(props[key]), ['numericValue']);
    assert.deepEqual(props[key].numericValue, { value: { tokens_input: 2, tokens_output: 3, tokens_reasoning: 4, tokens_cache_read: 5, tokens_cache_write: 6 }[key], min: 0 });
  }
  assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 1);
});

test('shell exit property is numeric-only', async () => {
  const h = harness();
  setConnected(h, { selected: { session_id: 'ses_shell', title: 'Shell' } });
  h.route('GET', '/api/session/ses_shell', response({ data: session('ses_shell', 'Shell') }));
  h.route('GET', '/api/shell', response({ location: { directory: '/workspace' }, data: [{
    id: 'sh_metric', status: 'running', command: 'c'.repeat(5000), cwd: '/workspace', time: { started: 1699999999000 }, exit: 0
  }] }));
  const result = await h.service.source({ category: 'opencode', item: 'shell' });
  const props = result.instances[0].properties;
  assert.deepEqual(props.exit, { numericValue: { value: 0 } });
  assert.equal(props.command.longText.text.length, 4096);
  assert.equal(props.duration.numericValue.unit, 's');
});

test('nickname save refreshes configured chats and permission labels', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session/ses_nick', response({ data: session('ses_nick', 'Nick') }));
  const previous = global.Pebble;
  const refreshed = [];
  global.Pebble = { refreshSources: sources => refreshed.push(sources) };
  try { await h.service.config({ type: 'save_session', session_id: 'ses_nick', nickname: 'Pinned' }); }
  finally { if (previous === undefined) delete global.Pebble; else global.Pebble = previous; }
  assert.equal(refreshed.length, 1);
  assert.ok(refreshed[0].includes('agent/configured'));
  assert.ok(refreshed[0].includes('opencode/permission'));
  assert.ok(refreshed[0].includes('opencode/question'));
});

test('mode and selection refresh focus-dependent sources without global active scans', async t => {
  await t.test('mode', async () => {
    const h = harness();
    setConnected(h);
    const previous = global.Pebble;
    const refreshed = [];
    global.Pebble = { refreshSources: sources => refreshed.push(sources) };
    try { await h.service.config({ type: 'mode', mode: 'new_chat' }); }
    finally { if (previous === undefined) delete global.Pebble; else global.Pebble = previous; }
    assert.deepEqual(refreshed, [['agent/configured', 'opencode/reply', 'opencode/replies', 'opencode/chat_status', 'opencode/question', 'opencode/execution', 'opencode/queue', 'opencode/shell', 'opencode/command']]);
  });
  await t.test('select', async () => {
    const h = harness();
    setConnected(h);
    h.route('GET', '/api/session/ses_select', response({ data: session('ses_select', 'Selected') }));
    const previous = global.Pebble;
    const refreshed = [];
    global.Pebble = { refreshSources: sources => refreshed.push(sources) };
    try { await h.service.config({ type: 'select', session_id: 'ses_select' }); }
    finally { if (previous === undefined) delete global.Pebble; else global.Pebble = previous; }
    assert.deepEqual(refreshed, [['agent/configured', 'opencode/reply', 'opencode/replies', 'opencode/chat_status', 'opencode/question', 'opencode/execution', 'opencode/queue', 'opencode/shell', 'opencode/command']]);
  });
});

test('send target resolution bypasses cached title list and rejects newly ambiguous title', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session', response(page([session('ses_alpha', 'Alpha')])));
  await h.service.source({ category: 'agent', item: 'chats' });
  h.route('GET', '/api/session', response(page([session('ses_alpha', 'Alpha'), session('ses_alphabet', 'Alpha extra')])));
  await assert.rejects(h.service.action({ action: 'send_to_agent', args: { message: 'hello', chat_id: 'Alpha' } }), error => error.code === 'INVALID_ARGS' && /ambiguous/i.test(error.message));
  assert.equal(h.requests.filter(req => req.path === '/api/session').length, 2);
  assert.equal(h.requests.some(req => req.method === 'POST'), false);
});

test('completed readable reply cache reuses exact session.updated snapshot after service recreation', async () => {
  const h = harness();
  setConnected(h, { selected: { session_id: 'ses_reply', title: 'Reply' } });
  const svc = () => createService({ storage: h.storage, fetch: async (url, options) => {
    const parsed = new URL(url);
    const req = { path: parsed.pathname, method: options.method || 'GET', search: parsed.searchParams };
    h.requests.push(req);
    const index = h.routes.findIndex(route => route.method === req.method && route.match(req));
    if (index < 0) { h.unexpected.push(`Unexpected request: ${req.method} ${parsed.pathname}${parsed.search}`); throw new Error('unexpected'); }
    const [route] = h.routes.splice(index, 1);
    return typeof route.result === 'function' ? route.result(req) : route.result;
  }, now: () => 1700000000000 });
  const message = { id: 'msg_done', type: 'assistant', time: { created: 900, completed: 1000 }, native: { private: 'native secret' }, content: [
    { type: 'reasoning', text: 'private reasoning' }, { type: 'tool', state: { output: 'private tool output' } }, { type: 'text', text: 'Done' }
  ] };
  const addSession = () => h.route('GET', '/api/session/ses_reply', response({ data: session('ses_reply', 'Reply', { time: { created: 1, updated: 1005 } }) }));
  addSession();
  h.route('GET', req => req.path === '/api/session/ses_reply/message', req => response({ data: [message], cursor: { next: null } }));
  assert.equal((await h.service.source({ category: 'opencode', item: 'reply' })).instances[0].properties.text.longText.text, 'Done');
  addSession();
  h.route('GET', '/api/session/active', response({ data: {} }));
  assert.equal((await svc().source({ category: 'opencode', item: 'reply' })).instances[0].properties.text.longText.text, 'Done');
  assert.equal(h.requests.filter(req => req.path === '/api/session/ses_reply/message').length, 1);
  const serializedCache = JSON.stringify(h.storage.values.get(CACHE));
  for (const secret of ['password', 'native secret', 'private reasoning', 'private tool output']) assert.equal(serializedCache.includes(secret), false);
});

test('completed reply cache expires after sixty seconds', async () => {
  const h = harness();
  setConnected(h, { selected: { session_id: 'ses_expire', title: 'Expiry' } });
  const addSession = () => h.route('GET', '/api/session/ses_expire', response({ data: session('ses_expire', 'Expiry', { time: { created: 1, updated: 1000 } }) }));
  const addMessage = () => h.route('GET', '/api/session/ses_expire/message', response({ data: [
    { id: 'msg_expire', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'stable' }] }
  ], cursor: { next: null } }));
  addSession(); addMessage();
  await h.service.source({ category: 'opencode', item: 'reply' });
  h.setNow(1700000060001);
  addSession(); addMessage();
  await h.service.source({ category: 'opencode', item: 'reply' });
  assert.equal(h.requests.filter(req => req.path === '/api/session/ses_expire/message').length, 2);
});

test('mark-chat-read message lookup stays separate from source history coalescing', async () => {
  const h = harness();
  setConnected(h, { selected: { session_id: 'ses_mark', title: 'Mark' } });
  const sessionReply = () => response({ data: session('ses_mark', 'Mark', { time: { created: 1, updated: 1005 } }) });
  h.route('GET', '/api/session/ses_mark', async () => {
    await new Promise(resolve => setImmediate(resolve));
    return sessionReply();
  });
  h.route('GET', '/api/session/ses_mark', sessionReply);
  const message = () => response({ data: [{
    id: 'msg_mark', type: 'assistant', time: { created: 900, completed: 1000 },
    content: [{ type: 'text', text: 'latest' }]
  }], cursor: { next: null } });
  h.route('GET', req => req.path === '/api/session/ses_mark/message', async () => {
    await new Promise(resolve => setImmediate(resolve));
    return message();
  });
  h.route('GET', req => req.path === '/api/session/ses_mark/message', message);
  const [sourceResult, actionResult] = await Promise.all([
    h.service.source({ category: 'opencode', item: 'reply' }),
    h.service.action({ action: 'mark_chat_read', args: { session_id: 'ses_mark' } })
  ]);
  assert.equal(sourceResult.instances[0].properties.text.longText.text, 'latest');
  assert.match(actionResult.text, /marked read/);
  assert.equal(h.requests.filter(req => req.path === '/api/session/ses_mark/message').length, 2);
});

test('twenty completed reply cache hits share one active-map read and fit bounded cache', async () => {
  const h = harness();
  const ids = Array.from({ length: 20 }, (_, index) => `ses_cache${index}`);
  const rows = ids.map(id => session(id, id, { time: { created: 1, updated: 1005 } }));
  setConnected(h, { reply_count: 20, selected: { session_id: ids[0], title: ids[0] } });
  h.route('GET', '/api/session', response(page(rows)));
  ids.forEach((id, index) => h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: `msg_cache${index}`, type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: `reply ${index}` }] }], cursor: { next: null }
  })));
  await h.service.source({ category: 'opencode', item: 'replies' });
  const cachedRaw = h.storage.values.get(CACHE);
  const cached = typeof cachedRaw === 'string' ? JSON.parse(cachedRaw) : cachedRaw;
  assert.equal(Object.keys(cached.entries).filter(key => key.startsWith('reply:')).length, 20);

  const nextService = createService({ storage: h.storage, fetch: async (url, options) => {
    const parsed = new URL(url);
    const req = { path: parsed.pathname, method: options.method || 'GET', search: parsed.searchParams };
    h.requests.push(req);
    const index = h.routes.findIndex(route => route.method === req.method && route.match(req));
    if (index < 0) { h.unexpected.push(`Unexpected request: ${req.method} ${parsed.pathname}${parsed.search}`); throw new Error('unexpected'); }
    const [route] = h.routes.splice(index, 1);
    return typeof route.result === 'function' ? route.result(req) : route.result;
  }, now: () => 1700000000000 });
  h.route('GET', '/api/session/active', response({ data: {} }));
  const result = await nextService.source({ category: 'opencode', item: 'replies' });
  assert.equal(result.instances.length, 20);
  assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 1);
  assert.equal(h.requests.filter(req => req.path.includes('/message')).length, 20);
  assert.ok(Buffer.byteLength(String(h.storage.values.get(CACHE)), 'utf8') <= 262144);
});

test('an unavailable active map is checked once per scan and never authorizes cached replies', async () => {
  const h = harness();
  const ids = Array.from({ length: 20 }, (_, i) => `ses_fail${i}`);
  const { cache } = await populateWarmReplies(h, ids);
  delete cache.entries['active-map'];
  writeCache(h, cache);
  h.requests.length = 0;
  h.route('GET', '/api/session/active', response({}, 503));
  addFreshReplyRoutes(h, ids);
  const result = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.deepEqual(result.instances.map(row => row.properties.text.longText.text), ids.map((_, i) => `fresh ${i}`));
  assert.equal(h.requests.length, 21);
  h.route('GET', '/api/session/active', response({ data: {} }));
  await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(h.requests.length, 22);
  assert.deepEqual(h.unexpected, []);
});

test('ambiguous title preflight stops on the first page without writing snapshots', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session', response(page([session('ses_a', 'Work A'), session('ses_b', 'Work B')], 'more')));
  await assert.rejects(h.service.action({ action: 'send_to_agent', args: { chat_id: 'Work', message: 'hello' } }),
    { code: 'INVALID_ARGS', message: 'Chat title is ambiguous.' });
  assert.equal(h.requests.length, 1);
  assert.equal(h.storage.values.has(CACHE), false);
});

test('warm completed reply cache reads one generation-checked envelope and never writes', async () => {
  const h = harness();
  const ids = Array.from({ length: 20 }, (_, index) => `ses_warm${index}`);
  await populateWarmReplies(h, ids);
  const reads = countStorageReads(h);
  let writes = 0;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE) writes += 1;
    return originalSet(key, value);
  };
  const requestsBefore = h.requests.length;

  const first = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(first.instances.length, 20);
  assert.deepEqual(h.unexpected, []);
  assert.equal(reads.cache, 1);
  // Phase 2 baseline was 42 STATE reads for 20 warm replies: one generation
  // check per reply lookup plus one per active-map lookup. One request-scoped
  // envelope and one final fence keep this fixed and independent of the count.
  assert.equal(reads.state, 3);
  assert.equal(writes, 0);
  assert.equal(h.requests.length, requestsBefore);

  reads.cache = 0;
  reads.state = 0;
  writes = 0;
  const second = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(second.instances.length, 20);
  assert.equal(reads.cache, 1);
  assert.equal(reads.state, 3);
  assert.equal(writes, 0);
  assert.equal(h.requests.length, requestsBefore);
});

test('replies source batches ten new reply snapshots into one cache commit', async () => {
  const h = harness();
  const ids = Array.from({ length: 10 }, (_, index) => `ses_batch${index}`);
  await populateWarmReplies(h, ids);
  const cache = readCache(h);
  Object.keys(cache.entries).forEach(key => { if (key.startsWith('reply:')) delete cache.entries[key]; });
  cache.entries['active-map'] = { expires: 1700000060000, written: 1700000000000, value: { ids: [] } };
  writeCache(h, cache);
  ids.forEach((id, index) => h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: `msg_batch${index}`, type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: `batch ${index}` }] }],
    cursor: { next: null }
  })));

  let writes = 0;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE) writes += 1;
    return originalSet(key, value);
  };
  const result = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(result.instances.length, 10);
  assert.equal(writes, 1);
  assert.equal(Object.keys(readCache(h).entries).filter(key => key.startsWith('reply:')).length, 10);
  assert.deepEqual(h.unexpected, []);
});

test('newer source batch wins when older batch waits behind a cache commit', { timeout: 5000 }, async () => {
  const h = harness();
  const id = 'ses_order';
  await populateWarmReplies(h, [id]);
  const cache = readCache(h);
  delete cache.entries['reply:' + id];
  cache.entries['active-map'] = { expires: 1700000060000, written: 1700000000000, value: { ids: [] } };
  writeCache(h, cache);

  const originalSet = h.storage.setItem.bind(h.storage);
  let entered;
  const writeStarted = new Promise(resolve => { entered = resolve; });
  let release;
  const writeGate = new Promise(resolve => { release = resolve; });
  let block = true;
  h.storage.setItem = async (key, value) => {
    if (key === CACHE && block) {
      block = false;
      entered();
      await writeGate;
    }
    return originalSet(key, value);
  };
  h.route('GET', '/api/session/active', response({ data: {} }));
  const blocker = h.service.source({ category: 'opencode', item: 'active_session' });
  await writeStarted;

  let firstFetched;
  const firstDone = new Promise(resolve => { firstFetched = resolve; });
  let secondFetched;
  const secondDone = new Promise(resolve => { secondFetched = resolve; });
  let messageRequest = 0;
  const replyRoute = async () => {
    messageRequest += 1;
    if (messageRequest === 1) firstFetched();
    else secondFetched();
    return response({ data: [{
      id: messageRequest === 1 ? 'msg_old' : 'msg_new', type: 'assistant',
      time: { created: 900, completed: 1000 },
      content: [{ type: 'text', text: messageRequest === 1 ? 'older' : 'newer' }]
    }], cursor: { next: null } });
  };
  h.route('GET', req => req.path === `/api/session/${id}/message`, replyRoute);
  h.route('GET', req => req.path === `/api/session/${id}/message`, replyRoute);
  const older = h.service.source({ category: 'opencode', item: 'replies' });
  await firstDone;
  await new Promise(resolve => setImmediate(resolve));
  const newer = h.service.source({ category: 'opencode', item: 'replies' });
  await secondDone;
  release();
  await Promise.all([blocker, older, newer]);
  assert.equal(readCache(h).entries['reply:' + id].value.text, 'newer');
});

test('new direct reply commit beats older batch that finishes later', async () => {
  const h = harness();
  const ids = ['ses_ordera', 'ses_orderb'];
  await populateWarmReplies(h, ids);
  setConnected(h, { selected: { session_id: ids[0], title: ids[0] }, reply_count: 2 });
  const cache = readCache(h);
  ids.forEach(id => { delete cache.entries['reply:' + id]; });
  cache.entries['active-map'] = { expires: 1700000060000, written: 1700000000000, value: { ids: [] } };
  writeCache(h, cache);
  h.route('GET', `/api/session/${ids[0]}`, response({ data: session(ids[0], ids[0], { time: { created: 1, updated: 1005 } }) }));

  let firstReady;
  const firstReadyPromise = new Promise(resolve => { firstReady = resolve; });
  let secondStarted;
  const secondStartedPromise = new Promise(resolve => { secondStarted = resolve; });
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const oldMessage = response({ data: [{
    id: 'msg_order_old', type: 'assistant', time: { created: 900, completed: 1000 },
    content: [{ type: 'text', text: 'older batch' }]
  }], cursor: { next: null } });
  const newMessage = response({ data: [{
    id: 'msg_order_new', type: 'assistant', time: { created: 900, completed: 1001 },
    content: [{ type: 'text', text: 'new direct' }]
  }], cursor: { next: null } });
  h.route('GET', req => req.path === `/api/session/${ids[0]}/message`, async () => {
    firstReady();
    return oldMessage;
  });
  h.route('GET', req => req.path === `/api/session/${ids[0]}/message`, newMessage);
  h.route('GET', req => req.path === `/api/session/${ids[1]}/message`, async () => {
    secondStarted();
    await secondGate;
    return oldMessage;
  });

  const olderBatch = h.service.source({ category: 'opencode', item: 'replies' });
  await Promise.all([firstReadyPromise, secondStartedPromise]);
  await new Promise(resolve => setImmediate(resolve));
  const newerDirect = h.service.source({ category: 'opencode', item: 'reply' });
  const directResult = await newerDirect;
  assert.equal(directResult.instances[0].properties.text.longText.text, 'new direct');
  releaseSecond();
  await olderBatch;
  assert.equal(readCache(h).entries['reply:' + ids[0]].value.text, 'new direct');
});

test('concurrent warm source calls keep isolated request cache contexts', async () => {
  const h = harness();
  const ids = Array.from({ length: 20 }, (_, index) => `ses_parallel${index}`);
  await populateWarmReplies(h, ids);
  const reads = countCacheReads(h);

  const [left, right] = await Promise.all([
    h.service.source({ category: 'opencode', item: 'replies' }),
    h.service.source({ category: 'opencode', item: 'replies' })
  ]);
  assert.equal(left.instances.length, 20);
  assert.equal(right.instances.length, 20);
  assert.deepEqual(h.unexpected, []);
  assert.equal(reads.count, 2);
});

test('cache writes merge persisted entries written by a concurrent request', async () => {
  const h = harness();
  setConnected(h, { mode: 'new_chat', selected: null, lastSessionID: 'ses_merge', reply_count: 1 });
  writeCache(h, {
    version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode',
    entries: {
      'sessions:first': { expires: 1700000060000, written: 1700000000000, value: page([session('ses_merge', 'Merge', { time: { created: 1, updated: 1005 } })]) },
      'active-map': { expires: 1700000060000, written: 1700000000000, value: { ids: [] } }
    }
  });
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let gated = false;
  h.route('GET', req => req.path === '/api/session/ses_merge/message', async () => {
    if (!gated) { gated = true; entered(); await gate; }
    return response({ data: [{ id: 'msg_merge', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'merged reply' }] }], cursor: { next: null } });
  });

  const pending = h.service.source({ category: 'opencode', item: 'replies' });
  await started;
  h.setNow(1700000001000);
  h.route('GET', '/api/session/active', response({ data: {} }));
  await h.service.source({ category: 'opencode', item: 'active_session' });
  release();

  const result = await pending;
  assert.equal(result.instances[0].properties.text.longText.text, 'merged reply');
  const cache = readCache(h);
  assert.ok(cache.entries.active, 'concurrent active snapshot entry was dropped');
  assert.ok(cache.entries['reply:ses_merge'], 'reply entry missing after merge');
});

test('generation rotation or disconnect during a request drops the memoized envelope', async t => {
  for (const mode of ['rotate', 'disconnect']) {
    await t.test(mode, async () => {
      const h = harness();
      const ids = Array.from({ length: 20 }, (_, index) => `ses_${mode}${index}`);
      const { rows } = await populateWarmReplies(h, ids);
      const messagesBefore = h.requests.filter(req => req.path.endsWith('/message')).length;
      addFreshReplyRoutes(h, ids);
      addActiveRoutes(h);
      h.route('GET', '/api/session', response(page(rows)));

      const original = h.storage.getItem.bind(h.storage);
      let mutated = false;
      h.storage.getItem = async key => {
        const value = await original(key);
        if (key === CACHE && !mutated) {
          mutated = true;
          if (mode === 'rotate') {
            const state = h.storage.values.get(STATE);
            h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
          } else {
            h.storage.values.delete(STATE);
          }
        }
        return value;
      };

      const sourceCall = h.service.source({ category: 'opencode', item: 'replies' });
      if (mode === 'rotate') {
        const result = await sourceCall;
        assert.equal(result.instances.length, 20);
        assert.deepEqual(result.instances.map(instance => instance.properties.text.longText.text), ids.map((_, index) => `fresh ${index}`));
        assert.equal(h.requests.filter(req => req.path.endsWith('/message')).length - messagesBefore, 20);
        assert.equal(readCache(h).generation, 'gen-rotated');
        const state = h.storage.values.get(STATE);
        assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-rotated');
      } else {
        await assert.rejects(sourceCall, error => error.code === 'AUTH_REQUIRED');
        assert.equal(h.storage.values.has(STATE), false);
      }
    });
  }
});

test('generation rotation or disconnect during a direct reply cache read drops the entry', async t => {
  for (const mode of ['rotate', 'disconnect']) {
    await t.test('direct reply ' + mode, async () => {
      const h = harness();
      const id = `ses_direct_${mode}`;
      await populateWarmReplies(h, [id]);
      h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
      h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
      h.route('GET', req => req.path === `/api/session/${id}/message`, response({
        data: [{ id: 'msg_direct_fresh', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'fresh direct' }] }],
        cursor: { next: null }
      }));
      h.route('GET', '/api/session/active', response({ data: {} }));

      const original = h.storage.getItem.bind(h.storage);
      let mutated = false;
      h.storage.getItem = async key => {
        const value = await original(key);
        if (key === CACHE && !mutated) {
          mutated = true;
          if (mode === 'rotate') {
            const state = h.storage.values.get(STATE);
            h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
          } else {
            h.storage.values.delete(STATE);
          }
        }
        return value;
      };

      if (mode === 'rotate') {
        const result = await h.service.source({ category: 'opencode', item: 'reply' });
        assert.equal(result.instances[0].properties.text.longText.text, 'fresh direct');
        assert.deepEqual(h.unexpected, []);
        assert.equal(readCache(h).generation, 'gen-rotated');
        const state = h.storage.values.get(STATE);
        assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-rotated');
      } else {
        await assert.rejects(h.service.source({ category: 'opencode', item: 'reply' }), error => error.code === 'AUTH_REQUIRED');
        assert.equal(h.storage.values.has(STATE), false);
      }
    });

    await t.test('active snapshot ' + mode, async () => {
      const h = harness();
      setConnected(h);
      h.route('GET', '/api/session/active', response({ data: { ses_active_old: { type: 'running' } } }));
      h.route('GET', '/api/session/ses_active_old', response({ data: session('ses_active_old', 'Old') }));
      h.route('GET', '/api/session/ses_active_old/permission', response({ data: [] }));
      h.route('GET', '/api/session/ses_active_old/form', response({ data: [] }));
      await active(h);

      h.route('GET', '/api/session/active', response({ data: { ses_active_new: { type: 'running' } } }));
      h.route('GET', '/api/session/ses_active_new', response({ data: session('ses_active_new', 'New') }));
      h.route('GET', '/api/session/ses_active_new/permission', response({ data: [] }));
      h.route('GET', '/api/session/ses_active_new/form', response({ data: [] }));

      const original = h.storage.getItem.bind(h.storage);
      let mutated = false;
      h.storage.getItem = async key => {
        const value = await original(key);
        if (key === CACHE && !mutated) {
          mutated = true;
          if (mode === 'rotate') {
            const state = h.storage.values.get(STATE);
            h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
          } else {
            h.storage.values.delete(STATE);
          }
        }
        return value;
      };

      if (mode === 'rotate') {
        const result = await active(h);
        assert.deepEqual(result.instances.map(instance => instance.instanceId), ['ses_active_new']);
        assert.deepEqual(h.unexpected, []);
        assert.equal(readCache(h).generation, 'gen-rotated');
      } else {
        await assert.rejects(active(h), error => error.code === 'AUTH_REQUIRED');
        assert.equal(h.storage.values.has(STATE), false);
      }
    });
  }
});

test('rotation during a cache write await is fenced before returning cached reply data', async () => {
  const h = harness();
  const id = 'ses_fence';
  await populateWarmReplies(h, [id]);
  const cache = readCache(h);
  delete cache.entries['active-map'];
  writeCache(h, cache);

  h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
  h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_fence_fresh', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'fresh after fence' }] }],
    cursor: { next: null }
  }));
  h.route('GET', '/api/session/active', response({ data: {} }));

  let rotated = false;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE && !rotated) {
      rotated = true;
      const state = h.storage.values.get(STATE);
      h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
    }
    return originalSet(key, value);
  };

  const result = await h.service.source({ category: 'opencode', item: 'reply' });
  assert.equal(rotated, true);
  assert.equal(result.instances[0].properties.text.longText.text, 'fresh after fence');
  assert.deepEqual(h.unexpected, []);
  const state = h.storage.values.get(STATE);
  assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-rotated');
  assert.equal(readCache(h).generation, 'gen-rotated');
});

test('cached reply notification is fenced when the connection generation rotates', async () => {
  const notifications = [];
  const h = harness({ showNotification: notification => notifications.push(notification) });
  const id = 'ses_alert';
  const alertsKey = 'opencode.plugin.reply-alerts.v1';
  setConnected(h, { reply_alerts: true, reply_count: 1, selected: { session_id: id, title: id } });

  h.route('GET', '/api/session', response(page([session(id, id, { time: { created: 1, updated: 1700000001000 } })])));
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_known', type: 'assistant', time: { created: 900, completed: 1700000001000 }, content: [{ type: 'text', text: 'known baseline' }] }],
    cursor: { next: null }
  }));
  await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(notifications.length, 0);

  const cache = readCache(h);
  cache.entries['sessions:first'].value.data[0].time.updated = 1700000059000;
  cache.entries['reply:' + id].value = {
    id: 'msg_cached', text: 'cached alert', created: 900, completed: 1700000059000,
    updated: 1700000059000, finish: 'stop', failed: false
  };
  writeCache(h, cache);

  h.route('GET', '/api/session', response(page([session(id, id, { time: { created: 1, updated: 1700000059000 } })])));
  h.route('GET', '/api/session/active', response({ data: {} }));
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_known', type: 'assistant', time: { created: 900, completed: 1700000001000 }, content: [{ type: 'text', text: 'known baseline' }] }],
    cursor: { next: null }
  }));

  let rotated = false;
  const original = h.storage.getItem.bind(h.storage);
  h.storage.getItem = async key => {
    const value = await original(key);
    if (key === alertsKey && !rotated) {
      rotated = true;
      const state = h.storage.values.get(STATE);
      h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
    }
    return value;
  };

  const result = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(rotated, true);
  assert.equal(notifications.length, 0, 'posted a notification from a rotated cache generation');
  assert.equal(result.instances[0].properties.text.longText.text, 'known baseline');
  assert.deepEqual(h.unexpected, []);
  const state = h.storage.values.get(STATE);
  assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-rotated');
  assert.equal(readCache(h).generation, 'gen-rotated');
});

test('rotation during the cache write merge cannot clobber a newer generation cache', async () => {
  const h = harness();
  setConnected(h);
  writeCache(h, {
    version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode', entries: {}
  });
  const newerCache = {
    version: 1, generation: 'gen-rotated', url: 'http://localhost:4096', username: 'opencode',
    entries: {
      'sessions:other': { expires: 1700000060000, written: 1700000000000, value: page([]) }
    }
  };
  h.route('GET', '/api/session/active', response({ data: {} }));
  h.route('GET', '/api/session/active', response({ data: {} }));

  let cacheReads = 0;
  let rotated = false;
  const originalGet = h.storage.getItem.bind(h.storage);
  h.storage.getItem = async key => {
    const value = await originalGet(key);
    if (key === CACHE) {
      cacheReads += 1;
      if (cacheReads === 2 && !rotated) {
        rotated = true;
        const state = h.storage.values.get(STATE);
        h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
        writeCache(h, newerCache);
      }
    }
    return value;
  };

  const result = await active(h);
  assert.deepEqual(result.instances, []);
  assert.equal(rotated, true);
  const cache = readCache(h);
  assert.equal(cache.generation, 'gen-rotated');
  assert.ok(cache.entries['sessions:other'], 'newer generation cache was clobbered by an old write');
  assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 2);
});

test('foreign page cache older than the request is replaced by a newer observation', async () => {
  const h = harness();
  setConnected(h);
  const foreign = {
    version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode',
    entries: {
      'sessions:first': { expires: 1700000060000, written: 1700000000000, value: page([session('ses_old_page', 'Old page')]) }
    }
  };
  h.route('GET', '/api/session', () => {
    // Another runtime commits its older observation after our cache miss.
    writeCache(h, foreign);
    return response(page([session('ses_new_a', 'Alpha'), session('ses_new_b', 'Alphabet')]));
  });

  const service = recreatedService(h, 1700000001000);
  await service.source({ category: 'agent', item: 'chats' });
  assert.equal(h.requests.some(req => req.method === 'POST'), false);
  const cache = readCache(h);
  assert.deepEqual(cache.entries['sessions:first'].value.data.map(item => item.id), ['ses_new_a', 'ses_new_b']);
  assert.equal(cache.entries['sessions:first'].written, 1700000001000);
});

test('foreign active pair older than the request is replaced together', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session/active', response({ data: { ses_active_old: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_active_old', response({ data: session('ses_active_old', 'Old') }));
  h.route('GET', '/api/session/ses_active_old/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_active_old/form', response({ data: [] }));
  await active(h);

  const oldCache = readCache(h);
  oldCache.entries.active.value = { sessions: [] };
  writeCache(h, oldCache);

  h.route('GET', '/api/session/active', response({ data: { ses_active_new: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_active_new', response({ data: session('ses_active_new', 'New') }));
  h.route('GET', '/api/session/ses_active_new/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_active_new/form', response({ data: [] }));

  const service = recreatedService(h, 1700000001000);
  const result = await service.source({ category: 'opencode', item: 'active_session' });
  assert.deepEqual(result.instances.map(instance => instance.instanceId), ['ses_active_new']);
  const cache = readCache(h);
  assert.deepEqual(cache.entries['active-map'].value.ids, ['ses_active_new']);
  assert.equal(cache.entries.active.written, 1700000001000);
  assert.equal(cache.entries['active-map'].written, 1700000001000);
  assert.equal(cache.entries.active.expires, cache.entries['active-map'].expires);
});

test('post-source retry does not double-post a cached reply notification', async () => {
  const notifications = [];
  const h = harness({ showNotification: notification => notifications.push(notification) });
  const id = 'ses_alert_retry';
  const alertsKey = 'opencode.plugin.reply-alerts.v1';
  setConnected(h, { reply_alerts: true, reply_count: 1, selected: { session_id: id, title: id } });

  h.route('GET', '/api/session', response(page([session(id, id, { time: { created: 1, updated: 1700000001000 } })])));
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_known', type: 'assistant', time: { created: 900, completed: 1700000001000 }, content: [{ type: 'text', text: 'known baseline' }] }],
    cursor: { next: null }
  }));
  await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(notifications.length, 0);

  const cache = readCache(h);
  cache.entries['sessions:first'].value.data[0].time.updated = 1700000059000;
  cache.entries['reply:' + id].value = {
    id: 'msg_cached', text: 'cached alert', created: 900, completed: 1700000059000,
    updated: 1700000059000, finish: 'stop', failed: false
  };
  writeCache(h, cache);

  h.route('GET', '/api/session', response(page([session(id, id, { time: { created: 1, updated: 1700000059000 } })])));
  h.route('GET', '/api/session/active', response({ data: {} }));
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_known', type: 'assistant', time: { created: 900, completed: 1700000001000 }, content: [{ type: 'text', text: 'known baseline' }] }],
    cursor: { next: null }
  }));

  let rotated = false;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === alertsKey && !rotated) {
      rotated = true;
      const state = h.storage.values.get(STATE);
      h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
    }
    return originalSet(key, value);
  };

  const result = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(rotated, true);
  assert.equal(notifications.length, 1, 'post-source retry posted the same cached reply again');
  assert.equal(result.instances[0].properties.text.longText.text, 'known baseline');
  assert.equal(readCache(h).generation, 'gen-rotated');
});

test('cache miss rotation fences before any old endpoint request', async t => {
  for (const mode of ['null envelope', 'foreign generation envelope']) {
    await t.test(mode, async () => {
      const h = harness();
      const oldState = {
        url: 'http://old.example:4096', username: 'old-user', password: 'old-pass', version: '2.2.1',
        mode: 'default_chat', directory: '/workspace', selected: null, lastSessionID: null,
        nicknames: {}, cache_generation: 'gen'
      };
      h.storage.values.set(STATE, oldState);
      if (mode === 'foreign generation envelope') {
        writeCache(h, {
          version: 1, generation: 'foreign-gen', url: oldState.url, username: oldState.username, entries: {}
        });
      }

      let oldGets = 0;
      let newGets = 0;
      h.route('GET', req => req.url.startsWith('http://old.example:4096/') && req.path === '/api/session/active', () => {
        oldGets += 1;
        return response({ data: {} });
      });
      h.route('GET', req => req.url.startsWith('http://new.example:4096/') && req.path === '/api/session/active', () => {
        newGets += 1;
        return response({ data: {} });
      });

      let rotated = false;
      const originalGet = h.storage.getItem.bind(h.storage);
      h.storage.getItem = async key => {
        const value = await originalGet(key);
        if (key === CACHE && !rotated) {
          rotated = true;
          h.storage.values.set(STATE, {
            ...oldState, url: 'http://new.example:4096', username: 'new-user', password: 'new-pass', cache_generation: 'gen-new'
          });
        }
        return value;
      };

      const result = await active(h);
      assert.deepEqual(result.instances, []);
      assert.equal(rotated, true);
      assert.equal(oldGets, 0, 'old endpoint was requested after the rotation was observable');
      assert.equal(newGets, 1);
      assert.deepEqual(h.unexpected, []);
    });
  }
});

test('config list does not expose CACHE_STALE on a generation race', async () => {
  const h = harness();
  setConnected(h);
  let rotated = false;
  const originalGet = h.storage.getItem.bind(h.storage);
  h.storage.getItem = async key => {
    const value = await originalGet(key);
    if (key === CACHE && !rotated) {
      rotated = true;
      const state = h.storage.values.get(STATE);
      h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
    }
    return value;
  };
  h.route('GET', '/api/session', response(page([session('ses_list_fresh', 'Fresh list')])));

  const result = await h.service.config({ type: 'list' });
  assert.equal(rotated, true);
  assert.deepEqual(result.sessions.map(entry => entry.session_id), ['ses_list_fresh']);
  assert.equal(result.next_cursor, null);
  assert.equal(h.requests.filter(req => req.path === '/api/session').length, 1);
});

test('config list preserves live errors after a cache generation race', async () => {
  const h = harness();
  setConnected(h);
  let rotated = false;
  const originalGet = h.storage.getItem.bind(h.storage);
  h.storage.getItem = async key => {
    const value = await originalGet(key);
    if (key === CACHE && !rotated) {
      rotated = true;
      const state = h.storage.values.get(STATE);
      h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
    }
    return value;
  };
  h.route('GET', '/api/session', response({ error: 'server failed' }, 500));

  await assert.rejects(
    h.service.config({ type: 'list' }),
    error => error.code === 'PLUGIN_UNAVAILABLE' && error.code !== 'CACHE_STALE'
  );
  assert.equal(rotated, true);
});

test('config list fences initial live page rotation and disconnect', async t => {
  await t.test('rotation retries once to the fresh page', async () => {
    const h = harness();
    setConnected(h);
    h.route('GET', '/api/session', () => {
      const state = h.storage.values.get(STATE);
      h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
      return response(page([session('ses_old_list', 'Old list')]));
    });
    h.route('GET', '/api/session', response(page([session('ses_fresh_list', 'Fresh list')])));

    const result = await h.service.config({ type: 'list' });
    assert.deepEqual(result.sessions.map(entry => entry.session_id), ['ses_fresh_list']);
    assert.equal(h.requests.filter(req => req.path === '/api/session').length, 2);
    const state = h.storage.values.get(STATE);
    assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-rotated');
  });

  await t.test('disconnect rejects instead of returning an empty page', async () => {
    const h = harness();
    setConnected(h);
    h.route('GET', '/api/session', () => {
      h.storage.values.delete(STATE);
      return response(page([]));
    });

    await assert.rejects(h.service.config({ type: 'list' }), error => error.code === 'AUTH_REQUIRED');
    assert.equal(h.storage.values.has(STATE), false);
  });
});

test('config list fences its one live retry', async t => {
  for (const mode of ['rotation', 'disconnect']) {
    await t.test(mode, async () => {
      const h = harness();
      setConnected(h);
      let rotated = false;
      const originalGet = h.storage.getItem.bind(h.storage);
      h.storage.getItem = async key => {
        const value = await originalGet(key);
        if (key === CACHE && !rotated) {
          rotated = true;
          const state = h.storage.values.get(STATE);
          h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
        }
        return value;
      };
      h.route('GET', '/api/session', () => {
        if (mode === 'disconnect') {
          h.storage.values.delete(STATE);
          return response(page([]));
        }
        const state = h.storage.values.get(STATE);
        h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-second' });
        return response(page([session('ses_retry_list', 'Retry list')]));
      });

      await assert.rejects(
        h.service.config({ type: 'list' }),
        error => mode === 'disconnect' ? error.code === 'AUTH_REQUIRED' : error.code === 'PLUGIN_UNAVAILABLE' && error.code !== 'CACHE_STALE'
      );
      assert.equal(rotated, true);
      assert.equal(h.requests.filter(req => req.path === '/api/session').length, 1);
      if (mode === 'disconnect') assert.equal(h.storage.values.has(STATE), false);
    });
  }
});

test('config list rejects a cursor after a live page rotation', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session', () => {
    const state = h.storage.values.get(STATE);
    h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
    return response(page([session('ses_cursor_old', 'Old cursor page')], 'opaque-cursor'));
  });

  await assert.rejects(
    h.service.config({ type: 'list', cursor: 'opaque-cursor' }),
    error => error.code === 'PLUGIN_UNAVAILABLE' && error.code !== 'CACHE_STALE'
  );
  assert.equal(h.requests.filter(req => req.path === '/api/session').length, 1);
});

test('config list keeps legacy no-generation fallback functional', async () => {
  const h = harness();
  h.storage.values.set(STATE, {
    url: 'http://localhost:4096', username: 'opencode', password: 'pässword', version: '2.2.1',
    mode: 'default_chat', directory: '/workspace', selected: null, lastSessionID: null, nicknames: {}
  });
  h.route('GET', '/api/session', response(page([session('ses_legacy_list', 'Legacy list')])));

  const result = await h.service.config({ type: 'list' });
  assert.deepEqual(result.sessions.map(entry => entry.session_id), ['ses_legacy_list']);
  assert.equal(result.next_cursor, null);
});

test('config list treats a newly persisted generation as a legacy rotation', async () => {
  const h = harness();
  h.storage.values.set(STATE, {
    url: 'http://localhost:4096', username: 'opencode', password: 'pässword', version: '2.2.1',
    mode: 'default_chat', directory: '/workspace', selected: null, lastSessionID: null, nicknames: {}
  });
  h.route('GET', '/api/session', () => {
    const state = h.storage.values.get(STATE);
    h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-new' });
    return response(page([session('ses_legacy_old', 'Legacy old')]));
  });
  h.route('GET', '/api/session', response(page([session('ses_legacy_fresh', 'Legacy fresh')])));

  const result = await h.service.config({ type: 'list' });
  assert.deepEqual(result.sessions.map(entry => entry.session_id), ['ses_legacy_fresh']);
  assert.equal(h.requests.filter(req => req.path === '/api/session').length, 2);
  const state = h.storage.values.get(STATE);
  assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-new');
});

test('generation-less notification fallback still alerts when cache metadata is unavailable', async () => {
  const notifications = [];
  const h = harness({ showNotification: notification => notifications.push(notification) });
  const id = 'ses_genless_alert';
  h.storage.values.set(STATE, {
    url: 'http://localhost:4096', username: 'opencode', password: 'pässword', version: '2.2.1',
    mode: 'default_chat', directory: '/workspace', selected: { session_id: id, title: id },
    lastSessionID: null, nicknames: {}, reply_count: 1, reply_alerts: true
  });
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === 'opencode.plugin.cache.meta.v1') throw new Error('cache metadata unavailable');
    return originalSet(key, value);
  };

  const addReplies = (completedAt, messageID, text) => {
    h.route('GET', '/api/session', response(page([session(id, id, { time: { created: 1, updated: completedAt } })])));
    h.route('GET', req => req.path === `/api/session/${id}/message`, response({
      data: [{ id: messageID, type: 'assistant', time: { created: 900, completed: completedAt }, content: [{ type: 'text', text }] }],
      cursor: { next: null }
    }));
  };

  addReplies(1700000001000, 'msg_genless_base', 'base');
  await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(notifications.length, 0);
  h.setNow(1700000060000);
  addReplies(1700000059000, 'msg_genless_new', 'new');
  await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(notifications.length, 1);
  assert.deepEqual(h.unexpected, []);
});

test('direct noncacheable replies are fenced after connection changes', async t => {
  const oldMessages = {
    incomplete: { id: 'msg_old_incomplete', type: 'assistant', time: { created: 900 }, content: [{ type: 'text', text: 'old incomplete' }] },
    failed: { id: 'msg_old_failed', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'old failed' }], error: { type: 'provider', message: 'failed' } },
    textless: { id: 'msg_old_textless', type: 'assistant', time: { created: 900, completed: 1000 }, content: [] }
  };
  for (const mode of Object.keys(oldMessages)) {
    await t.test(mode + ' rotation', async () => {
      const h = harness();
      const id = `ses_noncache_${mode}`;
      setConnected(h, { mode: 'default_chat', selected: { session_id: id, title: id }, cache_generation: 'gen' });
      h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
      h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
      h.route('GET', req => req.path === `/api/session/${id}/message`, () => {
        const state = h.storage.values.get(STATE);
        h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated', password: 'rotated' });
        return response({ data: [oldMessages[mode]], cursor: { next: null } });
      });
      h.route('GET', req => req.path === `/api/session/${id}/message`, response({
        data: [{ id: `msg_fresh_${mode}`, type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'fresh reply' }] }],
        cursor: { next: null }
      }));

      const result = await h.service.source({ category: 'opencode', item: 'reply' });
      assert.equal(result.instances.length, 1);
      assert.equal(result.instances[0].properties.text.longText.text, 'fresh reply');
      assert.deepEqual(h.unexpected, []);
      const state = h.storage.values.get(STATE);
      assert.equal((typeof state === 'string' ? JSON.parse(state) : state).cache_generation, 'gen-rotated');
    });

    await t.test(mode + ' disconnect', async () => {
      const h = harness();
      const id = `ses_noncache_disc_${mode}`;
      setConnected(h, { mode: 'default_chat', selected: { session_id: id, title: id }, cache_generation: 'gen' });
      h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
      h.route('GET', req => req.path === `/api/session/${id}/message`, () => {
        h.storage.values.delete(STATE);
        return response({ data: [oldMessages[mode]], cursor: { next: null } });
      });

      await assert.rejects(
        h.service.source({ category: 'opencode', item: 'reply' }),
        error => error.code === 'AUTH_REQUIRED'
      );
      assert.equal(h.storage.values.has(STATE), false);
    });
  }
});

test('older active observation cannot overwrite a committed newer snapshot', async () => {
  const h = harness();
  setConnected(h);
  const oldID = 'ses_active_older_observation';
  const newID = 'ses_active_newer_observation';
  let oldMetadataStarted;
  const oldStarted = new Promise(resolve => { oldMetadataStarted = resolve; });
  let releaseOld;
  const oldGate = new Promise(resolve => { releaseOld = resolve; });

  h.route('GET', '/api/session/active', response({ data: { [oldID]: { type: 'running' } } }));
  h.route('GET', '/api/session/active', response({ data: { [newID]: { type: 'running' } } }));
  h.route('GET', `/api/session/${oldID}`, async () => {
    oldMetadataStarted();
    await oldGate;
    return response({ data: session(oldID, 'Older observation') });
  });
  h.route('GET', `/api/session/${oldID}/permission`, response({ data: [] }));
  h.route('GET', `/api/session/${oldID}/form`, response({ data: [] }));
  h.route('GET', `/api/session/${newID}`, response({ data: session(newID, 'Newer observation') }));
  h.route('GET', `/api/session/${newID}/permission`, response({ data: [] }));
  h.route('GET', `/api/session/${newID}/form`, response({ data: [] }));

  const older = h.service.source({ category: 'opencode', item: 'active_session' });
  await oldStarted;
  const newerService = recreatedService(h, 1700000000000);
  const newer = await newerService.source({ category: 'opencode', item: 'active_session' });
  assert.deepEqual(newer.instances.map(instance => instance.instanceId), [newID]);
  releaseOld();
  const oldResult = await older;
  assert.deepEqual(oldResult.instances.map(instance => instance.instanceId), [oldID]);

  const persisted = readCache(h);
  assert.deepEqual(persisted.entries['active-map'].value.ids, [newID]);
  assert.deepEqual(persisted.entries.active.value.sessions.map(detail => detail.session.id), [newID]);

  const before = h.requests.length;
  const third = await recreatedService(h, 1700000000000).source({ category: 'opencode', item: 'active_session' });
  assert.deepEqual(third.instances.map(instance => instance.instanceId), [newID]);
  assert.equal(h.requests.length, before, 'third source could not reuse the newer active cache');
});

test('cold snapshot write disconnect never returns old live data', async () => {
  const h = harness();
  setConnected(h);
  const id = 'ses_cold_disconnect';
  h.route('GET', '/api/session/active', response({ data: { [id]: { type: 'running' } } }));
  h.route('GET', `/api/session/${id}`, response({ data: session(id, 'Old live data') }));
  h.route('GET', `/api/session/${id}/permission`, response({ data: [] }));
  h.route('GET', `/api/session/${id}/form`, response({ data: [] }));

  let removed = false;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE && !removed) {
      removed = true;
      h.storage.values.delete(STATE);
    }
    return originalSet(key, value);
  };

  await assert.rejects(
    active(h),
    error => error.code === 'AUTH_REQUIRED'
  );
  assert.equal(removed, true);
  assert.equal(h.storage.values.has(STATE), false);
});

test('empty live results are only returned while the connection remains valid', async t => {
  await t.test('connected rotation retries to a valid empty result', async () => {
    const h = harness();
    setConnected(h);
    h.route('GET', '/api/session/active', response({ data: {} }));
    h.route('GET', '/api/session/active', response({ data: {} }));

    let rotated = false;
    const originalSet = h.storage.setItem.bind(h.storage);
    h.storage.setItem = async (key, value) => {
      if (key === CACHE && !rotated) {
        rotated = true;
        const state = h.storage.values.get(STATE);
        h.storage.values.set(STATE, { ...(typeof state === 'string' ? JSON.parse(state) : state), cache_generation: 'gen-rotated' });
      }
      return originalSet(key, value);
    };

    const result = await active(h);
    assert.deepEqual(result.instances, []);
    assert.equal(rotated, true);
    assert.equal(h.requests.filter(req => req.path === '/api/session/active').length, 2);
    assert.equal(readCache(h).generation, 'gen-rotated');
  });

  await t.test('disconnect during an empty result write rejects', async () => {
    const h = harness();
    setConnected(h);
    h.route('GET', '/api/session/active', response({ data: {} }));

    let removed = false;
    const originalSet = h.storage.setItem.bind(h.storage);
    h.storage.setItem = async (key, value) => {
      if (key === CACHE && !removed) {
        removed = true;
        h.storage.values.delete(STATE);
      }
      return originalSet(key, value);
    };

    await assert.rejects(active(h), error => error.code === 'AUTH_REQUIRED');
    assert.equal(removed, true);
    assert.equal(h.storage.values.has(STATE), false);
  });
});

test('older separate service instance skips a no-op reply commit after a newer write', async () => {
  const h = harness();
  const id = 'ses_overlap';
  await populateWarmReplies(h, [id]);
  const cache = readCache(h);
  delete cache.entries['reply:' + id];
  writeCache(h, cache);
  const other = recreatedService(h);

  h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1005 } }) }));
  h.route('GET', `/api/session/${id}`, response({ data: session(id, id, { time: { created: 1, updated: 1006 } }) }));
  let oldStarted;
  const oldStartedPromise = new Promise(resolve => { oldStarted = resolve; });
  let releaseOld;
  const oldGate = new Promise(resolve => { releaseOld = resolve; });
  h.route('GET', req => req.path === `/api/session/${id}/message`, async () => {
    oldStarted();
    await oldGate;
    return response({
      data: [{ id: 'msg_overlap_old', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'older live' }] }],
      cursor: { next: null }
    });
  });
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_overlap_new', type: 'assistant', time: { created: 900, completed: 1001 }, content: [{ type: 'text', text: 'newer cache' }] }],
    cursor: { next: null }
  }));

  let writes = 0;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE) writes += 1;
    return originalSet(key, value);
  };

  const older = h.service.source({ category: 'opencode', item: 'reply' });
  await oldStartedPromise;
  const newerResult = await other.source({ category: 'opencode', item: 'reply' });
  assert.equal(newerResult.instances[0].properties.text.longText.text, 'newer cache');
  releaseOld();
  const olderResult = await older;
  assert.equal(olderResult.instances[0].properties.text.longText.text, 'older live');

  const persisted = readCache(h);
  assert.equal(persisted.entries['reply:' + id].value.text, 'newer cache');
  assert.ok(persisted.entries['sessions:first'], 'unrelated page cache entry was evicted');
  assert.ok(persisted.entries['active-map'], 'unrelated active-map entry was evicted');
  assert.equal(writes, 1, 'older no-op batch must not rewrite the cache');
});

test('older separate service instance keeps a divergent foreign page cache entry', async () => {
  const h = harness();
  setConnected(h);
  const olderID = 'ses_page_older';
  const newerID = 'ses_page_newer';
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  h.route('GET', '/api/session', async () => {
    entered();
    await gate;
    return response(page([session(olderID, 'Older page', { time: { created: 1, updated: 1000 } })]));
  });
  h.route('GET', '/api/session', async () => {
    return response(page([session(newerID, 'Newer page', { time: { created: 1, updated: 1001 } })]));
  });

  const other = recreatedService(h);
  let writes = 0;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE) writes += 1;
    return originalSet(key, value);
  };

  const older = h.service.source({ category: 'agent', item: 'chats' });
  await started;
  const newerResult = await other.source({ category: 'agent', item: 'chats' });
  assert.equal(newerResult.instances[0].instanceId, newerID);
  release();
  const olderResult = await older;
  assert.equal(olderResult.instances[0].instanceId, olderID);

  const persisted = readCache(h);
  assert.equal(persisted.entries['sessions:first'].value.data[0].id, newerID,
    'older instance replaced a divergent foreign page entry');
  assert.equal(writes, 1, 'only the newer instance should commit');
});

test('oversized active snapshot does not leave an orphan full snapshot', async () => {
  const h = harness();
  setConnected(h);
  h.route('GET', '/api/session/active', response({ data: { ses_active_small: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_active_small', response({ data: session('ses_active_small', 'Small') }));
  h.route('GET', '/api/session/ses_active_small/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_active_small/form', response({ data: [] }));
  await active(h);

  const cache = readCache(h);
  cache.entries.active.value = { sessions: [] };
  writeCache(h, cache);
  h.setNow(1700000001000);

  const hugeTitle = 'y'.repeat(300000);
  h.route('GET', '/api/session/active', response({ data: { ses_active_huge: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_active_huge', response({ data: session('ses_active_huge', hugeTitle) }));
  h.route('GET', '/api/session/ses_active_huge/permission', response({ data: [] }));
  h.route('GET', '/api/session/ses_active_huge/form', response({ data: [] }));

  let writes = 0;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE) writes += 1;
    return originalSet(key, value);
  };

  const result = await active(h);
  assert.deepEqual(result.instances.map(instance => instance.instanceId), ['ses_active_huge']);
  assert.equal(writes, 1);
  const persisted = readCache(h);
  assert.equal(persisted.entries.active, undefined, 'unpaired full snapshot was kept');
  assert.deepEqual(persisted.entries['active-map'].value.ids, ['ses_active_huge']);
  assert.equal(persisted.entries['active-map'].written, 1700000001000);
  assert.ok(Buffer.byteLength(String(h.storage.values.get(CACHE)), 'utf8') <= 262144);
});

test('oversized incoming cache entry is rejected before evicting valid entries', async () => {
  const h = harness();
  const id = 'ses_oversized';
  const hugeTitle = 'x'.repeat(300000);
  setConnected(h, { reply_count: 1, selected: { session_id: id, title: id } });
  writeCache(h, {
    version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode',
    entries: {
      'sessions:other': { expires: 1700000060000, written: 1700000000000, value: page([]) },
      'active-map': { expires: 1700000050000, written: 1700000000000, value: { ids: [] } }
    }
  });
  h.route('GET', '/api/session', response(page([session(id, hugeTitle, { time: { created: 1, updated: 1005 } })])));
  h.route('GET', req => req.path === `/api/session/${id}/message`, response({
    data: [{ id: 'msg_oversized', type: 'assistant', time: { created: 900, completed: 1000 }, content: [{ type: 'text', text: 'small reply' }] }],
    cursor: { next: null }
  }));

  let writes = 0;
  const originalSet = h.storage.setItem.bind(h.storage);
  h.storage.setItem = async (key, value) => {
    if (key === CACHE) writes += 1;
    return originalSet(key, value);
  };

  const result = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(result.instances.length, 1);
  assert.equal(result.instances[0].properties.text.longText.text, 'small reply');
  assert.equal(writes, 1);
  const persisted = readCache(h);
  assert.equal(persisted.entries['sessions:first'], undefined, 'oversized page was committed');
  assert.ok(persisted.entries['sessions:other'], 'valid unrelated page entry was evicted for an oversized entry');
  assert.deepEqual(persisted.entries['active-map'].value, { ids: [] });
  assert.equal(persisted.entries['reply:' + id].value.text, 'small reply');
  assert.ok(Buffer.byteLength(String(h.storage.values.get(CACHE)), 'utf8') <= 262144);
});

test('cache expiry is checked with the current clock inside one request', async () => {
  const h = harness();
  const ids = Array.from({ length: 20 }, (_, index) => `ses_expired${index}`);
  const { rows } = await populateWarmReplies(h, ids);
  const pagesBefore = h.requests.filter(req => req.path === '/api/session').length;
  h.route('GET', '/api/session', response(page(rows)));
  addFreshReplyRoutes(h, ids);
  addActiveRoutes(h);

  const original = h.storage.getItem.bind(h.storage);
  let advanced = false;
  h.storage.getItem = async key => {
    const value = await original(key);
    if (key === CACHE && !advanced) {
      advanced = true;
      h.setNow(1700000060001);
    }
    return value;
  };

  const result = await h.service.source({ category: 'opencode', item: 'replies' });
  assert.equal(result.instances.length, 20);
  assert.deepEqual(result.instances.map(instance => instance.properties.text.longText.text), ids.map((_, index) => `fresh ${index}`));
  assert.equal(h.requests.filter(req => req.path === '/api/session').length - pagesBefore, 1);
  const entry = readCache(h).entries['reply:' + ids[0]];
  assert.equal(entry.expires, 1700000120001);
});

test('active session bypasses completed reply cache and refreshes messages', async () => {
  const h = harness();
  setConnected(h, { selected: { session_id: 'ses_live', title: 'Live' }, cache_generation: 'gen' });
  h.storage.values.set(CACHE, {
    version: 1, generation: 'gen', url: 'http://localhost:4096', username: 'opencode',
    entries: { 'reply:ses_live': { expires: 1700000060000, value: { id: 'msg_old', text: 'old', created: 900, completed: 1000, updated: 1000, finish: 'stop' } } }
  });
  h.route('GET', '/api/session/ses_live', response({ data: session('ses_live', 'Live', { time: { created: 1, updated: 1000 } }) }));
  h.route('GET', '/api/session/active', response({ data: { ses_live: { type: 'running' } } }));
  h.route('GET', req => req.path === '/api/session/ses_live/message', response({ data: [{ id: 'msg_current', type: 'assistant', time: { created: 1001 }, content: [{ type: 'text', text: 'current' }] }], cursor: { next: null } }));
  const result = await h.service.source({ category: 'opencode', item: 'reply' });
  assert.equal(result.instances[0].properties.text.longText.text, 'current');
});

test('execution source prioritizes live active map over stale succeeded outcome and hides tool payload', async () => {
  const h = harness();
  setConnected(h, { selected: { session_id: 'ses_exec', title: 'Execution' } });
  h.route('GET', '/api/session/ses_exec', response({ data: session('ses_exec', 'Execution', { outcome: 'succeeded' }) }));
  h.route('GET', '/api/session/active', response({ data: { ses_exec: { type: 'running' } } }));
  h.route('GET', '/api/session/ses_exec/message', response({ data: [{
    id: 'msg_exec', type: 'assistant', time: { created: 10 }, content: [{
      type: 'tool', id: 'call_1', name: 'bash', time: { created: 10 }, state: { status: 'running', input: { secret: 'hidden' }, metadata: {} }
    }]
  }], cursor: { next: null, previous: null } }));
  const result = await h.service.source({ category: 'opencode', item: 'execution' });
  const props = result.instances[0].properties;
  assert.equal(props.status.shortText.text, 'Running');
  assert.equal(props.tool.longText.text, 'bash');
  assert.equal(JSON.stringify(result).includes('hidden'), false);
});

test('execution source exposes retry and compaction outcomes from validated timeline', async () => {
  const retryHarness = harness();
  setConnected(retryHarness, { selected: { session_id: 'ses_retry', title: 'Retry' } });
  retryHarness.route('GET', '/api/session/ses_retry', response({ data: session('ses_retry', 'Retry') }));
  retryHarness.route('GET', '/api/session/active', response({ data: {} }));
  retryHarness.route('GET', '/api/session/ses_retry/message', response({ data: [{
    id: 'msg_retry', type: 'assistant', time: { created: 10 }, retry: { attempt: 1, at: 1700000001000, error: { type: 'provider', message: 'private failure' } }, content: []
  }], cursor: { next: null, previous: null } }));
  const retry = await retryHarness.service.source({ category: 'opencode', item: 'execution' });
  assert.equal(retry.instances[0].properties.status.shortText.text, 'Retrying');
  assert.equal(retry.instances[0].properties.retry_at.timestamp.value, 1700000001);

  const compactHarness = harness();
  setConnected(compactHarness, { selected: { session_id: 'ses_compact', title: 'Compact' } });
  compactHarness.route('GET', '/api/session/ses_compact', response({ data: session('ses_compact', 'Compact') }));
  compactHarness.route('GET', '/api/session/active', response({ data: {} }));
  compactHarness.route('GET', '/api/session/ses_compact/message', response({ data: [
    { id: 'msg_compact', type: 'compaction', status: 'completed', reason: 'auto', time: { created: 10 }, summary: 'private summary' }
  ], cursor: { next: null, previous: null } }));
  const compact = await compactHarness.service.source({ category: 'opencode', item: 'execution' });
  assert.equal(compact.instances[0].properties.status.shortText.text, 'Idle');
  assert.equal(JSON.stringify(compact).includes('private summary'), false);
});
