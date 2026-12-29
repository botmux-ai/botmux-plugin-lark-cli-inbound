import { test } from '../support/cases.mjs';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { startFixture, defaults, dm, group, owner } from '../support/fixture.mjs';

const topic = 'oc_TOPIC_SYNTH';
const messageId = 'om_QUESTION';
const manual = { messageId, reactionId: 'rx_manual_existing', emojiType: 'OnIt' };
const input = { platform: 'lark', chatId: group, messageId, emojiType: 'OnIt', action: 'add', turnKey: 'test-1' };
const operations = f => f.calls().filter(c => ['POST', 'DELETE', 'GET'].includes(c.op));
const ledger = f => JSON.parse(readFileSync(f.ledger));
async function fixture(t, options = {}, prepare, clockMs) {
  const f = await startFixture(options, clockMs, setup => {
    writeFileSync(setup.reactions, JSON.stringify([manual]));
    prepare?.(setup);
  });
  t.after(f.close);
  f.react = (patch, signal) => f.request('/react', { ...input, ...patch }, {}, signal);
  return f;
}
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await delay(25);
  }
  assert.fail('expected state transition did not arrive');
}

test('loopback authorization, strict request fields, no body send or unknown emoji', async t => {
  const f = await fixture(t);
  const manifest = JSON.parse(readFileSync(new URL('../dist/im-user-bridge/index.json', import.meta.url)));
  assert.deepEqual(manifest.capabilities, ['status', 'inbound', 'react']);
  assert.equal(manifest.endpoints.react, '/react');
  assert.equal(manifest.endpoints.send, undefined);
  assert.equal((await f.request('/send', input)).status, 405);
  assert.equal((await f.request('/react', input, { Authorization: 'bad' })).status, 401);
  assert.equal((await f.request('/react', input, { 'X-Botmux-Plugin-Id': 'wrong' })).status, 403);
  for (const patch of [{ emojiType: 'HEART' }, { emojiType: ['OnIt'] }, { action: 'delete' }, { action: undefined },
    { reactionId: 'rx_unexpected' }, { action: 'remove', reactionId: '..' }, { action: 'remove', reactionId: '' },
    { turnKey: '../unsafe' }, { turnKey: '' }, { turnKey: null }, { platform: 'unknown' }, { messageId: 'om_/bad' },
    { chatId: 'oc_bad ' }, { chatId: ['oc_group'] }]) assert.equal((await f.react(patch)).status, 400);
  assert.deepEqual(f.calls(), []);
  const { body } = await f.request('/status');
  assert.deepEqual(body.capabilities, manifest.capabilities);
  assert.deepEqual(body.features, { react: true });
});

for (const groupScope of ['all_internal', 'allowlist']) {
  test(groupScope + ' allows only verified self, group and topic with exact user reaction handles', async t => {
    const f = await fixture(t, { groupScope, allowOwnerPrefixedCommands: true, allowOwnerSelfChatId: dm,
      allowChatIds: groupScope === 'all_internal' ? [dm] : [dm, group, topic] });
    Object.assign(f.fixture.chats[0], { p2p_target_type: 'user', p2p_target_id: owner });
    f.fixture.chats.push({ chat_id: topic, chat_mode: 'topic', external: false });
    f.save();
    for (const [i, chatId] of [group, dm, topic].entries()) {
      const target = { chatId, messageId: i ? 'om_TEST_' + i : messageId, turnKey: 'question-' + i };
      const [a, b] = await Promise.all([f.react(target), f.react(target)]);
      assert.deepEqual(a.body, { ok: true, reactionId: 'rx_plugin_' + (i * 2 + 1) });
      assert.deepEqual(b.body, a.body);
      assert.equal(statSync(f.ledger).mode & 0o777, 0o600);
      const [row] = ledger(f);
      assert.deepEqual(row, { ...target, reactionId: a.body.reactionId, emojiType: 'OnIt', createdAtMs: row.createdAtMs,
        appId: defaults.expectedAppId, ownerOpenId: owner });
      assert.ok(Number.isSafeInteger(row.createdAtMs));
      const remove = { ...target, action: 'remove', reactionId: a.body.reactionId };
      assert.deepEqual((await f.react(remove)).body, { ok: true });
      assert.deepEqual(ledger(f), []);
      assert.deepEqual((await f.react(target)).body, { ok: true });
      const finish = { ...target, emojiType: 'DONE' };
      const done = await f.react(finish);
      assert.deepEqual((await f.react(finish)).body, done.body);
      assert.equal(done.body.ok, true);
      assert.deepEqual(ledger(f), []);
      assert.deepEqual(operations(f).filter(c => c.messageId === target.messageId).map(c => [c.op, c.reactionId || c.emojiType, c.as]),
        [['POST', 'OnIt', 'user'], ['DELETE', a.body.reactionId, 'user'], ['POST', 'DONE', 'user']]);
    }
    assert.deepEqual(f.remaining().filter(row => row.emojiType === 'OnIt'), [manual]);
  });

  test(groupScope + ' rejects exclusions, unknown/external chats, peers, bots, ambiguous self and login switches', async t => {
    const blocked = 'oc_BLOCKED', external = 'oc_EXTERNAL', unknown = 'oc_UNKNOWN', peer = 'oc_PEER';
    const f = await fixture(t, { groupScope, allowOwnerPrefixedCommands: true, allowOwnerSelfChatId: dm,
      allowChatIds: groupScope === 'all_internal' ? [dm] : [dm, group, blocked, external, unknown, peer], excludeChatIds: [blocked] });
    f.fixture.chats.push({ chat_id: blocked, chat_mode: 'group', external: false },
      { chat_id: external, chat_mode: 'topic', external: true },
      { chat_id: peer, chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: owner });
    f.save();
    assert.equal((await f.react({ chatId: blocked })).status, 403);
    if (groupScope === 'allowlist') assert.equal((await f.react({ chatId: topic })).status, 403);
    assert.equal(f.calls().length, 0);
    for (const chatId of [external, unknown, peer, dm]) assert.equal((await f.react({ chatId })).status, 403);
    for (const [type, id] of [['user', 'ou_OTHER'], ['bot', owner]]) {
      Object.assign(f.fixture.chats[0], { p2p_target_type: type, p2p_target_id: id });
      f.save();
      assert.equal((await f.react({ chatId: dm })).status, 403);
    }
    const auth = structuredClone(f.fixture.auth);
    for (const change of [{ available: false }, { status: 'busy' }, { tokenStatus: 'expired' }, { openId: 'ou_OTHER' }]) {
      f.fixture.auth = structuredClone(auth);
      Object.assign(f.fixture.auth.identities.user, change);
      f.save();
      assert.equal((await f.react({})).status, 403);
    }
    f.fixture.auth = { ...auth, appId: 'cli_other' };
    f.save();
    assert.equal((await f.react({})).status, 403);
    assert.deepEqual(operations(f), []);
  });
}

test('unowned remove never lists, guesses or falls back from a supplied foreign handle', async t => {
  const f = await fixture(t);
  const id = (await f.react({})).body.reactionId;
  for (const patch of [{ reactionId: manual.reactionId }, { reactionId: id, messageId: 'om_OTHER', turnKey: undefined },
    { reactionId: id, emojiType: 'DONE', turnKey: undefined }, { reactionId: id, turnKey: 'different' },
    { turnKey: 'different' }, { turnKey: undefined }]) {
    assert.deepEqual((await f.react({ action: 'remove', ...patch })).body, { ok: true });
  }
  assert.equal(operations(f).length, 1);
  assert.deepEqual((await f.react({ action: 'remove' })).body, { ok: true });
  assert.deepEqual(operations(f).map(c => c.op), ['POST', 'DELETE']);
  assert.deepEqual(f.remaining(), [manual]);
});

test('preemptive remove suppresses a late OnIt', async t => {
  const f = await fixture(t);
  await f.react({ action: 'remove' });
  await f.react({});
  assert.deepEqual(operations(f), []);
});

test('overlap and disconnected client never leave a late OnIt', async t => {
  const f = await fixture(t);
  f.fixture.faults = { [messageId]: { delay: 250 } };
  f.save();
  const ac = new AbortController();
  const pending = f.react({ turnKey: 'aborted' }, ac.signal);
  await until(() => operations(f).length === 1);
  ac.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await until(() => operations(f).length === 2 && !ledger(f).length);
  const pending2 = f.react({ turnKey: 'overlap' });
  await until(() => operations(f).length === 3);
  await Promise.all([pending2, f.react({ turnKey: 'overlap', action: 'remove' })]);
  assert.deepEqual(operations(f).map(c => c.op), ['POST', 'DELETE', 'POST', 'DELETE']);
  assert.deepEqual(f.remaining(), [manual]);
});

test('status, poll, verification and react share one CLI process queue', async t => {
  const f = await fixture(t);
  f.fixture.checkSerial = true;
  f.save();
  const responses = await Promise.all([f.poll('now'), f.request('/status'), f.react({}), f.react({ action: 'remove' })]);
  assert.ok(responses.every(r => r.body.ok));
  assert.deepEqual(operations(f).map(c => c.op), ['POST', 'DELETE']);
});

test('a cancelled probe holds its CLI slot until the child has exited', async t => {
  const f = await fixture(t);
  f.fixture.checkSerial = true;
  f.fixture.slowExit = true;
  f.save();
  const ac = new AbortController();
  const probe = f.request('/status', undefined, {}, ac.signal);
  await until(() => f.calls().some(c => c.op === 'auth'));
  f.fixture.slowExit = false;
  f.save();
  ac.abort();
  await assert.rejects(probe, { name: 'AbortError' });
  assert.equal((await f.react({})).body.ok, true);
  assert.deepEqual(operations(f).map(c => c.op), ['POST']);
});

test('a login change during chat verification prevents both writes', async t => {
  const f = await fixture(t);
  const { reactionId } = (await f.react({})).body;
  f.fixture.switchOwnerOnBatch = true;
  f.save();
  assert.equal((await f.react({ action: 'remove', reactionId })).status, 403);
  assert.equal(ledger(f)[0].reactionId, reactionId);
  f.save();
  assert.equal((await f.react({ messageId: 'om_ANOTHER' })).status, 403);
  assert.deepEqual(operations(f).map(c => c.op), ['POST']);
});

test('restart sweeps only fresh owned OnIt records, spaces writes and treats missing handles as removed', async t => {
  const now = 1_800_000_000_000;
  const base = { messageId, chatId: group, emojiType: 'OnIt', appId: defaults.expectedAppId,
    ownerOpenId: owner, createdAtMs: now - 100, turnKey: 'old' };
  const stale = { ...base, reactionId: 'rx_previous' };
  const rows = [stale, { ...base, reactionId: 'rx_missing', turnKey: 'gone' },
    { ...base, reactionId: 'rx_other_app', appId: 'cli_other' },
    { ...base, reactionId: 'rx_other_owner', ownerOpenId: 'ou_OTHER' },
    { ...base, reactionId: 'rx_expired', createdAtMs: now - 86_400_001 },
    { ...base, reactionId: 'rx_done', emojiType: 'DONE' }];
  const f = await fixture(t, {}, ({ ledger, reactions }) => {
    writeFileSync(ledger, JSON.stringify(rows));
    writeFileSync(reactions, JSON.stringify([manual, ...rows.filter(r => r.reactionId !== 'rx_missing')]));
  }, now);
  const live = await f.react({ turnKey: 'live', messageId: 'om_NEW' });
  assert.equal(live.body.ok, true);
  await until(() => ledger(f).every(r => !['rx_missing', 'rx_previous', 'rx_expired'].includes(r.reactionId)));
  const deletes = operations(f).filter(c => c.op === 'DELETE');
  assert.deepEqual(deletes.map(c => c.reactionId), ['rx_previous', 'rx_missing']);
  assert.ok(deletes[1].at - deletes[0].at >= 1000);
  assert.ok(f.remaining().some(r => r.reactionId === live.body.reactionId));
  assert.ok(f.remaining().some(r => r.reactionId === manual.reactionId));
  assert.ok(f.calls().every(c => ['auth', 'batch', 'POST', 'DELETE'].includes(c.op)));
});

for (const fault of [{ code: 9499 }, { code: 500 }, { delay: 8000 }]) {
  test('one bounded write and no retry on ' + (fault.code ?? 'timeout'), async t => {
    const f = await fixture(t);
    f.fixture.faults = { [messageId]: fault };
    f.save();
    assert.equal((await f.react({})).status, 503);
    assert.equal(operations(f).length, 1);
    assert.deepEqual(f.remaining(), [manual]);
  });
}

test('login or group changes after add never permit deletion, failed DELETE retains the handle', async t => {
  const f = await fixture(t);
  const { body } = await f.react({});
  const remove = { action: 'remove', reactionId: body.reactionId };
  f.fixture.auth.identities.user.openId = 'ou_CHANGED';
  f.save();
  assert.equal((await f.react(remove)).status, 403);
  f.fixture.auth.identities.user.openId = owner;
  f.fixture.chats[1].external = true;
  f.save();
  assert.equal((await f.react(remove)).status, 403);
  assert.equal(operations(f).length, 1);
  f.fixture.chats[1].external = false;
  f.fixture.faults = { [messageId]: { deleteCode: 9499 } };
  f.save();
  assert.equal((await f.react(remove)).status, 503);
  assert.equal(ledger(f)[0].reactionId, body.reactionId);
  assert.deepEqual(operations(f).map(c => c.op), ['POST', 'DELETE']);
  assert.deepEqual((await f.react({})).body, { ok: true });
  assert.equal(operations(f).length, 2);
});

test('a remove disconnected behind a slow add still resolves its exact ownership', async t => {
  const f = await fixture(t);
  f.fixture.faults = { [messageId]: { delay: 500 } };
  f.save();
  const add = f.react({});
  await until(() => operations(f).length === 1);
  const controller = new AbortController();
  const remove = f.react({ action: 'remove' }, controller.signal);
  await delay(100);
  controller.abort();
  await assert.rejects(remove, { name: 'AbortError' });
  const id = (await add).body.reactionId;
  await until(() => operations(f).length === 2 && !ledger(f).length);
  assert.equal(operations(f)[1].reactionId, id);
  assert.deepEqual(f.remaining(), [manual]);
});

test('the 24 hour limit applies to live and restarted handles alike', async t => {
  const now = 1_800_000_000_000;
  const f = await fixture(t, {}, undefined, now);
  const id = (await f.react({})).body.reactionId;
  f.setTime(now + 86_400_001);
  await f.react({ action: 'remove', reactionId: id });
  assert.deepEqual(ledger(f), []);
  assert.deepEqual(operations(f).map(c => c.op), ['POST']);
});

test('invalid persisted state disables writes while the first poll stays available', async t => {
  const f = await fixture(t, {}, ({ ledger }) => writeFileSync(ledger, '{bad'));
  assert.equal((await f.poll('now')).body.ok, true);
  assert.equal((await f.react({})).status, 403);
  assert.deepEqual(operations(f), []);
});
