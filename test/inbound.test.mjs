import { test } from '../support/cases.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { defaults, dm, group, owner, row, startFixture } from '../support/fixture.mjs';

async function fixture(t, config, clockMs) {
  const instance = await startFixture(config, clockMs);
  t.after(instance.close);
  return instance;
}

test('local authorization, no send and strict request scope before invoking CLI', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/status', null, { Authorization: 'wrong' })).status, 401);
  assert.equal((await f.request('/status', null, { 'X-Botmux-Plugin-Id': 'other' })).status, 403);
  const denied = await f.request('/send', {});
  assert.equal(denied.status, 405);
  assert.equal(denied.body.code, 'send_not_supported');
  assert.equal((await f.poll('now', { sessionId: 'personal-substitute:cli_other' })).status, 403);
  assert.equal((await f.poll('bad')).status, 400);
  assert.equal((await f.poll('now', { waitSec: 61 })).status, 400);
  assert.deepEqual(f.calls(), []);
  const { body } = await f.request('/status');
  assert.equal(body.ready && body.authenticated, true);
  assert.deepEqual(body.capabilities, ['status', 'inbound', 'react']);
  assert.equal(JSON.stringify(body).includes(owner), false);
});

test('requires both bound identities and all three CLI readiness fields on status and on poll', async t => {
  const f = await fixture(t);
  const good = f.fixture.auth;
  for (const change of [{ appId: 'cli_other' }, { openId: 'ou_other' }, { available: false },
    { status: 'missing' }, { tokenStatus: 'expired' }]) {
    f.fixture.auth = structuredClone(good);
    Object.assign(change.appId ? f.fixture.auth : f.fixture.auth.identities.user, change);
    f.save();
    const { body } = await f.request('/status');
    assert.equal(body.ready, false);
    assert.equal(body.authenticated, false);
    assert.equal((await f.poll('now')).body.ok, false);
  }
  assert.ok(f.calls().every(call => call.op === 'auth'));
});

test('empty allowlist never queries any chat', async t => {
  const f = await fixture(t, { allowChatIds: [] });
  assert.equal((await f.request('/status')).body.ready, false);
  assert.equal((await f.poll('now')).status, 503);
  assert.deepEqual(f.calls(), []);
});

test('a CLI account change during a read invalidates the result and the chat cache', async t => {
  const f = await fixture(t);
  const { body: cold } = await f.poll('now');
  f.fixture.rows.push(row('protected', dm, 'ask hello'));
  f.fixture.switchOwnerOnList = true;
  f.save();
  const denied = await f.poll(cold.cursor);
  assert.equal(denied.body.code, 'identity_mismatch');
  assert.equal(denied.body.messages, undefined);
  f.fixture.switchOwnerOnList = false;
  f.save();
  assert.equal((await f.poll(cold.cursor)).body.messages.length, 1);
  assert.equal(f.calls().filter(c => c.op === 'batch').length, 2);
});

test('only authenticated internal allowlisted conversations are read and cached', async t => {
  const f = await fixture(t, { allowChatIds: [dm, group, 'oc_missing', 'oc_bad', 'oc_absent'] });
  f.fixture.chats[1].external = true;
  f.fixture.chats.push({ chat_id: 'oc_missing', chat_mode: 'group' },
    { chat_id: 'oc_bad', chat_mode: 'other', external: false },
    { chat_id: 'oc_extra', chat_mode: 'p2p', external: false });
  f.save();
  const cold = await f.poll('now');
  f.fixture.rows.push(row('spoof', 'oc_extra', 'ask no', { listedIn: dm }));
  f.save();
  const next = await f.poll(cold.body.cursor);
  assert.deepEqual(next.body.messages, []);
  assert.deepEqual(f.calls().filter(c => c.op === 'list').map(c => c.id), [dm, dm]);
  assert.equal(f.calls().filter(c => c.op === 'batch').length, 1);
});

const self = { sender: { id: owner, sender_type: 'user' }, root_id: 'om_ROOT' };
const selfChat = 'oc_SELF_SYNTH';
const selfPeer = { chat_id: selfChat, chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: owner };
const selfCommand = 'ask 请只回复「测试成功」';
const discovery = { groupScope: 'all_internal', allowChatIds: [], allowOwnerPrefixedCommands: true };
const fresh = 'oc_FRESH_GROUP';
const topic = 'oc_FRESH_TOPIC';
const internal = { chat_id: fresh, chat_mode: 'group', external: false };
const mentionOwner = { key: '@_user_1', name: 'Owner', id: { open_id: owner } };
const guestAsk = (id, chat, extra) => row(id, chat, '@_user_1 ask 进度', { mentions: [mentionOwner], ...extra });
const callsFor = (f, op) => f.calls().filter(call => call.op === op);

test('all_internal requires valid settings, typed exclusions and no fixed IDs except one opted-in self DM', async t => {
  for (const patch of [{ groupScope: 'all' }, { triggerPrefixes: null },
    { triggerPrefixes: [' '] }, { excludeChatIds: null }, { excludeChatIds: ['bad'] }, { allowChatIds: [dm] },
    { allowChatIds: [selfChat, dm], allowOwnerSelfChatId: selfChat }, { allowOwnerSelfChatId: 'bad' }]) {
    const f = await fixture(t, { ...discovery, ...patch });
    assert.equal((await f.poll('now')).body.code, 'config_invalid');
    assert.deepEqual(f.calls(), []);
  }
});

test('search API rejects fractional seconds in either time bound with 99992402', t => {
  const home = mkdtempSync(join(tmpdir(), 'synthetic-search-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'fixture.json'), JSON.stringify({ ...discovery, rows: [] }));
  const search = time_range => JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL('../support/fake-cli.mjs', import.meta.url)), 'api', 'POST', '/open-apis/im/v1/messages/search',
    '--as', 'user', '--params', '{"page_size":"35"}', '--data', JSON.stringify({ query: 'ask', filter: { chat_type: 'group', time_range } }),
  ], { env: { HOME: home }, encoding: 'utf8' }));
  const start_time = '2026-12-28T00:00:00Z';
  assert.equal(search({ start_time }).code, 0);
  assert.equal(search({ start_time, end_time: '2026-12-28T08:01:00+08:00' }).code, 0);
  for (const fraction of ['2026-12-28T00:01:00.000Z', '2026-12-28T08:01:00.123+08:00']) {
    assert.equal(search({ start_time: fraction }).code, 99992402);
    assert.equal(search({ start_time, end_time: fraction }).code, 99992402);
  }
});

test('same-second search hits rely on authoritative milliseconds to distinguish both sides of the floor', async t => {
  const floor = 1_800_000_000_500;
  const f = await fixture(t, discovery, floor);
  f.fixture.chats = [internal];
  f.save();
  const { body: cold } = await f.poll('now');
  assert.deepEqual(cold.messages, []);
  f.setTime(floor + 400);
  f.fixture.rows = [row('before', fresh, selfCommand, { sender: self.sender, create_time: String(floor - 200) }),
    row('after', fresh, selfCommand, { sender: self.sender, create_time: String(floor + 200) })];
  f.fixture.hits = f.fixture.rows.map(({ message_id }) => ({
    message_id, chat_id: fresh, create_time: '1800000000', nested: true,
  }));
  f.save();
  const { body: result } = await f.poll(cold.cursor);
  assert.deepEqual(callsFor(f, 'mget').flatMap(c => c.ids), ['om_before', 'om_after']);
  assert.deepEqual(result.messages.map(m => [m.eventId, m.createdAtMs]), [['om_after', floor + 200]]);
  assert.deepEqual((await f.poll(result.cursor)).body.messages, []);
  assert.equal(callsFor(f, 'mget').length, 1);
});

test('cold search, empty polls and a 59-second delayed index hit use only their bounded windows', async t => {
  const second = 1_800_000_000_000;
  const floor = second + 123;
  const f = await fixture(t, discovery, floor);
  f.fixture.chats = [internal];
  f.fixture.hits = [{ chat_id: fresh, message_id: 'om_history', nested: true, create_time: floor - 1 }];
  f.save();
  const { body: cold } = await f.poll('now');
  assert.deepEqual(cold.messages, []);
  assert.deepEqual(callsFor(f, 'search')[0], { op: 'search', query: 'ask', start: second - 60000, end: second + 1000, offset: 0 });
  f.setTime(floor + 90000);
  const { body: empty } = await f.poll(cold.cursor);
  assert.deepEqual(empty.messages, []);
  assert.equal(callsFor(f, 'search').at(-1).start, second);
  assert.equal(callsFor(f, 'search').at(-1).end, null);
  for (const op of ['list', 'batch', 'mget']) assert.deepEqual(callsFor(f, op), []);
  f.fixture.useMessages = true;
  f.fixture.hits = [
    { message_id: 'om_history', chat_id: fresh }, { message_id: 'om_old', chat_id: fresh },
    { message_id: 'om_late', chat_id: fresh, create_time: floor + 31000, nested: true },
  ];
  f.fixture.rows = [row('history', fresh, selfCommand, { sender: self.sender, create_time: floor + 30000 }),
    row('old', fresh, selfCommand, { sender: self.sender, create_time: floor - 1 }),
    row('late', fresh, selfCommand, { sender: self.sender, create_time: floor + 31000 })];
  f.save();
  const { body: next } = await f.poll(empty.cursor);
  assert.equal(callsFor(f, 'search').at(-1).start, second + 30000);
  assert.deepEqual(next.messages.map(m => m.eventId), ['om_late']);
  assert.deepEqual(callsFor(f, 'mget')[0].ids, ['om_old', 'om_late']);
  assert.deepEqual((await f.poll(next.cursor)).body.messages, []);
  assert.equal(callsFor(f, 'batch').length, 1);
  assert.equal(callsFor(f, 'mget').length, 1);
});

test('search only hydrates verified new groups and authoritative messages with a real owner mention', async t => {
  const f = await fixture(t, { ...discovery, triggerPrefixes: ['ask', 'query'], excludeChatIds: ['oc_blocked'] });
  f.fixture.chats = [internal, { ...internal, chat_id: topic, chat_mode: 'topic' },
    { ...internal, chat_id: 'oc_external', external: true }, { chat_id: 'oc_unknown', chat_mode: 'group' },
    { ...internal, chat_id: 'oc_blocked' }, { ...selfPeer, chat_id: dm, p2p_target_id: 'ou_guest' }, selfPeer];
  f.save();
  const { body: cold } = await f.poll('now');
  f.fixture.rows = [row('owner', fresh, selfCommand, { sender: self.sender }),
    guestAsk('topic', topic, { root_id: 'om_ROOT', parent_id: 'om_PARENT', thread_id: 'omt_THREAD' }),
    row('second', fresh, 'ask 查询', { sender: self.sender }),
    ...['oc_blocked', 'oc_external', 'oc_unknown', 'oc_missing', dm, selfChat].map((id, i) => guestAsk('off' + i, id)),
    row('unmentioned', fresh, 'ask 伪提及', { mentions: [mentionOwner] }),
    guestAsk('fake', fresh, { mentions: [{ ...mentionOwner, id: 'ou_other' }] }),
    guestAsk('forward', fresh, { upper_message_id: 'om_ROOT' }), guestAsk('deleted', fresh, { deleted: true }),
    guestAsk('attachment', fresh, { has_attachments: true }), guestAsk('mismatch', dm),
    row('quote', fresh, '好的', { parent_id: 'om_ROOT', parent: { text: selfCommand }, sender: self.sender }),
    row('signed', fresh, selfCommand + defaults.ownerSendSignature, { sender: self.sender }),
    row('bare', fresh, 'ask', { sender: self.sender }), row('incomplete', fresh, 'asking 进度', { sender: self.sender })];
  f.fixture.hits = f.fixture.rows.map((m, i) => ({ message_id: m.message_id, chat_id: m.message_id === 'om_mismatch' ? fresh : m.chat_id,
    create_time: m.create_time, nested: i % 2 === 0, preview: 'ask ignored' }));
  f.fixture.extraRows = [row('unsolicited', fresh, selfCommand, { sender: self.sender })];
  f.save();
  const { body: result } = await f.poll(cold.cursor);
  assert.deepEqual(result.messages.map(m => m.eventId).sort(), ['om_owner', 'om_second', 'om_topic']);
  const reply = result.messages.find(m => m.chatId === topic);
  assert.equal(reply.chatMode, 'topic');
  assert.equal(reply.mentions[0].openId, owner);
  assert.equal(reply.rootMessageId, 'om_ROOT');
  assert.equal(reply.parentMessageId, 'om_PARENT');
  assert.equal(reply.threadId, 'omt_THREAD');
  assert.equal(reply.text, '@Owner ask 进度');
  assert.deepEqual(callsFor(f, 'search').map(c => c.query), ['ask', 'query', 'ask', 'query']);
  assert.equal(callsFor(f, 'batch')[0].ids.includes('oc_blocked'), false);
  const hydrated = callsFor(f, 'mget')[0].ids;
  assert.equal(hydrated.length, new Set(hydrated).size);
  assert.ok(hydrated.every(id => !id.startsWith('om_off')));
  assert.deepEqual(callsFor(f, 'list'), []);
  f.fixture.rows.push(guestAsk('more', fresh));
  f.fixture.hits = [{ message_id: 'om_more', chat_id: fresh }];
  f.save();
  assert.equal((await f.poll(result.cursor)).body.messages.length, 1);
  assert.equal(callsFor(f, 'batch').length, 1);
});

test('discovery rechecks internal membership after TTL and searches for owner approvals only on opt-in', async t => {
  const base = 1_800_000_000_000;
  const f = await fixture(t, { ...discovery, allowOwnerGroupDecisionCommands: true }, base);
  f.fixture.chats = [{ ...internal }];
  f.save();
  const { body: cold } = await f.poll('now');
  f.setTime(base + 1000);
  f.fixture.rows = [row('decision', fresh, '/ok', { ...self, create_time: base + 1000 }),
    row('noRoot', fresh, '/ok', { sender: self.sender, create_time: base + 1000 })];
  f.save();
  const { body: reply } = await f.poll(cold.cursor);
  assert.deepEqual(reply.messages.map(m => m.eventId), ['om_decision']);
  assert.deepEqual(callsFor(f, 'search').map(c => c.query), ['ask', '/ok', 'ask', '/ok']);
  f.setTime(base + 32000);
  f.fixture.chats[0].external = true;
  f.fixture.rows.push(row('externalNow', fresh, selfCommand, { sender: self.sender, create_time: base + 32000 }));
  f.save();
  const { body } = await f.poll(reply.cursor);
  assert.deepEqual(body.messages, []);
  assert.equal(callsFor(f, 'batch').length, 2);
  assert.deepEqual(callsFor(f, 'mget').flatMap(c => c.ids), ['om_decision', 'om_noRoot']);
  // This hit was external when discovered. A later scope change must not
  // turn it into a new internal request within the index overlap window.
  f.setTime(base + 64000);
  f.fixture.chats[0].external = false;
  f.save();
  assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
  assert.equal(callsFor(f, 'batch').length, 2);
});

test('discovery keeps only a verified self DM on the direct five-second reader', async t => {
  const base = 1_800_000_000_000;
  const f = await fixture(t, { ...discovery, allowOwnerSelfChatId: selfChat }, base);
  f.fixture.chats.push({ ...selfPeer });
  f.save();
  const { body: cold } = await f.poll('now');
  f.setTime(base + 10000);
  const { body: empty } = await f.poll(cold.cursor);
  f.fixture.rows = [row('self', selfChat, selfCommand, { sender: self.sender, create_time: base + 7500 }),
    row('guest', dm, 'ask private', { create_time: base + 7500 })];
  f.save();
  const { body } = await f.poll(empty.cursor);
  assert.deepEqual(body.messages.map(m => m.eventId), ['om_self']);
  assert.deepEqual(body.messages[0].ownerSelfChat, { chatId: selfChat, peerOpenId: owner });
  assert.ok(callsFor(f, 'list').every(c => c.id === selfChat));
  assert.equal(+callsFor(f, 'list').at(-1).start, (base + 5000) / 1000);
  assert.deepEqual(callsFor(f, 'mget'), []);
  f.setTime(base + 40000);
  f.fixture.chats.at(-1).p2p_target_type = 'bot';
  f.save();
  assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
  assert.equal(callsFor(f, 'list').length, 3);
});

test('bounded pagination, mget chunks, transient errors and unacknowledged batches preserve the cursor', async t => {
  const f = await fixture(t, discovery);
  f.fixture.chats = [internal];
  f.save();
  const { body: cold } = await f.poll('now');
  f.fixture.rows = Array.from({ length: 106 }, (_, i) => guestAsk('page' + i, fresh));
  for (const field of ['failSearch', 'failBatch', 'failMget']) {
    f.fixture[field] = true;
    f.save();
    const failed = await f.poll(cold.cursor);
    assert.equal(failed.status, 503);
    assert.equal(failed.body.cursor, undefined);
    f.fixture[field] = false;
  }
  f.save();
  const { body: first } = await f.poll(cold.cursor);
  assert.equal(first.messages.length, 100);
  assert.deepEqual(callsFor(f, 'search').slice(-3).map(c => c.offset), [0, 35, 70]);
  assert.deepEqual(callsFor(f, 'mget').slice(-3).map(c => c.ids.length), [50, 50, 5]);
  const { body: retry } = await f.poll(cold.cursor);
  assert.deepEqual(retry.messages, first.messages);
  const { body: tail } = await f.poll(retry.cursor);
  assert.equal(tail.messages.length, 5);
  assert.equal(new Set([...tail.messages, ...first.messages].map(m => m.eventId)).size, 105);
});

test('cancelling a paced page or prefix stops the wait and releases the poll slot', async t => {
  for (const paged of [true, false]) {
    const f = await fixture(t, { ...discovery, triggerPrefixes: paged ? ['ask'] : ['ask', 'query'] });
    if (paged) {
      f.fixture.pageSize = 1;
      f.fixture.hits = ['om_p1', 'om_p2'].map(message_id => ({ message_id, chat_id: fresh }));
      f.save();
    }
    await assert.rejects(f.poll('now', {}, AbortSignal.timeout(600)), { name: 'TimeoutError' });
    await delay(100);
    assert.equal(callsFor(f, 'search').length, 1);
    // Session validation has already passed. A busy slot would return 409 immediately.
    await assert.rejects(f.poll('now', {}, AbortSignal.timeout(600)), { name: 'TimeoutError' });
    // Rebuilding the baseline does not reset service-wide pacing.
    assert.equal(callsFor(f, 'search').length, 1);
    await delay(1650);
    await assert.rejects(f.poll('now', {}, AbortSignal.timeout(600)), { name: 'TimeoutError' });
    assert.equal(callsFor(f, 'search').length, 2);
  }
});

test('concurrent status and polling use serial CLI children', async t => {
  const f = await fixture(t, discovery);
  f.fixture.checkSerial = true;
  f.save();
  const [poll, status, other] = await Promise.all([f.poll('now'), f.request('/status'), f.request('/status')]);
  assert.equal(poll.body.ok && status.body.ready && other.body.ready, true);
});

test('the optional owner self chat must be a single valid allowlisted chat ID', async t => {
  for (const id of [false, [dm], 'oc_', 'oc_bad id', 'oc_not_allowed', 'ou_owner', 'oc_' + 'x'.repeat(252)]) {
    const f = await fixture(t, { allowOwnerSelfChatId: id });
    assert.equal((await f.poll('now')).body.code, 'config_invalid');
    assert.deepEqual(f.calls(), []);
  }
});

test('self chat requires both opt-ins and an internal user peer matching the bound owner', async t => {
  for (const [id, enabled, metadata] of [
    [undefined, true, {}], [null, true, {}], ['', true, {}], [selfChat, false, {}],
    [selfChat, true, { p2p_target_type: 'bot' }], [selfChat, true, { p2p_target_type: 'app' }],
    [selfChat, true, { p2p_target_id: 'ou_GUEST_SYNTH' }], [selfChat, true, { p2p_target_id: undefined }],
    [selfChat, true, { p2p_target_type: undefined }], [selfChat, true, { external: true }],
    [selfChat, true, { chat_mode: 'group' }], [selfChat, true, { chat_mode: 'topic' }],
    [selfChat, true, { external: undefined }],
  ]) {
    const f = await fixture(t, { allowOwnerSelfChatId: id, allowOwnerPrefixedCommands: enabled, allowChatIds: [selfChat] });
    f.fixture.chats = [{ ...selfPeer, ...metadata }];
    f.save();
    const { body: cold } = await f.poll('now');
    assert.equal(cold.ok, true);
    f.fixture.rows = [row('self', selfChat, selfCommand, { sender: self.sender })];
    f.save();
    assert.deepEqual((await f.poll(cold.cursor)).body.messages, []);
  }
});

test('only the configured owner self chat delivers a strict authored question once, without DM approvals or echoes', async t => {
  const other = 'oc_OTHER_SYNTH';
  const f = await fixture(t, { allowOwnerSelfChatId: selfChat, allowOwnerPrefixedCommands: true,
    allowOwnerGroupDecisionCommands: true, allowChatIds: [selfChat, dm, other] });
  f.fixture.chats = [selfPeer, { ...selfPeer, chat_id: dm, p2p_target_id: 'ou_GUEST_SYNTH' },
    { ...selfPeer, chat_id: other }, { ...selfPeer, chat_id: 'oc_denied' }];
  f.save();
  const { body: cold } = await f.poll('now');
  const ask = (id, text, extra) => row(id, selfChat, text, { sender: self.sender, ...extra });
  f.fixture.rows = [
    ask('self', selfCommand), ask('quoted', '好的', { parent_id: 'om_PROMPT', parent: { text: selfCommand } }),
    ask('ok', '/ok', { root_id: 'om_ROOT' }), ask('wrongPeer', selfCommand, { chat_id: dm }),
    ask('otherSelf', selfCommand, { chat_id: other }), ask('denied', selfCommand, { chat_id: 'oc_denied' }),
    row('guest', dm, 'ask 同事提问'), row('wrongSender', selfChat, selfCommand),
    ...['备忘', 'ask', 'ask   ', 'asking 查', 'ask:查', '记录 ask 问题',
      'ask 回显 ' + defaults.ownerSendSignature + ' 内容'].map((text, i) => ask('text' + i, text)),
    ...[{ forwarded: true }, { merge_forward: true }, { has_attachments: true }, { msg_type: 'interactive' },
      { sender: { id: owner, sender_type: 'app' } }].map((patch, i) => ask('bad' + i, selfCommand, patch)),
  ];
  f.save();
  const { body } = await f.poll(cold.cursor);
  assert.deepEqual(body.messages.map(m => m.eventId).sort(), ['om_guest', 'om_self']);
  const m = body.messages.find(m => m.eventId === 'om_self');
  assert.equal(m.chatId, selfChat);
  assert.equal(m.chatType, 'p2p');
  assert.equal(m.chatMode, 'direct');
  assert.equal(m.isExternal, false);
  assert.equal(m.text, selfCommand);
  assert.deepEqual(m.sender, { openId: owner, senderType: 'user', isSelf: true });
  assert.deepEqual(m.ownerSelfChat, { chatId: selfChat, peerOpenId: owner });
  assert.equal(body.messages.find(m => m.eventId === 'om_guest').ownerSelfChat, undefined);
  assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
  assert.ok(!f.calls().some(c => c.op === 'list' && c.id === 'oc_denied'));
});

for (const enabled of [undefined, false, true, 'true', null]) {
  test('owner prefix requires explicit boolean opt-in: ' + String(enabled), async t => {
    const f = await fixture(t, { allowOwnerPrefixedCommands: enabled });
    const cold = await f.poll('now');
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      assert.equal(cold.body.code, 'config_invalid');
      assert.deepEqual(f.calls(), []);
      return;
    }
    f.fixture.rows = [row('ask', group, 'ask 查一下测试状态', { sender: self.sender }),
      row('other', group, 'ask 查一下测试状态')];
    f.save();
    const { body } = await f.poll(cold.body.cursor);
    assert.deepEqual(body.messages.map(m => m.eventId).sort(), enabled ? ['om_ask', 'om_other'] : ['om_other']);
    assert.equal(body.messages.some(m => m.sender.isSelf), enabled === true);
    assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
  });
}

test('owner questions use only the internal topic author and this message body, alongside approvals', async t => {
  const f = await fixture(t, { allowOwnerPrefixedCommands: true, allowOwnerGroupDecisionCommands: true,
    allowChatIds: [dm, group, 'oc_external', 'oc_unknown'] });
  f.fixture.chats[1].chat_mode = 'topic';
  f.fixture.chats.push({ chat_id: 'oc_external', chat_mode: 'group', external: true },
    { chat_id: 'oc_unknown', chat_mode: 'group' }, { chat_id: 'oc_denied', chat_mode: 'group', external: false });
  f.save();
  const cold = await f.poll('now');
  const ask = (id, text, extra) => row(id, group, text, { ...self, ...extra });
  const signature = defaults.ownerSendSignature;
  f.fixture.rows = [
    ask('topic', '  Ask\n\t查一下测试状态  ', { parent_id: 'om_PARENT', thread_id: 'omt_EXAMPLE' }),
    ask('mention', '@_user_1 ask 请求', { mentions: [{ key: '@_user_1', name: 'Owner', id: owner }] }),
    ask('someone', '@_user_2 ask 请求', { mentions: [{ key: '@_user_2', name: 'Other', id: 'ou_other' }] }),
    ask('reply', '好的', { parent_id: 'om_PARENT', parent: { text: 'ask 查询' } }),
    ask('ok', '/ok'), ask('cancel', '/cancel'), ask('reject', '/reject'),
    ...['ask', 'ask   ', 'asking 查', 'ask:查', 'ask123 查', '今天聊聊 ask 怎么配', '普通消息',
      'ask ' + signature + ' 正文', 'ask 提问\n' + signature].map((body, i) => ask('no' + i, body)),
    ...[{ forwarded: true }, { is_forwarded: true }, { merge_forward: true }, { msg_type: 'merge_forward' },
      { msg_type: 'interactive' }, { sender: { id: owner, sender_type: 'app' } },
      { chat_id: dm }, { chat_id: 'oc_external' }, { chat_id: 'oc_unknown' }, { chat_id: 'oc_denied', listedIn: group }]
      .map((extra, i) => ask('blocked' + i, 'ask 查询', extra)),
  ];
  f.save();
  const { body } = await f.poll(cold.body.cursor);
  assert.deepEqual(body.messages.map(m => m.eventId).sort(), ['om_cancel', 'om_mention', 'om_ok', 'om_reject', 'om_topic']);
  assert.ok(body.messages.every(m => m.sender.isSelf && m.chatMode === 'topic' && m.rootMessageId === 'om_ROOT'));
  assert.ok(f.calls().filter(c => c.op === 'list').every(c => [dm, group].includes(c.id)));
  assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
});

test('a configured prefix cannot enable owner approvals independently of the decision flag', async t => {
  const f = await fixture(t, { allowOwnerPrefixedCommands: true, triggerPrefixes: ['ask', '/ok'] });
  const cold = await f.poll('now');
  f.fixture.rows = [row('approval', group, '/ok 12345678-abcd-efab-cdef-123456789abc', self)];
  f.save();
  assert.deepEqual((await f.poll(cold.body.cursor)).body.messages, []);
});

test('an empty prefix list or a changed login cannot allow self speech', async t => {
  const inactive = await fixture(t, { allowOwnerPrefixedCommands: true, triggerPrefixes: [] });
  assert.equal((await inactive.poll('now', { effectivePolicy: undefined })).status, 409);
  assert.deepEqual(inactive.calls(), []);
  const f = await fixture(t, { allowOwnerPrefixedCommands: true, triggerPrefixes: ['different'] });
  const cold = await f.poll('now');
  f.fixture.rows = [row('owner', group, 'ask hello', self)];
  f.save();
  const { body } = await f.poll(cold.body.cursor);
  assert.deepEqual(body.messages, []);
  f.fixture.auth.identities.user.openId = 'ou_wrong';
  f.save();
  assert.equal((await f.poll(body.cursor)).body.code, 'identity_mismatch');
});

test('baseline skips visible history, exact ask, dedup, self and signature suppression', async t => {
  const f = await fixture(t);
  f.fixture.rows.push(row('old', dm, 'ask old'));
  f.save();
  const { body: cold } = await f.poll('now');
  assert.deepEqual(cold.messages, []);
  assert.match(cold.cursor, /^v1:\d+:\d+$/);
  const m = row('dm', dm, 'ask 查一下测试状态');
  f.fixture.rows.push(m, m, row('signed', dm, 'ask reply\n' + defaults.ownerSendSignature),
    row('self', dm, 'ask owner', self), row('cmd', group, '/ok', self), row('wrong', dm, 'ask2 ignore'),
    row('late', dm, 'ask old', { create_time: '1000' }));
  f.save();
  const { body } = await f.poll(cold.cursor);
  assert.equal(body.messages.length, 1);
  assert.equal(body.messages[0].openMessageId, 'om_dm');
  assert.equal(body.messages[0].chatMode, 'direct');
  assert.equal(body.messages[0].chatType, 'p2p');
  assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
});

test('late visibility after an empty poll across seconds delivers once without replaying pre-start history', async t => {
  const f = await fixture(t, { allowChatIds: [dm] });
  const { body: cold } = await f.poll('now');
  const baseline = Number(cold.cursor.split(':')[1]);
  await delay(2400);
  const { body: empty } = await f.poll(cold.cursor);
  assert.deepEqual(empty.messages, []);
  const late = Number(empty.cursor.split(':')[1]) - 2200;
  assert.ok(late >= baseline);
  f.fixture.rows = [
    row('history', dm, 'ask history', { create_time: String(baseline - 10) }),
    row('late', dm, 'ask late', { create_time: String(late) }),
  ];
  f.save();
  const { body } = await f.poll(empty.cursor);
  assert.deepEqual(body.messages.map(m => m.openMessageId), ['om_late']);
  assert.deepEqual((await f.poll(body.cursor)).body.messages, []);
});

test('topic mention, root and parent, strict owner decisions and attachment evidence', async t => {
  const f = await fixture(t, { allowOwnerGroupDecisionCommands: true });
  f.fixture.chats[1].chat_mode = 'topic';
  f.save();
  const cold = await f.poll('now');
  const mention = { key: '@_user_1', name: 'Owner', id: owner };
  f.fixture.rows = [
    row('group', group, '@_user_1 ask check', { mentions: [mention], root_id: 'om_ROOT', parent_id: 'om_PARENT', thread_id: 'omt_TOPIC' }),
    row('ok', group, '/ok', self), row('cmd', group, '/reject 12345678-abcd-efab-cdef-123456789abc', self),
    row('bad', group, '/ok extra', self), row('rootless', group, '/ok', { ...self, root_id: undefined }),
    row('dm', dm, '/cancel', self), row('fwd', group, '/ok', { ...self, forwarded: true }),
    row('attached', group, '/ok', { ...self, has_attachments: true }),
    row('badid', group, 'ask malformed', { sender: { id: [owner], sender_type: 'user' } }),
    row('post', group, '', { msg_type: 'post', body: { content: JSON.stringify({
      content: [[{ tag: 'text', text: 'ask detail' }, { tag: 'img' }]] }) } }),
  ];
  f.save();
  const { body } = await f.poll(cold.body.cursor);
  assert.deepEqual(body.messages.map(m => m.openMessageId).sort(), ['om_cmd', 'om_group', 'om_ok', 'om_post']);
  const msg = body.messages.find(m => m.openMessageId === 'om_group');
  assert.deepEqual(msg, {
    eventId: 'om_group', providerMessageId: 'om_group', openMessageId: 'om_group', chatType: 'group', chatMode: 'topic',
    providerChatId: group, openChatId: group, chatId: group, rootMessageId: 'om_ROOT', parentMessageId: 'om_PARENT',
    threadId: 'omt_TOPIC', createdAtMs: Number(f.fixture.rows[0].create_time), text: '@Owner ask check',
    sender: { openId: 'ou_GUEST_SYNTH', senderType: 'user', isSelf: false },
    mentions: [{ openId: owner, name: 'Owner', key: '@_user_1', isSelf: true }],
    forwarded: false, hasAttachments: false, isExternal: false,
  });
  assert.ok(body.messages.find(m => m.openMessageId === 'om_ok').sender.isSelf);
  assert.ok(body.messages.find(m => m.openMessageId === 'om_post').hasAttachments);
});

test('pagination, equal timestamps and retry before acknowledgement preserve the tail', async t => {
  const f = await fixture(t);
  const first = await f.poll('now');
  f.fixture.pageSize = 1;
  const time = String(Date.now());
  f.fixture.rows = ['a', 'b', 'c'].map(id => row(id, dm, 'ask hi', { create_time: time }));
  f.fixture.failRead = true;
  f.save();
  assert.equal((await f.poll(first.body.cursor)).status, 503);
  f.fixture.failRead = false;
  f.save();
  const partial = await f.poll(first.body.cursor, { limit: 2 });
  const retry = await f.poll(first.body.cursor, { limit: 2 });
  assert.deepEqual(retry.body.messages, partial.body.messages);
  const rest = await f.poll(retry.body.cursor, { limit: 2 });
  assert.deepEqual([...partial.body.messages, ...rest.body.messages].map(m => m.eventId), ['om_a', 'om_b', 'om_c']);
});

test('long polls wait without busy looping and release on disconnect', async t => {
  const f = await fixture(t);
  const { body } = await f.poll('now');
  const signal = AbortSignal.timeout(700);
  await assert.rejects(f.poll(body.cursor, { waitSec: 20 }, signal), { name: 'TimeoutError' });
  await delay(100);
  assert.ok(f.calls().filter(c => c.op === 'list').length <= 4);
  assert.equal((await f.poll(body.cursor)).status, 200);
});

test('a message arriving during a short wait is offered before the poll finishes', async t => {
  const f = await fixture(t, { allowChatIds: [dm] });
  const { body: cold } = await f.poll('now');
  const result = f.poll(cold.cursor, { waitSec: 1 });
  await delay(400);
  f.fixture.rows.push(row('during', dm, 'ask hello'));
  f.save();
  assert.deepEqual((await result).body.messages.map(m => m.eventId), ['om_during']);
});
