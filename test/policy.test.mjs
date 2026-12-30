import assert from 'node:assert/strict';
import { test } from '../support/cases.mjs';
import { dm, group, defaults, owner, row, startFixture } from '../support/fixture.mjs';

const self = 'oc_example_self';
const personal = { chat_id: self, chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: owner };
const mine = { sender: { id: owner, sender_type: 'user' } };
const mention = { key: '@_user_1', name: 'Owner', id: owner };
const ask = (key, text, patch = {}) => row(key, group, '@_user_1 ' + text, { mentions: [mention], ...patch });
const ids = result => result.body.messages.map(m => m.eventId).sort();
const botmux397 = { version: 1, groupScope: 'all_internal', dmScope: 'all_internal_human',
  excludeChatIds: [], triggerPrefixes: ['ask'] };

async function setup(t, options = {}) {
  const f = await startFixture({ allowChatIds: [dm, group, self], allowOwnerSelfChatId: self,
    allowOwnerPrefixedCommands: true, ...options });
  t.after(f.close);
  f.fixture.chats.push(personal);
  f.save();
  return f;
}

test('only a complete and well typed v1 policy can start reads, even with a legacy local prefix', async t => {
  const f = await setup(t);
  const invalid = [null, undefined, {}, { ...f.policy, version: 2 }, { ...f.policy, groupScope: 'any' }];
  for (const key of Object.keys(f.policy)) {
    if (key !== 'allowChatIds') invalid.push({ ...f.policy, [key]: undefined });
    invalid.push({ ...f.policy, [key]: 7 });
  }
  for (const allowChatIds of [null, 'oc_1', 0, {}, [''], ['bad'], [group, null], [dm, 'bad']]) {
    invalid.push({ ...botmux397, allowChatIds }, { ...f.policy, allowChatIds });
  }
  for (const key of ['groupRequirePrefix', 'dmRequirePrefix']) {
    for (const val of [null, 'false', 0, []]) invalid.push({ ...f.policy, [key]: val });
  }
  for (const key of ['groupTriggerPrefixes', 'dmTriggerPrefixes', 'triggerPrefixes']) {
    for (const val of [null, 'hello', ['a b'], ['\u0000'], ['\u200b'], ['/Ok'], ['/cancel'], [false]]) {
      invalid.push({ ...f.policy, [key]: val });
    }
  }
  for (const effectivePolicy of invalid) {
    const result = await f.poll('now', { effectivePolicy });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'invalid_policy');
  }
  assert.equal(f.calls().length, 0);
});

test('Botmux 3.97.0 discovers only verified, prefixed questions once without a shared allowlist', async t => {
  const f = await setup(t, { groupScope: 'all_internal', dmScope: 'all_internal_human',
    allowChatIds: [], allowOwnerSelfChatId: '', allowOwnerPrefixedCommands: false,
    triggerPrefixes: ['bmask'], minSearchSpacingMs: 1000 });
  const poll = since => f.poll(since, { effectivePolicy: botmux397 });
  const cold = await poll('now');
  assert.equal(cold.status, 200);
  f.fixture.chats.push({ chat_id: 'oc_external', chat_mode: 'group', external: true });
  const question = ask('group', 'ask 你好');
  const peer = row('peer', dm, 'ask 你好');
  f.fixture.rows = [question, question, peer, peer, row('outgoing', dm, 'ask 你好', mine),
    ask('old', 'bmask 你好'), ask('bare', '你好'), ask('empty', 'ask'), row('prefix', group, 'ask'),
    row('noAt', group, 'ask 你好'),
    ask('external', 'ask 你好', { chat_id: 'oc_external' }),
    ask('app', 'ask 你好', { sender: { id: 'ou_example_app', sender_type: 'app' } }),
    ask('bad', 'ask 你好', { sender: { id: 'invalid', sender_type: 'user' } })];
  // Force even nonmatching hits through the authoritative message checks.
  f.fixture.hits = f.fixture.rows.map(({ chat_id, message_id }) => ({ chat_id, message_id }));
  f.save();
  const direct = await poll(cold.body.cursor);
  assert.deepEqual(ids(direct), ['om_peer']);
  assert.deepEqual(await poll(cold.body.cursor), direct);
  const chat = await poll(direct.body.cursor);
  assert.deepEqual(ids(chat), ['om_group']);
  const next = await poll(chat.body.cursor);
  assert.deepEqual(ids(next), []);
  assert.deepEqual(ids(await poll(next.body.cursor)), []);
  assert(f.calls().filter(c => c.op === 'search').every(c => c.query === 'ask'));
  const hydrated = f.calls().filter(c => c.op === 'mget').flatMap(c => c.ids);
  assert(hydrated.includes('om_bare') && !hydrated.includes('om_external'));
  assert.equal((await f.request('/send', {})).status, 405);
});

test('omitted and empty host lists close only allowlisted scenes and never widen local access', async t => {
  const f = await setup(t);
  const other = 'oc_elsewhere';
  f.fixture.chats.push({ chat_id: other, chat_mode: 'group', external: false });
  async function check(patch, expected) {
    const effectivePolicy = { ...botmux397, ...patch };
    f.fixture.rows = [];
    f.save();
    const cold = await f.poll('now', { effectivePolicy });
    assert.equal(cold.status, 200);
    f.fixture.rows = [ask('group', 'ask 你好'), ask('outside', 'ask 你好', { chat_id: other }),
      row('peer', dm, 'ask 你好'), row('self', self, 'ask 你好', mine)];
    f.save();
    assert.deepEqual(ids(await f.poll(cold.body.cursor, { effectivePolicy })), expected);
  }
  await check({}, ['om_group', 'om_peer', 'om_self']);
  await check({ excludeChatIds: [group] }, ['om_peer', 'om_self']);
  await check({ dmScope: 'disabled' }, ['om_group']);
  await check({ dmScope: 'owner_self_only' }, ['om_group', 'om_self']);
  await check({ dmScope: 'owner_self_only', excludeChatIds: [self] }, ['om_group']);
  await check({ dmScope: 'owner_self_only', allowChatIds: [] }, ['om_group']);
  await check({ groupScope: 'allowlist', dmScope: 'allowlist', allowChatIds: [dm, other] }, ['om_peer']);
  for (const list of [{}, { allowChatIds: [] }]) {
    await check({ ...list, groupScope: 'allowlist' }, ['om_peer', 'om_self']);
    await check({ ...list, dmScope: 'allowlist' }, ['om_group']);
    await check({ ...list, groupScope: 'allowlist', dmScope: 'allowlist' }, []);
    await check({ ...list, groupScope: 'allowlist', dmScope: 'owner_self_only' }, []);
    await check({ ...list, groupScope: 'allowlist', dmScope: 'disabled' }, []);
    await check({ ...list, groupScope: 'disabled', dmScope: 'allowlist' }, []);
  }
  assert(!f.calls().some(c => c.op === 'probe' || c.op === 'search' || c.id === other || c.ids?.includes(other)));
});

test('self-only DMs without host IDs still require a local pin, opt-in and verified self', async t => {
  const effectivePolicy = { ...botmux397, groupScope: 'disabled', dmScope: 'owner_self_only' };
  for (const patch of [{ allowOwnerSelfChatId: '' }, { allowOwnerPrefixedCommands: false }, { allowOwnerSelfChatId: dm }]) {
    const f = await setup(t, patch);
    const cold = await f.poll('now', { effectivePolicy });
    f.fixture.rows = [row('peer', dm, 'ask 你好'), row('self', self, 'ask 你好', mine)];
    f.save();
    assert.deepEqual(ids(await f.poll(cold.body.cursor, { effectivePolicy })), []);
    assert(!f.calls().some(c => c.op === 'list' || c.op === 'search'));
  }
});

test('host words replace legacy words and scene arrays override only their scene, without widening local scope', async t => {
  for (const triggerPrefixes of [undefined, [], ['old']]) {
    const f = await setup(t, { triggerPrefixes });
    const policy = { ...f.policy, groupScope: 'all_internal', dmScope: 'all_internal_human',
      triggerPrefixes: ['New'], groupTriggerPrefixes: ['Group'], allowChatIds: [] };
    const poll = since => f.poll(since, { effectivePolicy: policy });
    const cursor = (await poll('now')).body.cursor;
    f.fixture.rows = [ask('group', 'GROUP question'), ask('gwrong', 'New ignored'), row('peer', dm, 'new question'),
      row('wrong', dm, 'old ignored'), row('out', 'oc_elsewhere', 'new elsewhere')];
    f.save();
    assert.deepEqual(ids(await poll(cursor)), ['om_group', 'om_peer']);
    assert(!f.calls().some(c => ['probe', 'search'].includes(c.op) || c.id === 'oc_elsewhere'));
  }
});

test('independent scene switches and explicit empty scene arrays support selective bare questions', async t => {
  for (const [patch, expected] of [
    [{}, []], [{ groupRequirePrefix: false }, ['om_g']], [{ dmRequirePrefix: false }, ['om_d', 'om_s']],
    [{ groupRequirePrefix: false, dmRequirePrefix: false }, ['om_d', 'om_g', 'om_s']],
    [{ triggerPrefixes: [], groupRequirePrefix: true, dmRequirePrefix: true }, ['om_d', 'om_g', 'om_s']],
    [{ triggerPrefixes: [], dmTriggerPrefixes: ['ask'] }, ['om_g']],
    [{ groupTriggerPrefixes: [], dmTriggerPrefixes: ['ask'] }, ['om_g']],
    [{ triggerPrefixes: [], dmScope: 'disabled', excludeChatIds: [group] }, []],
  ]) {
    const f = await setup(t);
    const poll = since => f.poll(since, { effectivePolicy: { ...f.policy, ...patch } });
    const cursor = (await poll('now')).body.cursor;
    f.fixture.rows = [ask('g', 'question'), row('d', dm, 'question'), row('s', self, 'question', mine),
      row('miss', group, 'question'), row('forged', group, '@Owner question', { mentions: [mention] }),
      ask('wrong', 'question', { mentions: [{ ...mention, id: 'ou_other' }] }),
      ask('fake', 'question', { msg_type: 'post', body: { content: JSON.stringify({ content: [
        [{ tag: 'text', text: '@_user_1 question' }]] }) } }),
      ask('bare', ''), ask('cmd', '/ok'), row('echo', self, 'reply ' + defaults.ownerSendSignature, mine),
      row('out', dm, 'question', mine), row('denied', self, 'question'), row('approval', self, '/ok', mine),
      ...['deleted', 'recalled', 'is_private', 'is_ephemeral', 'is_forwarded', 'merge_forward', 'has_attachments']
        .map(flag => row(flag, dm, 'question', { [flag]: true }))];
    f.save();
    const batch = await poll(cursor);
    assert.deepEqual(ids(batch), expected);
    assert.deepEqual(ids(await poll(batch.body.cursor)), []);
  }
});

test('bare self requests require a pin, opt-in and a nonempty echo marker', async t => {
  for (const patch of [{ ownerSendSignature: '' }, { allowOwnerPrefixedCommands: false }, { allowOwnerSelfChatId: '' }]) {
    const f = await setup(t, { ...patch, triggerPrefixes: [] });
    const cursor = (await f.poll('now')).body.cursor;
    f.fixture.rows = [row('question', self, 'question', mine)];
    f.save();
    assert.deepEqual(ids(await f.poll(cursor)), []);
  }
});

test('bare discovery uses bounded group mention and DM time filters and rechecks every hydrated row', async t => {
  const f = await setup(t, { groupScope: 'all_internal', dmScope: 'all_internal_human',
    triggerPrefixes: [], allowChatIds: [self], minSearchSpacingMs: 1000 });
  const cursor = (await f.poll('now')).body.cursor;
  f.fixture.rows = [ask('g', 'question'), row('spoof', group, 'question'), row('dm', dm, 'question'),
    row('fake', dm, 'question', mine), ask('forward', 'question', { forwarded: true })];
  f.save();
  const peer = await f.poll(cursor);
  assert.deepEqual(ids(peer), ['om_dm']);
  assert.deepEqual(ids(await f.poll(peer.body.cursor)), ['om_g']);
  const searches = f.calls().filter(c => c.op === 'search');
  assert.equal(searches.length, 4);
  for (const s of searches) {
    assert.equal(s.query, '');
    assert.equal(s.filter.is_at_me, s.type === 'group' ? true : undefined);
    assert(s.end > s.start && s.end - s.start <= 121000);
  }
});

test('bare active and thread reads use the same checks, reject mismatched parents and purge on login change', async t => {
  const f = await setup(t, { groupScope: 'all_internal', dmScope: 'all_internal_human',
    triggerPrefixes: ['old'], allowChatIds: [self], minSearchSpacingMs: 1000 });
  f.fixture.activeChats = [self, group, dm];
  f.save();
  const poll = since => f.poll(since, { effectivePolicy: { ...f.policy, groupTriggerPrefixes: [], dmTriggerPrefixes: [] } });
  const cursor = (await poll('now')).body.cursor;
  f.fixture.activeChats = [group, dm, self];
  f.fixture.rows = [ask('g', 'question', { thread_id: 'omt_group' }), row('d', dm, 'question', { thread_id: 'omt_dm' })];
  f.save();
  const direct = await poll(cursor);
  assert.deepEqual(ids(direct), ['om_d', 'om_g']);
  f.fixture.threads = {
    omt_group: [ask('follow', 'reply', { chat_id: undefined }), row('wrong', group, 'reply'),
      ask('forged', 'reply', { thread_id: 'omt_dm' }), ask('fwd', 'reply', { forwarded: true })],
    omt_dm: [row('dfollow', undefined, 'reply'), row('out', dm, 'reply', mine), row('mismatch', group, 'reply')],
  };
  f.save();
  const hot = await poll(direct.body.cursor);
  assert.deepEqual(ids(hot), ['om_dfollow', 'om_follow']);
  assert.equal(f.calls().filter(c => c.op === 'thread').length, 2);
  f.fixture.auth.identities.user.openId = 'ou_other';
  f.save();
  assert.equal((await poll(hot.body.cursor)).body.code, 'identity_mismatch');
  f.fixture.auth.identities.user.openId = owner;
  f.save();
  assert.deepEqual(ids(await poll(hot.body.cursor)), []);
  assert.equal(f.calls().filter(c => c.op === 'thread').length, 2);
});
