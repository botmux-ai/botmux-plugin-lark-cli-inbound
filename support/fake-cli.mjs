#!/usr/bin/env node
import { existsSync, appendFileSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
const home = process.env.HOME;
const fixture = JSON.parse(readFileSync(join(home, 'fixture.json')));
const emit = value => process.stdout.write(JSON.stringify(value));
const record = value => appendFileSync(join(home, 'calls.jsonl'), JSON.stringify(value) + '\n');
if (fixture.checkSerial) {
  const lock = join(home, 'active-child');
  mkdirSync(lock);
  process.on('exit', () => rmdirSync(lock));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);
}
for (const key of Object.keys(process.env)) {
  assert.ok(!key.startsWith('BOTMUX_') && !key.startsWith('LARK_') && !/TOKEN|SECRET|BEARER/i.test(key));
}
if (args[0] === 'auth') {
  assert.deepEqual(args, ['auth', 'status', '--json']);
  if (fixture.slowExit) process.on('SIGTERM', () => setTimeout(() => process.exit(1), 400));
  record({ op: 'auth' });
  if (fixture.slowExit) await new Promise(resolve => setTimeout(resolve, 800));
  emit(fixture.auth);
} else {
  assert.equal(args[0], 'api');
  assert.deepEqual(args.slice(3, 5), ['--as', 'user']);
  const params = args.includes('--params') && JSON.parse(args[args.indexOf('--params') + 1]);
  const match = /^\/open-apis\/im\/v1\/messages\/(om_[\w-]+)\/reactions(?:\/([^/]+))?$/.exec(args[2]);
  if (match) {
    const [, messageId, encoded] = match;
    const reactionId = encoded && decodeURIComponent(encoded);
    const emojiType = !reactionId && JSON.parse(args[6]).reaction_type.emoji_type;
    const op = args[1];
    const path = join(home, 'fake-reactions.json');
    const rows = existsSync(path) ? JSON.parse(readFileSync(path)) : [];
    const save = () => writeFileSync(path, JSON.stringify(rows));
    if (op === 'POST') {
      assert.equal(reactionId, undefined);
      assert.deepEqual(args.slice(5), ['--data', JSON.stringify({ reaction_type: { emoji_type: emojiType } })]);
    } else if (op === 'DELETE') {
      assert.ok(reactionId);
      assert.equal(args.length, 5);
    }
    const seq = join(home, 'seq');
    const count = existsSync(seq) ? Number(readFileSync(seq)) + 1 : 1;
    const id = 'rx_plugin_' + count;
    record({ op, messageId, reactionId, created: op === 'POST' ? id : undefined, emojiType, at: Date.now(), as: args[4] });
    const behavior = fixture.faults?.[messageId] ?? {};
    if (behavior.delay && op === 'POST') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, behavior.delay);
    if (behavior.code || (op === 'DELETE' && behavior.deleteCode)) {
      emit({ code: behavior.code || behavior.deleteCode });
      process.exitCode = 1;
    } else if (op === 'POST') {
      writeFileSync(seq, String(count));
      rows.push({ messageId, emojiType, reactionId: id });
      save();
      emit({ code: 0, data: { reaction_id: id } });
    } else if (op === 'DELETE') {
      const found = rows.findIndex(row => row.messageId === messageId && row.reactionId === reactionId);
      if (found === -1) {
        emit({ code: 400, msg: 'Reaction does not exist' });
        process.exitCode = 1;
      } else {
        rows.splice(found, 1);
        save();
        emit({ code: 0, data: {} });
      }
    } else throw new Error('unexpected reaction list');
  } else if (args[2] === '/open-apis/im/v1/chats') {
    assert.equal(args[1], 'GET');
    assert.equal(params.sort_type, 'ByActiveTimeDesc');
    assert.equal(params.user_id_type, 'open_id');
    assert.ok(['group', 'p2p', 'p2p,group'].includes(params.types));
    assert.ok(params.page_size > 0 && params.page_size <= 100);
    record({ op: 'probe', ...params });
    if (!fixture.activeChats) {
      process.stderr.write(JSON.stringify({ ok: false, error: { type: 'authorization', subtype: 'missing_scope' } }));
      process.exitCode = 3;
    } else emit({ ok: true, data: { items: fixture.activeChats.map(chat_id => ({ chat_id })) } });
  } else if (args[2] === '/open-apis/im/v1/messages/search') {
    assert.ok(fixture.groupScope === 'all_internal' || fixture.dmScope === 'all_internal_human');
    assert.equal(args[1], 'POST');
    assert.equal(params.page_size, '35');
    const { query, filter } = JSON.parse(args[args.indexOf('--data') + 1]);
    const dual = fixture.dmScope === 'all_internal_human';
    if (filter.chat_type === 'p2p') {
      assert.ok(dual && query !== '/ok');
    } else assert.equal(filter.chat_type, 'group');
    const seconds = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;
    const { start_time, end_time } = filter.time_range;
    if (!seconds.test(start_time) || (end_time !== undefined && !seconds.test(end_time))) {
      writeFileSync(1, JSON.stringify({ code: 99992402, msg: 'field validation failed' }));
      process.exit(0);
    }
    const start = Date.parse(filter.time_range.start_time);
    const end = Date.parse(filter.time_range.end_time);
    const offset = Number(params.page_token ?? 0);
    const limit = offset + Math.min(fixture.pageSize ?? 35, 35);
    record({ op: 'search', query, start, end, offset, ...(query === '' ? { filter } : {}),
      ...(dual ? { type: filter.chat_type, at: Date.now() } : {}),
      ...(fixture.timeSearches ? { at: Date.now() } : {}) });
    if (fixture.slowSearch) await new Promise(resolve => setTimeout(resolve, 15000));
    if (fixture.searchError) {
      process.stderr.write(JSON.stringify({ ok: false, error: fixture.searchError }));
      process.exit(1);
    }
    if (fixture.failSearch) process.exit(1);
    const hits = fixture.hits ?? fixture.rows.filter(m => m.body.content.toLowerCase().includes(query.toLowerCase()))
      .map(({ chat_id, message_id, create_time }) => ({ chat_id, message_id, create_time }));
    const found = hits.filter(m => {
      if (dual && (fixture.chats.find(c => c.chat_id === m.chat_id)?.chat_mode === 'p2p') !== (filter.chat_type === 'p2p')) return false;
      if (m.query && m.query !== query) return false;
      if (m.create_time == null) return true;
      const ms = +m.create_time < 10_000_000_000 ? +m.create_time * 1000 : +m.create_time;
      return ms >= start && (!Number.isFinite(end) || ms <= end);
    });
    const entries = found.slice(offset, limit).map(m => m.nested ? { meta_data: m } : m);
    emit({ code: 0, data: { [fixture.useMessages ? 'messages' : 'items']: entries,
      has_more: limit < found.length, page_token: String(limit) } });
  } else if (args[2] === '/open-apis/im/v1/messages/mget') {
    assert.ok(fixture.groupScope === 'all_internal' || fixture.dmScope === 'all_internal_human');
    assert.equal(args[1], 'GET');
    assert.equal(params.card_msg_content_type, 'raw_card_content');
    const ids = params.message_ids;
    assert.ok(ids.length > 0 && ids.length <= 50);
    record({ op: 'mget', ids });
    if (fixture.failMget) process.exit(1);
    emit({ code: 0, data: { items: fixture.rows.filter(m => ids.includes(m.message_id)).concat(fixture.extraRows ?? []) } });
  } else if (args[1] === 'POST') {
    assert.equal(args[2], '/open-apis/im/v1/chats/batch_query');
    const { chat_ids: ids } = JSON.parse(args[args.indexOf('--data') + 1]);
    assert.ok(ids.length && ids.length <= 50);
    if (fixture.groupScope !== 'all_internal' && fixture.dmScope !== 'all_internal_human') assert.ok(ids.every(id => fixture.allowChatIds.includes(id)));
    record({ op: 'batch', ids });
    if (fixture.failBatch) process.exit(1);
    if (fixture.switchOwnerOnBatch) {
      fixture.auth.identities.user.openId = 'ou_CHANGED_SYNTH';
      writeFileSync(join(home, 'fixture.json'), JSON.stringify(fixture));
    }
    emit({ code: 0, data: { items: fixture.chats } });
  } else if (params.container_id_type === 'thread') {
    assert.deepEqual(args.slice(1, 3), ['GET', '/open-apis/im/v1/messages']);
    assert.equal(params.sort_type, 'ByCreateTimeDesc');
    assert.ok(params.page_size > 0 && params.page_size <= 50);
    assert.ok(!('start_time' in params || 'end_time' in params));
    record({ op: 'thread', ...params });
    const items = (fixture.threads?.[params.container_id] ?? []).slice(0, params.page_size);
    emit({ ok: true, data: { items }, _notice: {} });
  } else {
    assert.deepEqual(args.slice(1, 3), ['GET', '/open-apis/im/v1/messages']);
    assert.equal(params.container_id_type, 'chat');
    assert.match(params.start_time, /^\d{10}$/);
    assert.ok(params.page_size > 0);
    const id = params.container_id;
    record({ op: 'list', id, start: params.start_time });
    if (fixture.activeChats?.includes(id)) assert.equal(params.page_size, 50);
    else if (fixture.groupScope === 'all_internal') assert.equal(id, fixture.selfChat);
    else assert.ok(fixture.allowChatIds.includes(id));
    if (fixture.failRead) process.exit(1);
    if (fixture.switchOwnerOnList) {
      fixture.auth.identities.user.openId = 'ou_CHANGED_SYNTH';
      writeFileSync(join(home, 'fixture.json'), JSON.stringify(fixture));
    }
    const items = fixture.rows.filter(m => (m.listedIn ?? m.chat_id) === id && m.create_time >= params.start_time * 1000);
    const offset = Number(params.page_token ?? 0);
    const end = offset + (fixture.pageSize ?? params.page_size);
    emit({ ok: true, data: { items: items.slice(offset, end), has_more: end < items.length, page_token: String(end) } });
  }
}
