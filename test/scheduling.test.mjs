import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from '../support/cases.mjs';
import { defaults, dm, group, owner, row, startFixture } from '../support/fixture.mjs';
import { classifyFailure, CliError, createRuntime, decode, execute } from '../dist/service/cli-runtime.mjs';
import { pollOptions } from '../dist/service/config.mjs';
import { risers } from '../dist/service/discovery.mjs';
import { createInbox } from '../dist/service/inbound.mjs';

const signal = new AbortController().signal;
const config = { ...defaults, ...pollOptions({}) };
const auth = { appId: config.expectedAppId,
  identities: { user: { available: true, status: 'ready', tokenStatus: 'valid', openId: owner } } };
const error = (exit, details) => classifyFailure(exit, JSON.stringify({ ok: false, error: details, _notice: {} }));

test('tuning is optional, bounded and rejects coercion', () => {
  assert.deepEqual(pollOptions({}), { minSearchSpacingMs: 2500, maxSearchesPerMinute: 12,
    maxHotThreads: 5, hotThreadTtlMs: 1800000, hotThreadPageSize: 15, activeChatPageSize: 25,
    maxActiveDirectChatsPerPoll: 3, searchFallbackEveryNScans: 3, maxReadConcurrency: 1, telemetry: false });
  for (const key of Object.keys(pollOptions({}))) {
    for (const value of [null, '1', -1, 1.5, Infinity]) assert.equal(pollOptions({ [key]: value }), undefined);
  }
  for (const patch of [{ minSearchSpacingMs: 999 }, { maxSearchesPerMinute: 0 }, { maxReadConcurrency: 0 },
    { maxReadConcurrency: 9 }, { hotThreadPageSize: 51 }, { activeChatPageSize: 101 },
    { maxHotThreads: 51 }, { searchFallbackEveryNScans: 0 }]) assert.equal(pollOptions(patch), undefined);
});

test('CLI envelopes, rate limits, authentication and exit codes have bounded classifications', () => {
  assert.deepEqual(decode('{"ok":true,"data":{"x":1},"_notice":{"foo":1}}', false), { x: 1 });
  assert.deepEqual(decode(JSON.stringify(auth), true), auth);
  for (const raw of ['', '{}', '{"ok":true}', '{"ok":true,"data":[]}']) {
    assert.throws(() => decode(raw, false), { kind: 'invalid_response' });
  }
  for (const [exit, body, kind] of [
    [1, { subtype: 'rate_limit' }, 'rate_limited'], [1, { code: 99991400 }, 'rate_limited'],
    [1, { code: 9499, subtype: 'invalid_parameters', message: 'Too Many Requests' }, 'rate_limited'],
    [1, { code: 9499, message: 'invalid query' }, 'invalid_parameters'], [2, {}, 'invalid_parameters'],
    [3, { subtype: 'not_logged_in' }, 'auth_required'], [1, { code: 99991672 }, 'auth_required'],
    [1, { missing_scopes: ['example'] }, 'auth_required'], [3, { subtype: 'token_expired' }, 'auth_refresh'],
    [3, { subtype: 'refresh_token_reused' }, 'auth_refresh'], [1, { code: 99991668 }, 'auth_refresh'],
    [4, {}, 'network'], [1, { type: 'api' }, 'api_error'], [10, { type: 'confirmation' }, 'unknown'],
  ]) assert.equal(error(exit, body).kind, kind);
  assert.equal(error(1, { retry_after_seconds: 20, subtype: 'rate_limit' }).retryMs, 20000);
});

test('search spacing is measured from completion, including failure, with a rolling budget', async () => {
  const calls = [], sleeps = [];
  let time = 0;
  const runtime = createRuntime({ clock: () => time, sleep: async ms => { sleeps.push(ms); time += ms; },
    invoke: async () => { calls.push(time); time += 300; if (calls.length === 2) throw new CliError('network'); } });
  const search = () => runtime.call({ ...config, maxSearchesPerMinute: 4 }, 'search', [], signal);
  await search();
  time += 3000;
  await assert.rejects(search(), { kind: 'network' });
  time += 1200;
  await Promise.all([search(), search()]);
  assert.deepEqual(calls, [0, 3300, 6100, 8900]);
  assert.deepEqual(sleeps, [1300, 2500]);
  time = 59999;
  await assert.rejects(search(), { deferred: true });
  time = 60000;
  await search();
  await assert.rejects(search(), { deferred: true });
  assert.equal(calls.length, 5);
});

test('search backoff doubles to 60s, honors retry-after and permits other reads', async () => {
  let time = 0, count = 0;
  const runtime = createRuntime({ clock: () => time, invoke: async (_, [op]) => {
    if (op === 'read') return {};
    count++;
    if (count === 1) throw error(1, { code: 9499, message: 'too many request' });
    if (count === 2) throw error(1, { code: 99991400 });
    if (count === 3) throw new CliError('timeout');
    if (count === 4) throw new CliError('rate_limited', 75000);
    if (count === 6) throw new CliError('rate_limited');
  } });
  const run = () => runtime.call(config, 'search', ['search'], signal);
  for (const cooldown of [15000, 30000, 60000, 75000, 15000]) {
    await assert.rejects(run(), { deferred: false });
    time += cooldown - 1;
    await assert.rejects(run(), { deferred: true });
    await runtime.call(config, 'directSelf', ['read'], signal);
    time++;
    if (count === 4) { await run(); time += 2500; }
  }
  await run();
  assert.equal(count, 7);
});

test('reader bursts drain into a single exclusive auth check and one serialized next API call', async () => {
  for (const width of [1, 2, 4, 8]) {
    let readers = 0, peak = 0, checks = 0, races = 0, exclusive = false, first = true;
    const settings = { ...config, maxReadConcurrency: width };
    const runtime = createRuntime({ invoke: async (_, [op]) => {
      const writer = ['auth', 'mutation', 'search'].includes(op) || (op === 'resume' && first);
      if (exclusive || (writer && readers)) races++;
      if (writer) exclusive = true;
      if (op === 'resume') first = false;
      if (op === 'auth') checks++;
      peak = Math.max(peak, ++readers);
      await delay(2);
      readers--;
      if (writer) exclusive = false;
      if (op === 'expire') throw new CliError('auth_refresh');
      return op === 'auth' ? auth : {};
    } });
    const call = (phase, op) => runtime.call(settings, phase, [op], signal);
    for (let cycle = 1; cycle <= 10; cycle++) {
      const wave = await Promise.allSettled(Array.from({ length: width * 2 }, () => call('mget', 'expire')));
      assert(wave.every(r => r.status === 'rejected'));
      assert.equal(checks, cycle * 2 - 1);
      first = true;
      await Promise.all([...Array.from({ length: 12 }, () => call('metadata', 'resume')),
        call('auth', 'auth'), call('reaction', 'mutation')]);
    }
    assert.equal(checks, 20);
    assert.equal(peak, width);
    assert.equal(races, 0);
  }
});

test('an expired local status blocks reads until a valid status and serializes the first API call', async () => {
  let status = 0, reads = 0, live = 0;
  const runtime = createRuntime({ invoke: async (_, [op]) => {
    if (op === 'auth') {
      if (!status++) throw new CliError('auth_refresh');
      return auth;
    }
    const first = ++reads === 1;
    live++;
    await delay(2);
    if (first) assert.equal(live, 1);
    live--;
    return {};
  } });
  const call = phase => runtime.call({ ...config, maxReadConcurrency: 4 }, phase, [phase], signal);
  await assert.rejects(call('auth'), { kind: 'auth_refresh' });
  await assert.rejects(call('metadata'), { kind: 'auth_required' });
  assert.equal(reads, 0);
  await call('auth');
  await Promise.all(Array.from({ length: 4 }, () => call('mget')));
  assert.equal(reads, 4);
});

test('real timeout delivers SIGTERM then drains delayed exit, with a hard upper bound', async t => {
  const home = mkdtempSync(join(tmpdir(), 'termination-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, 'drained');
  const child = "process.on('SIGTERM',()=>setTimeout(()=>{require('node:fs').writeFileSync("
    + JSON.stringify(marker) + ",'safe');process.exit(1)},100));setInterval(()=>{},1000)";
  await assert.rejects(execute('node', ['-e', child], signal, { timeoutMs: 450, graceMs: 1000 }), { kind: 'timeout' });
  assert.equal(readFileSync(marker, 'utf8'), 'safe');
  const start = Date.now();
  await assert.rejects(execute('node', ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],
    signal, { timeoutMs: 450, graceMs: 200 }), { kind: 'timeout' });
  assert(Date.now() - start >= 610);
});

test('rank changes use surviving neighbors, not absolute indexes', () => {
  const before = ['a', 'b', 'c', 'd'];
  assert.deepEqual(risers(undefined, before), []);
  assert.deepEqual(risers(before, ['b', 'd', 'e']), []);
  assert.deepEqual(risers(before, ['a', 'c', 'd']), []);
  assert.deepEqual(risers(before, ['e', 'b', 'c']), ['e']);
  assert.deepEqual(risers(before, ['d', 'c', 'a', 'b']), ['d', 'c']);
  assert.deepEqual(risers(before, ['a', 'd', 'c']), ['d']);
});

const base = 1800000000123;
const self = 'oc_self_example';
const mine = { sender: { id: owner, sender_type: 'user' } };
const human = { chat_id: dm, external: false, chat_mode: 'p2p', p2p_target_id: 'ou_GUEST_SYNTH', p2p_target_type: 'user' };
const personal = { ...human, chat_id: self, p2p_target_id: owner };
const mention = { key: '@_user_1', name: 'Owner', id: owner };
const ask = (key, text, extra = {}) => row(key, group, '@_user_1 ' + text, { mentions: [mention], ...extra });
const wide = { groupScope: 'all_internal', dmScope: 'all_internal_human', allowChatIds: [self],
  allowOwnerSelfChatId: self, allowOwnerPrefixedCommands: true };
const ids = result => result.messages.map(m => m.eventId).sort();

// Deterministic CLI seam. Time advances only on explicit ticks or waits.
function harness(patch = {}) {
  let now = base;
  const calls = [];
  const f = { chats: [personal, human, { chat_id: group, chat_mode: 'group', external: false }],
    order: [self, group, dm], rows: [], threads: {}, auth };
  const runtime = createRuntime({ clock: () => now, sleep: async ms => { now += ms; },
    invoke: async (_, args) => {
      const op = args[0] === 'auth' ? 'auth' : args[2].split('/').at(-1);
      const params = args[6] && JSON.parse(args[6]);
      const data = args[8] && JSON.parse(args[8]);
      calls.push({ op, params, data, now });
      if (op === 'auth') return f.auth;
      if (op === 'chats') {
        if (f.probeError) throw f.probeError;
        return { items: f.order.map(chat_id => ({ chat_id })) };
      }
      if (op === 'batch_query') return { items: f.chats };
      if (op === 'messages') {
        if (params.container_id_type === 'thread') return { items: f.threads[params.container_id] ?? [] };
        return { items: f.rows.filter(r => r.chat_id === params.container_id && +r.create_time >= params.start_time * 1000) };
      }
      if (op === 'search') {
        if (f.changeIdentity) f.auth = { ...auth, appId: 'cli_other' };
        if (f.searchError) throw f.searchError;
        if (f.more) return { items: [], has_more: true, page_token: 'next' };
        const { query, filter } = data;
        const groupSearch = filter.chat_type === 'group';
        return { items: f.rows.filter(r => +r.create_time >= Date.parse(filter.time_range.start_time)
          && r.body.content.includes(query) && (r.chat_id === group) === groupSearch) };
      }
      if (op === 'mget') return { items: f.rows.filter(r => params.message_ids.includes(r.message_id)) };
      throw new Error();
    } });
  const local = { ...config, ...wide, ...patch, runtime };
  const inbox = createInbox(local, () => now);
  const policy = { version: 1, groupScope: 'all_internal', dmScope: 'all_internal_human',
    allowChatIds: [self], triggerPrefixes: ['ask'], excludeChatIds: [] };
  let since = 'now';
  return { f, calls, ops: op => calls.filter(c => c.op === op), tick: ms => { now += ms; },
    time: () => String(now), async poll(p = {}) {
      const result = await inbox({ since, waitSec: 0, effectivePolicy: { ...policy, ...p } }, signal);
      if (result.ok) since = result.cursor;
      return result;
    } };
}

test('only delivered threads enter LRU, expire, revalidate and clear on policy changes', async () => {
  const h = harness({ maxHotThreads: 1, hotThreadTtlMs: 4000 });
  const { f, poll, time, tick } = h;
  await poll();
  f.rows = [row('seed1', self, 'ask one', { ...mine, thread_id: 'omt_one', create_time: time() }),
    row('seed2', self, 'ask two', { ...mine, thread_id: 'omt_two', create_time: time() }),
    row('skip', self, 'no', { ...mine, thread_id: 'omt_no', create_time: time() })];
  assert.equal((await poll()).messages.length, 2);
  f.threads.omt_two = [
    row('ok', undefined, 'ask valid', { ...mine, create_time: time() }),
    ...[{ forwarded: true }, { has_attachments: true }, { deleted: true }, { chat_id: dm }, { thread_id: 'omt_other' },
      { sender: human }, { create_time: String(base - 100) }].map((patch, i) =>
      row('bad' + i, self, 'ask blocked', { ...mine, create_time: time(), ...patch })),
    row('wrong', self, 'other ignored', { ...mine, create_time: time() }),
  ];
  const result = await poll();
  assert.deepEqual(ids(result), ['om_ok']);
  assert.equal(result.messages[0].chatId, self);
  assert.equal(result.messages[0].threadId, 'omt_two');
  const threads = () => h.ops('messages').filter(c => c.params.container_id_type === 'thread');
  assert.deepEqual(threads().map(c => c.params), [
    { container_id_type: 'thread', container_id: 'omt_two', page_size: 15, sort_type: 'ByCreateTimeDesc' }]);
  tick(4001);
  await poll();
  assert.equal(threads().length, 1);
  f.rows.push(row('renew', self, 'ask new', { ...mine, thread_id: 'omt_three', create_time: time() }));
  await poll();
  await poll({ excludeChatIds: [self] });
  await poll();
  assert.equal(threads().length, 1);
});

test('a guest cannot warm an allowlisted group thread with a typed name or an unrelated mention', async () => {
  const h = harness({ groupScope: 'allowlist', dmScope: 'allowlist', allowChatIds: [group], allowOwnerSelfChatId: '' });
  const p = { groupScope: 'allowlist', dmScope: 'disabled', allowChatIds: [group] };
  await h.poll(p);
  const attrs = { thread_id: 'omt_bad', create_time: h.time() };
  h.f.rows = [row('noAt', group, 'ask hello', attrs),
    row('typed', group, '@Owner ask hello @_user_1', { ...attrs, mentions: [mention] }),
    ask('other', 'ask hello', { ...attrs, mentions: [{ ...mention, id: human.p2p_target_id }] }),
    ask('valid', 'ask hello', { ...attrs, thread_id: 'omt_good' })];
  assert.deepEqual(ids(await h.poll(p)), ['om_valid']);
  h.f.threads.omt_good = [row('follow', undefined, 'ask no mention', { create_time: h.time() })];
  assert.deepEqual(ids(await h.poll(p)), []);
  assert.deepEqual(h.ops('messages').filter(c => c.params.container_id_type === 'thread')
    .map(c => c.params.container_id), ['omt_good']);
});

test('active probe narrows types, discards unknown or external metadata and caps direct reads per poll', async () => {
  const h = harness({ maxActiveDirectChatsPerPoll: 1 });
  const { f, time, poll } = h;
  f.chats.push({ chat_id: 'oc_ext', chat_mode: 'group', external: true },
    { chat_id: 'oc_missing', chat_mode: 'group' }, { ...human, chat_id: 'oc_bot', p2p_target_type: 'bot' });
  const policy = { excludeChatIds: ['oc_excluded'] };
  await poll(policy);
  f.order = ['oc_ext', 'oc_missing', 'oc_bot', 'oc_excluded', dm, group, self];
  f.rows = [row('dm', dm, 'ask sample', { create_time: time() }), ask('g', 'ask question', { create_time: time() })];
  assert.deepEqual(ids(await poll(policy)), ['om_dm']);
  assert.deepEqual(h.ops('chats')[0].params, { user_id_type: 'open_id', sort_type: 'ByActiveTimeDesc',
    types: 'p2p,group', page_size: 25 });
  assert(!h.ops('batch_query').some(c => c.data.chat_ids.includes('oc_excluded')));
  assert.deepEqual(h.ops('messages').filter(c => c.params.container_id !== self).map(c => c.params.container_id), [dm]);
  await poll({ dmScope: 'disabled' });
  assert.equal(h.ops('chats').at(-1).params.types, 'group');
  await poll({ groupScope: 'disabled' });
  assert.equal(h.ops('chats').at(-1).params.types, 'p2p');
});

test('busy self traffic still gives both cold scopes and every prefix a turn', async () => {
  const h = harness();
  const policy = { triggerPrefixes: ['ask', 'find'] };
  await h.poll(policy);
  for (let i = 1; i <= 12; i++) {
    h.tick(1800);
    const create_time = h.time();
    h.f.rows.push(row('busy' + i, self, 'ask hello', { ...mine, create_time }));
    if (i === 1) h.f.rows.push(ask('cold', 'find test', { create_time }));
    const result = await h.poll(policy);
    assert(ids(result).includes('om_busy' + i));
    if (i === 6) assert(ids(result).includes('om_cold'));
  }
  assert.equal(h.ops('chats').length, 13);
  assert.deepEqual(h.ops('search').slice(2).map(c => [c.data.filter.chat_type, c.data.query]),
    [['p2p', 'find'], ['group', 'find'], ['p2p', 'ask'], ['group', 'ask']]);
});

test('search error isolation keeps per-query floor, never overrides a changed login or access failure', async () => {
  for (const kind of ['rate_limited', 'timeout', 'auth_required']) {
    const h = harness({ searchFallbackEveryNScans: 1, dmScope: 'allowlist' });
    const p = { dmScope: 'allowlist', allowChatIds: [self] };
    await h.poll(p);
    h.tick(5000);
    h.f.rows = [row('self', self, 'ask hello', { ...mine, create_time: h.time() }),
      ask('cold', 'ask question', { create_time: h.time() })];
    h.f.searchError = new CliError(kind);
    if (kind === 'auth_required') {
      await assert.rejects(h.poll(p), { kind });
      continue;
    }
    assert.deepEqual(ids(await h.poll(p)), ['om_self']);
    h.f.searchError = undefined;
    h.tick(9000);
    await h.poll(p);
    h.tick(61000);
    assert.deepEqual(ids(await h.poll(p)), ['om_cold']);
    assert.equal(Date.parse(h.ops('search').at(-1).data.filter.time_range.start_time), base - 123);
  }
  const h = harness({ searchFallbackEveryNScans: 1 });
  await h.poll();
  h.f.rows = [row('self', self, 'ask hello', { ...mine, create_time: h.time() })];
  h.f.changeIdentity = true;
  h.f.searchError = new CliError('rate_limited');
  assert.equal((await h.poll()).code, 'identity_mismatch');
});

test('a depleted budget during pagination rotates types and scene words without moving the failed watermark', async () => {
  const h = harness({ searchFallbackEveryNScans: 1, maxSearchesPerMinute: 1 });
  const p = { groupTriggerPrefixes: ['alpha'], dmTriggerPrefixes: ['beta'], groupRequirePrefix: false };
  await h.poll(p);
  h.f.more = true;
  for (let i = 0; i < 5; i++) {
    h.tick(60_001);
    await h.poll(p);
  }
  assert.deepEqual(h.ops('search').map(c => [c.data.filter.chat_type, c.data.query]), [
    ['group', ''], ['p2p', 'beta'], ['group', 'alpha'], ['p2p', 'beta'], ['group', ''], ['p2p', 'beta'],
  ]);
  assert.equal(h.ops('search').at(-2).data.filter.is_at_me, true);
  assert.equal(Date.parse(h.ops('search').at(-1).data.filter.time_range.start_time), base - 123);
});

test('a credential refresh drops stale caches without losing acknowledged search progress', async () => {
  const h = harness({ searchFallbackEveryNScans: 1 });
  const p = { dmScope: 'disabled' };
  await h.poll(p);
  h.tick(90_000);
  await h.poll(p);
  h.tick(10_000);
  h.f.searchError = new CliError('auth_refresh');
  const before = h.ops('auth').length;
  await assert.rejects(h.poll(p), { kind: 'auth_refresh' });
  assert.equal(h.ops('auth').length, before + 2);
  h.f.searchError = undefined;
  h.tick(10_000);
  h.f.rows = [ask('later', 'ask question', { create_time: h.time() })];
  assert.deepEqual(ids(await h.poll(p)), ['om_later']);
  assert.equal(Date.parse(h.ops('search').at(-1).data.filter.time_range.start_time), base - 123 + 30_000);
});

test('probe permission failure falls back immediately, stale credentials never fall back', async () => {
  for (const fault of [new CliError('network'), error(3, { subtype: 'missing_scope' }), new CliError('auth_required')]) {
    const h = harness();
    h.f.probeError = fault;
    if (fault.kind === 'auth_required' && !fault.scope) {
      await assert.rejects(h.poll(), { kind: 'auth_required' });
      assert.equal(h.ops('search').length, 0);
    } else {
      assert.equal((await h.poll()).activeProbeError, fault.kind);
      await h.poll();
      assert.equal(h.ops('chats').length, 1);
      assert.equal(h.ops('search').length, 3);
    }
  }
});

test('HTTP telemetry is opt-in, numeric and does not expose child output or identifiers', async t => {
  for (const [code, message, safe] of [[9499, 'Too many requests', 'inbound_rate_limited'],
    [99991400, 'unknown', 'inbound_rate_limited'], [9499, 'bad input', 'inbound_unavailable']]) {
    const f = await startFixture({ groupScope: 'all_internal', allowChatIds: [], telemetry: true });
    t.after(f.close);
    f.fixture.searchError = { code, message: message + ' oc_one ou_two om_three omt_four cli_five private_content token' };
    f.save();
    const failure = await f.poll('now');
    assert.equal(failure.status, 503);
    assert.equal(failure.body.code, safe);
    assert.doesNotMatch(JSON.stringify(failure.body) + f.logs(), /(?:oc|ou|om|omt|cli)_|private_content|token|--params|too many/i);
    const line = JSON.parse(f.logs().trim());
    for (const key of ['authMs', 'directSelfMs', 'hotThreadMs', 'activeProbeMs', 'activeDirectMs', 'searchMs',
      'metadataMs', 'mgetMs', 'spacingWaitMs', 'totalPollMs']) assert(Number.isInteger(line[key]));
    assert.equal(line.calls.search, 1);
    assert.equal(line.maxReadConcurrency, 1);
    assert.equal(line.errors[safe === 'inbound_rate_limited' ? 'search.rate_limited' : 'search.invalid_parameters'], 1);
  }
});
