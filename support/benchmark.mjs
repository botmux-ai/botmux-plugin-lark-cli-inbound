// Offline deterministic workload. Run with Node 22+ in a checkout that
// contains the public v0.1.0 commit. No network, CLI, account or real data.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { compileFunction } from 'node:vm';
import { createInbox } from '../src/service/inbound.mjs';
import { pollOptions } from '../src/service/config.mjs';
import { createRuntime, classifyFailure, CliError } from '../src/service/cli-runtime.mjs';
import { defaults, owner, row } from './fixture.mjs';

const base = 1800000000000, start = 30000, duration = 600000, end = start + duration;
const waitSec = 20, signal = new AbortController().signal;
const self = 'oc_example_self', sender = 'ou_GUEST_SYNTH';
const app = defaults.expectedAppId;
const settings = { ...defaults, ...pollOptions({}), groupScope: 'all_internal', dmScope: 'all_internal_human',
  allowChatIds: [self], allowOwnerSelfChatId: self, allowOwnerPrefixedCommands: true };
const policy = { version: 1, groupScope: settings.groupScope, dmScope: settings.dmScope,
  triggerPrefixes: ['ask'], allowChatIds: [self], excludeChatIds: [] };
const modes = ['original', 'serial', 'read2', 'read4', 'ref10-serial-search', 'ref10-parallel-search'];
const categories = ['self', 'thread', 'active', 'cold'];

function clock() {
  let time = 0, scheduled = false;
  const pending = [];
  // Complete concurrent calls at their deadlines, not in submission order.
  function advance() {
    pending.sort((a, b) => a.at - b.at);
    time = pending[0].at;
    while (pending[0]?.at === time) pending.shift().done();
    scheduled = pending.length > 0;
    if (scheduled) setImmediate(advance);
  }
  function sleep(ms) {
    return new Promise(done => {
      pending.push({ at: time + ms, done });
      if (!scheduled) { scheduled = true; setImmediate(advance); }
    });
  }
  return { sleep, now: () => time, wall: () => base + time };
}

// Preserve the original polling code, including every delay, page, auth
// check and cursor transition. Substitute only time and child process I/O.
// Never load a moving branch, a checkout supplied by an argument, or a CLI.
function v010(time, invoke) {
  const commit = 'efd10b3843302c3444b99e315e232f2926fe2d4e';
  function load(name, deps, names) {
    const source = execFileSync('git', ['show', commit + ':src/service/' + name + '.mjs'],
      { cwd: new URL('..', import.meta.url), encoding: 'utf8' });
    let code = source.replace(/^import .*;$/gm, '').replace(/^export /gm, '');
    if (name === 'lark-cli') {
      code = code.slice(code.indexOf('let tail =')).replace(/async function execute\([\s\S]*?\n}\n/, '');
      assert(!code.includes('execFile('));
    }
    return compileFunction(code + '\nreturn { ' + names + ' }', Object.keys(deps))(...Object.values(deps));
  }
  const config = load('config', {}, 'restrictPolicy,validChatId');
  const api = load('lark-cli', { execute: invoke, delay: time.sleep },
    'authStatus,searchCandidates,messages,messagesById,verifiedChats');
  const original = load('inbound', { ...config, ...api, delay: time.sleep }, 'createInbox');
  return original.createInbox(settings, time.wall);
}

function workload() {
  const roles = new Map([[self, owner]]);
  for (const type of ['active', 'cold']) {
    for (let i = 0; i < 8; i++) roles.set('oc_' + type + i, i % 2 ? sender : null);
  }
  for (let i = 0; i < 25; i++) roles.set('oc_idle' + i, null);
  const all = new Map([...roles].map(([chat_id, peer]) => [chat_id, { chat_id, external: false,
    chat_mode: peer ? 'p2p' : 'group', ...(peer ? { p2p_target_id: peer, p2p_target_type: 'user' } : {}) }]));
  const rows = [];
  function add(kind, at, chat, thread, seed = false) {
    const index = rows.length, peer = roles.get(chat);
    const attrs = { create_time: String(base + at), sender: { sender_type: 'user', id: peer ?? sender },
      ...(peer ? {} : { mentions: [{ name: 'Owner', key: '@_user_1', id: owner }] }),
      ...(thread ? { thread_id: thread } : {}), ...(kind === 'thread' ? { root_id: 'om_root' } : {}) };
    const message = row('sample' + index, chat, (peer ? '' : '@_user_1 ') + 'ask sample', attrs);
    rows.push({ message, at, kind, seed, indexed: at + 2700 + (index * 829 % 2700) });
  }
  for (let i = 0; i < 4; i++) add('self', 8000 + i * 200, self, 'omt_warm' + i, true);
  // Same 240 arrivals in all runs. The cold set never enters the first page.
  for (let i = 0; i < 60; i++) {
    for (const [k, kind] of categories.entries()) {
      const at = start + i * 10000 + k * 2350 + (i * 1793 + k * 401) % 2200;
      add(kind, at, k < 2 ? self : 'oc_' + kind + i % 8, k === 1 ? 'omt_warm' + i % 4 : undefined);
    }
  }
  return { all, rows };
}

function provider(time, dual, faulted) {
  const { all, rows } = workload();
  const stats = { calls: 0, searches: 0, throttles9499: 0, throttles99991400: 0, waiters: 0,
    peak: 0, peakSearch: 0, timeouts: 0, expired: 0 };
  const accepted = [], faults = faulted ? [[110000, 9499], [230000, 99991400], [340000, 'timeout'], [470000, 'expire']] : [];
  const recovery = [];
  let count = 0, live = 0, searches = 0, rotation = 0, lockedUntil = 0;
  const opMs = { auth: 105, messages: 190, chats: 165, search: 520, batch_query: 185, mget: 215 };
  async function invoke(_, args) {
    const op = args[0] === 'auth' ? 'auth' : args[2].split('/').at(-1);
    const params = args[6] && JSON.parse(args[6]);
    const data = args[8] && JSON.parse(args[8]);
    const at = time.now();
    assert(Object.hasOwn(opMs, op));
    const measured = at >= start && at < end;
    if (measured) stats.calls++;
    if (measured && op === 'search') stats.searches++;
    stats.peak = Math.max(stats.peak, ++live);
    if (op === 'search') stats.peakSearch = Math.max(stats.peakSearch, ++searches);
    try {
      // A second client takes the refresh lock first every 120s. Model
      // waiting on the CLI's shared file lock without rotating any secret.
      if (op !== 'auth' && at >= rotation + 120000) {
        rotation += 120000;
        lockedUntil = (dual ? rotation : at) + 1050;
      }
      if (op !== 'auth' && at < lockedUntil) {
        if (measured && (dual || live > 1)) stats.waiters++;
        await time.sleep(lockedUntil - at);
      }
      const fault = faults[0];
      const inject = fault && at >= fault[0] && (fault[1] === 'expire' ? op === 'messages' : op === 'search');
      if (inject) {
        faults.shift();
        recovery.push({ kind: fault[1], at, op });
      }
      // Assumption, not a provider quota: 24 starts/min, with 10 reserved
      // for a second process. Near-coincident starts can also be rejected.
      let limit;
      if (op === 'search') {
        while (accepted.length && accepted[0] <= at - 60000) accepted.shift();
        if (dual && at % 6000 < 150) limit = 9499;
        else if (accepted.length >= (dual ? 14 : 24)) limit = 99991400;
        else accepted.push(at);
      }
      await time.sleep(inject && fault[1] === 'timeout' ? 8000 : opMs[op] + (++count * 47 % 81));
      if (inject && fault[1] === 'expire') { stats.expired++; throw new CliError('auth_refresh'); }
      if (inject && fault[1] === 'timeout') { stats.timeouts++; throw new CliError('timeout'); }
      if (inject) limit = fault[1];
      if (limit) {
        if (measured) stats['throttles' + limit]++;
        throw classifyFailure(1, JSON.stringify({ ok: false, error: { code: limit, message: 'Too many requests' } }));
      }
      for (const item of recovery) if (item.op === op && item.ms === undefined && at > item.at) item.ms = time.now() - item.at;
      if (op === 'auth') return { appId: app, identities: { user: {
        openId: owner, status: 'ready', tokenStatus: 'valid', available: true } } };
      if (op === 'batch_query') return { items: data.chat_ids.map(id => all.get(id)) };
      if (op === 'mget') return { items: rows.filter(r => params.message_ids.includes(r.message.message_id)).map(r => r.message) };
      const visible = rows.filter(r => r.at <= at);
      if (op === 'chats') {
        const order = [...new Set([...visible.reverse().filter(r => r.kind !== 'cold').map(r => r.message.chat_id),
          ...[...all.keys()].filter(key => !key.includes('cold'))])];
        return { items: order.slice(0, params.page_size).map(chat_id => ({ chat_id })) };
      }
      if (op === 'search') {
        const { chat_type, time_range } = data.filter;
        const matches = visible.filter(r => r.indexed <= at && all.get(r.message.chat_id).chat_mode === chat_type
          && +r.message.create_time >= Date.parse(time_range.start_time)
          && (!time_range.end_time || +r.message.create_time <= Date.parse(time_range.end_time)));
        const offset = Number(params.page_token || 0);
        return { items: matches.slice(offset, offset + 35).map(({ message: { message_id, chat_id, create_time } }) =>
          ({ meta_data: { message_id, chat_id, create_time } })), has_more: matches.length > offset + 35,
        page_token: String(offset + 35) };
      }
      if (params.container_id_type === 'thread') {
        assert(!('start_time' in params || 'end_time' in params));
        return { items: visible.reverse().filter(r => r.message.thread_id === params.container_id)
          .slice(0, params.page_size).map(r => r.message) };
      }
      return { items: visible.filter(r => r.kind !== 'thread' && r.message.chat_id === params.container_id
        && +r.message.create_time >= Number(params.start_time) * 1000).map(r => r.message).slice(0, params.page_size) };
    } finally {
      live--;
      if (op === 'search') searches--;
    }
  }
  return { invoke, stats, recovery, rows };
}

// An intentionally aggressive model for comparison, never a production
// option. Every synthetic candidate is eligible. Still charge metadata,
// hydration, both identity checks and the same API and indexing delays.
function reference(time, invoke, parallel) {
  let previous = [], recent = new Map(), nextScan = 0, cursor = 0, last;
  const seen = new Set(), threads = new Set();
  const api = (method, path, params, data) => invoke(null, ['api', method, '/open-apis/im/v1/' + path,
    '--as', 'user', '--params', JSON.stringify(params), '--data', JSON.stringify(data)]);
  const auth = () => invoke(null, ['auth']);
  return async input => {
    if (last?.since === input.since && last.batch.messages.length) return last.batch;
    const deadline = time.now() + waitSec * 1000;
    const unique = new Map();
    const take = m => {
      if (m && !seen.has(m.message_id)) unique.set(m.message_id, m);
    };
    async function verify(ids) {
      const missing = [...new Set(ids)].filter(id => !(recent.get(id) > time.now()));
      if (missing.length) {
        const result = await api('POST', 'chats/batch_query', { user_id_type: 'open_id' }, { chat_ids: missing });
        for (const c of result.items) if (c.external === false) recent.set(c.chat_id, time.now() + 30000);
      }
    }
    do {
      if (nextScan > time.now()) await time.sleep(nextScan - time.now());
      nextScan = time.now() + 1500;
      await auth();
      const start_time = String(Math.floor((time.wall() - 60000) / 1000));
      async function direct(id, type = 'chat') {
        const list = await api('GET', 'messages', { container_id: id, container_id_type: type,
          ...(type === 'chat' ? { start_time } : {}), sort_type: 'ByCreateTimeDesc', page_size: type === 'chat' ? 50 : 15 });
        list.items.forEach(take);
      }
      async function active() {
        const { items } = await api('GET', 'chats', { page_size: 25, user_id_type: 'open_id',
          types: 'p2p,group', sort_type: 'ByActiveTimeDesc' });
        const order = items.map(i => i.chat_id);
        const ids = order.filter((id, i) => id !== self && previous.length
          && (previous.indexOf(id) === -1 || previous.indexOf(id) > i)).slice(0, 3);
        previous = order;
        await verify([self, ...ids]);
        await Promise.allSettled(ids.map(id => direct(id)));
      }
      async function search(chat_type) {
        const { items } = await api('POST', 'messages/search', { page_size: '35' }, { query: 'ask',
          filter: { chat_type, time_range: { start_time: new Date(time.wall() - 60000).toISOString().replace(/\.\d{3}Z$/, 'Z') } } });
        const hits = items.map(i => i.meta_data).filter(i => !seen.has(i.message_id));
        if (hits.length) {
          await verify(hits.map(h => h.chat_id));
          const data = await api('GET', 'messages/mget', { message_ids: hits.map(h => h.message_id) });
          data.items.forEach(take);
        }
      }
      const searches = parallel ? [search('group'), search('p2p')]
        : [(async () => { for (const type of ['group', 'p2p']) await search(type).catch(() => {}); })()];
      await Promise.allSettled([direct(self), ...[...threads].map(id => direct(id, 'thread')), active(), ...searches]);
      if (input.since === 'now' || unique.size) break;
    } while (time.now() < deadline);
    await auth();
    for (const m of unique.values()) {
      seen.add(m.message_id);
      if (m.thread_id) threads.add(m.thread_id);
    }
    const messages = [...unique.values()].map(m => ({ eventId: m.message_id, createdAtMs: +m.create_time }));
    const batch = { ok: true, messages, cursor: String(++cursor) };
    last = { since: input.since, batch };
    return batch;
  };
}

function quantile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? +(sorted[Math.ceil(sorted.length * p) - 1] / 1000).toFixed(2) : null;
}

async function simulate(mode, dual, faulted) {
  const time = clock();
  const { rows, invoke, stats, recovery } = provider(time, dual, faulted);
  const width = mode === 'read4' ? 4 : mode === 'read2' ? 2 : 1;
  const poll = mode === 'original' ? v010(time, invoke)
    : mode.startsWith('ref') ? reference(time, invoke, mode.endsWith('parallel-search'))
      : createInbox({ ...settings, maxReadConcurrency: width, runtime: createRuntime({
        clock: time.now, sleep: time.sleep, invoke }) }, time.wall);
  const delivered = new Set(), byId = new Map(rows.map(r => [r.message.message_id, r]));
  const samples = Object.fromEntries(categories.map(kind => [kind, []]));
  let since = 'now', duplicates = 0, replays = 0, failures = 0;
  while (time.now() < end + 120000) {
    const request = { since, waitSec, limit: 100, effectivePolicy: policy };
    let result;
    try { result = await poll(request, signal); }
    catch (error) {
      if (!(error instanceof CliError)) throw error;
      failures++;
      await time.sleep(1500);
      continue;
    }
    assert(result.ok);
    if (faulted && !replays && result.messages.length && time.now() > 70000) {
      const retry = await poll(request, signal);
      assert.deepEqual(retry, result);
      replays++;
    }
    for (const msg of result.messages) {
      const sample = byId.get(msg.eventId);
      assert(sample && time.wall() >= msg.createdAtMs);
      if (sample.seed) continue;
      if (delivered.has(msg.eventId)) { duplicates++; continue; }
      delivered.add(msg.eventId);
      samples[sample.kind].push(time.wall() - msg.createdAtMs);
    }
    since = result.cursor;
    if (time.now() >= end && delivered.size === 240) break;
    await time.sleep(30);
  }
  const missed = 240 - delivered.size;
  assert.equal(missed, 0, mode + ' missed messages');
  assert.equal(duplicates, 0, mode + ' delivered duplicates');
  if (mode.startsWith('ref')) assert(stats.peak <= 10);
  else assert(stats.peakSearch <= 1 && stats.peak <= width);
  if (faulted) {
    assert.equal(replays, 1);
    assert.equal(recovery.length, 4);
    assert(recovery.every(item => item.ms > 0));
  }
  const latency = Object.fromEntries(categories.map(k => [k, [quantile(samples[k], 0.5), quantile(samples[k], 0.95)]]));
  return { environment: dual ? 'shared' : 'solo', mode, latency, cliPerMin: stats.calls / 10, searchPerMin: stats.searches / 10,
    ...stats, missed, duplicates, replays, failures, recoverySec: recovery.map(r => r.ms == null ? null : +(r.ms / 1000).toFixed(2)) };
}

for (const faulted of [false, true]) {
  for (const dual of [true, false]) {
    for (const mode of modes) console.log(JSON.stringify({ simulation: true, faulted, ...await simulate(mode, dual, faulted) }));
  }
}
