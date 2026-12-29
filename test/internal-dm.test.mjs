import { test } from '../support/cases.mjs';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { startFixture, owner, dm, row, defaults } from '../support/fixture.mjs';

const self = 'oc_SELF_TEST', guest = 'ou_GUEST_SYNTH';
const base = { groupScope: 'allowlist', dmScope: 'all_internal_human', triggerPrefixes: ['ask'],
  allowChatIds: [], allowOwnerPrefixedCommands: true, excludeChatIds: ['oc_BLOCKED'] };
const requested = { version: 1, groupScope: 'all_internal', dmScope: 'all_internal_human',
  triggerPrefixes: ['ask'], excludeChatIds: [], allowChatIds: [] };
const speaker = id => ({ sender: { id, sender_type: 'user' } });
const peer = (chat_id, patch = {}) => ({ chat_id, external: false, chat_mode: 'p2p',
  p2p_target_id: guest, p2p_target_type: 'user', ...patch });
const rejected = [
  peer('oc_EXT', { external: true }), peer('oc_APP', { p2p_target_type: 'app' }),
  peer('oc_BOT', { p2p_target_type: 'bot' }), peer('oc_NOPROOF', { external: undefined }),
  peer('oc_NOID', { p2p_target_id: undefined }), peer('oc_NOTUSER', { p2p_target_type: undefined }),
  peer('oc_BLOCKED'), peer('oc_INVALID', { p2p_target_id: 'bad' }),
];
async function setup(t, patch = {}, clock, manual = []) {
  const f = await startFixture({ ...base, ...patch }, clock, ({ reactions }) => writeFileSync(reactions, JSON.stringify(manual)));
  t.after(f.close);
  f.fixture.chats = [peer(dm), peer(self, { p2p_target_id: owner }), ...rejected];
  f.save();
  return f;
}
const ops = (f, op) => f.calls().filter(c => c.op === op);

test('internal DM discovery rejects unsafe prefixes and protects the local ceiling', async t => {
  for (const patch of [{ dmScope: 'all' }, { triggerPrefixes: null }, { triggerPrefixes: ['/ok'] },
    { allowChatIds: [dm] }, { triggerPrefixes: [''] }]) {
    const f = await setup(t, patch);
    assert.equal((await f.request('/status')).body.ready, false);
    assert.deepEqual(f.calls(), []);
  }
  const f = await setup(t, { groupScope: 'all_internal', dmScope: undefined, allowOwnerSelfChatId: self });
  const { body } = await f.request('/status');
  assert.deepEqual(body.policy, { groupScope: 'all_internal', dmScope: 'allowlist', hasSelfChat: true,
    excludedCount: 1, triggerPrefixes: [] });
  assert.equal(JSON.stringify(body).includes(self), false);
  const { body: cold } = await f.poll('now', { effectivePolicy: requested });
  f.fixture.rows = [row('ignored', dm, 'ask ask')];
  f.save();
  assert.deepEqual((await f.poll(cold.cursor, { effectivePolicy: requested })).body.messages, []);
  assert.deepEqual(ops(f, 'mget'), []);
  assert.equal((await f.request('/send', {})).status, 405);
});

test('a broad request still verifies peer direction inside the local allowlist without searching', async t => {
  const f = await setup(t, { dmScope: 'allowlist', allowChatIds: [dm] });
  const { body: cold } = await f.poll('now', { effectivePolicy: requested });
  f.fixture.rows = [row('in', dm, 'ask question'), row('out', dm, 'ask ask', speaker(owner)),
    row('other', self, 'ask ask', speaker(owner))];
  f.save();
  const { body } = await f.poll(cold.cursor, { effectivePolicy: requested });
  assert.deepEqual(body.messages.map(m => m.openMessageId), ['om_in']);
  assert.equal(body.messages[0].p2pPeer.peerOpenId, guest);
  assert.deepEqual(ops(f, 'search'), []);
});

test('incremental DM search verifies users before mget and binds direction when probing lacks scope', async t => {
  const floor = 1_800_000_000_123;
  const f = await setup(t, {}, floor);
  f.fixture.rows = [row('prior', dm, 'ask old', { create_time: floor - 10 })];
  f.save();
  const cold = (await f.poll('now')).body;
  assert.deepEqual(cold.messages, []);
  assert.equal(ops(f, 'search')[0].start, floor - 60123);
  assert.equal(ops(f, 'search')[0].end, floor + 877);
  assert.deepEqual(ops(f, 'batch'), []);
  f.setTime(floor + 90_000);
  const empty = (await f.poll(cold.cursor)).body;
  const ask = (id, chat = dm, patch = {}, text = 'ask ask') => row(id, chat, text, { create_time: floor + 31_000, ...patch });
  f.fixture.rows.push(ask('guest'), ask('out', dm, speaker(owner)), ask('self', self, speaker(owner)), ask('fake', self),
    ask('fakeSender', dm, speaker('ou_OTHER')), ask('bare', dm, {}, 'ask '), ask('colon', dm, {}, 'ask:test'),
    ask('signed', dm, {}, 'ask ' + defaults.ownerSendSignature), ask('mention', dm, {}, '@owner ask ask'),
    ...['is_ephemeral', 'is_private', 'deleted', 'recalled', 'forwarded', 'has_attachments'].map(flag => ask(flag, dm, { [flag]: true })),
    ...rejected.map(c => ask(c.chat_id, c.chat_id)));
  f.save();
  const result = (await f.poll(empty.cursor)).body;
  assert.deepEqual(result.messages.map(m => m.eventId), ['om_guest', 'om_self']);
  assert.deepEqual(result.messages.map(m => m.p2pPeer), [
    { chatId: dm, peerOpenId: guest, isExternal: false, isOwnerSelfChat: false },
    { chatId: self, peerOpenId: owner, isExternal: false, isOwnerSelfChat: true },
  ]);
  assert.deepEqual(result.messages[1].ownerSelfChat, { chatId: self, peerOpenId: owner });
  assert.equal(ops(f, 'search').at(-1).start, floor + 29877);
  assert.equal(ops(f, 'batch').flatMap(c => c.ids).includes('oc_BLOCKED'), false);
  assert.deepEqual(ops(f, 'list'), []);
  const hydrated = ops(f, 'mget').flatMap(c => c.ids);
  assert.equal(rejected.some(c => hydrated.includes('om_' + c.chat_id)), false);
  assert.deepEqual((await f.poll(result.cursor)).body.messages, []);
  assert.equal(ops(f, 'mget').length, 1);
  assert.equal(ops(f, 'search').every(s => s.type === 'p2p' && s.query === 'ask'), true);
});

test('only a real owner placeholder directly after ask carries position evidence', async t => {
  const f = await setup(t, { allowOwnerSelfChatId: self, allowChatIds: [self] });
  const cursor = (await f.poll('now')).body.cursor;
  const mention = { ...speaker(owner), mentions: [{ key: '@_user_1', name: '自己', id: { open_id: owner } }] };
  f.fixture.rows = [
    row('position', self, 'ask @_user_1 你好', mention),
    row('typed', self, 'ask @自己 你好 @_user_1', mention),
    row('post', self, '', { ...mention, msg_type: 'post', body: { content: JSON.stringify({ content: [[
      { tag: 'text', text: 'ask ' }, { tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' 你好' },
    ]] }) } }),
  ];
  f.save();
  const result = (await f.poll(cursor)).body;
  assert.deepEqual(Object.fromEntries(result.messages.map(m => [m.eventId, [m.text, !!m.mentions[0]?.afterPrefix]])), {
    om_position: ['ask @自己 你好', true], om_typed: ['ask @自己 你好 @自己', false], om_post: ['ask @自己 你好', true],
  });
});

test('dual search rotates with pacing, prioritizes a verified self read and acknowledges the overlap once', async t => {
  const f = await setup(t, { groupScope: 'all_internal', allowOwnerSelfChatId: self, allowChatIds: [self],
    triggerPrefixes: ['ask', 'other'], allowOwnerGroupDecisionCommands: true });
  const poll = since => f.poll(since, { effectivePolicy: requested }).then(r => r.body);
  const cold = await poll('now');
  f.fixture.rows = [row('self', self, 'ask ask', speaker(owner)), row('peer', dm, 'ask test')];
  f.save();
  const first = await poll(cold.cursor);
  assert.deepEqual(first.messages.map(m => m.eventId), ['om_self']);
  const second = await poll(first.cursor);
  assert.deepEqual(second.messages.map(m => m.eventId), ['om_peer']);
  assert.deepEqual(ops(f, 'mget').flatMap(c => c.ids), ['om_peer']);
  const searches = ops(f, 'search');
  assert.deepEqual(searches.map(s => s.type), ['group', 'p2p', 'p2p']);
  for (let i = 1; i < searches.length; i++) assert.ok(searches[i].at - searches[i-1].at >= 2450);
  assert.ok(searches.every(s => s.query === 'ask'));
  assert.ok(ops(f, 'list').every(s => s.id === self));
});

test('core restrictions can only narrow DM searches, prefixes and exclusions', async t => {
  const f = await setup(t);
  const poll = (since, patch) => f.poll(since, { effectivePolicy: { ...requested, ...patch } }).then(r => r.body);
  const cold = await poll('now', { dmScope: 'owner_self_only' });
  f.fixture.rows = [row('peer', dm, 'ask test'), row('excluded', 'oc_BLOCKED', 'ask test')];
  f.save();
  for (const patch of [{ dmScope: 'owner_self_only' }, { dmScope: 'disabled' }]) {
    assert.deepEqual((await poll(cold.cursor, patch)).messages, []);
  }
  assert.deepEqual(ops(f, 'search'), []);
  assert.deepEqual((await poll(cold.cursor, { triggerPrefixes: ['other'] })).messages, []);
  assert.equal(ops(f, 'search').at(-1).query, 'other');
  assert.deepEqual((await poll(cold.cursor, { excludeChatIds: [dm] })).messages, []);
  assert.deepEqual(ops(f, 'batch'), []);
  assert.equal((await poll(cold.cursor, { version: 2 })).ok, false);
  assert.deepEqual((await poll(cold.cursor, {})).messages.map(m => m.eventId), ['om_peer']);
});

test('DM pagination stops after three pages and conflicting IDs never hydrate', async t => {
  const f = await setup(t);
  const cold = (await f.poll('now')).body;
  f.fixture.pageSize = 2;
  f.fixture.rows = Array.from({ length: 7 }, (_, i) => row('p' + i, dm, 'ask query'));
  f.fixture.rows[1] = row('p0', self, 'ask query', speaker(owner));
  f.save();
  const out = (await f.poll(cold.cursor)).body;
  assert.deepEqual(out.messages.map(m => m.eventId), ['om_p2', 'om_p3', 'om_p4', 'om_p5']);
  const pages = ops(f, 'search').slice(1);
  assert.deepEqual(pages.map(s => s.offset), [0, 2, 4]);
  assert.ok(pages[2].at - pages[1].at >= 2450 && pages[1].at - pages[0].at >= 2450);
  assert.equal(ops(f, 'mget')[0].ids.includes('om_p0'), false);
});

test('authenticated peer reactions preserve manual handles and exclude external, bot and blocked DMs', async t => {
  const messageId = 'om_DM';
  const manual = [{ messageId, emojiType: 'OnIt', reactionId: 'manual' }];
  const f = await setup(t, {}, undefined, manual);
  const react = patch => f.request('/react', { platform: 'lark', chatId: dm, messageId, turnKey: 'question',
    action: 'add', emojiType: 'OnIt', ...patch });
  for (const chat of rejected) assert.equal((await react({ chatId: chat.chat_id })).status, 403);
  const added = (await react({})).body;
  assert.equal(statSync(f.ledger).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(f.ledger))[0].reactionId, added.reactionId);
  assert.equal((await react({ action: 'remove', reactionId: added.reactionId })).status, 200);
  for (let i = 0; i < 2; i++) assert.equal((await react({ emojiType: 'DONE' })).status, 200);
  assert.deepEqual(ops(f, 'POST').map(c => c.emojiType), ['OnIt', 'DONE']);
  assert.deepEqual(ops(f, 'DELETE').map(c => c.reactionId), [added.reactionId]);
  assert.deepEqual(f.remaining().filter(c => c.emojiType === 'OnIt'), manual);
});
