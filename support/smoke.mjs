import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dm, group, owner, row, startFixture } from './fixture.mjs';

// This probe also accepts the dist/ returned by the host's real installer.
export async function probe(runtimeDir) {
  let missingCount;
  const missing = await startFixture({}, undefined, undefined, { runtimeDir, missing: true });
  try {
    const { body } = await missing.request('/status?platform=lark');
    assert.equal(body.ready, false);
    assert.equal(body.authenticated, false);
    assert.equal(body.reason, 'config_missing');
    assert.equal((await missing.poll('now')).status, 503);
    assert.equal((await missing.request('/react', {})).status, 503);
    missingCount = missing.calls().length;
    assert.equal(missingCount, 0);
  } finally { await missing.close(); }

  const external = 'oc_example_external';
  const self = 'oc_example_self';
  const blocked = 'oc_example_blocked';
  const allowChatIds = [group, dm, self, external, blocked];
  const manual = { reactionId: 'manual', messageId: 'om_question', emojiType: 'OnIt' };
  const f = await startFixture({ allowChatIds, triggerPrefixes: ['/ask', '/other'],
    allowOwnerSelfChatId: self, allowOwnerPrefixedCommands: true, ownerSendSignature: '' },
  undefined, ({ fixture, reactions }) => {
    fixture.chats.push({ chat_id: external, chat_mode: 'group', external: true },
      { chat_id: blocked, chat_mode: 'group', external: false },
      { chat_id: self, chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: owner });
    writeFileSync(reactions, JSON.stringify([manual]));
  }, { runtimeDir });
  try {
    const { body } = await f.request('/status?platform=lark');
    assert.equal(body.ready && body.authenticated, true);
    assert.deepEqual(body.features, { react: true });
    assert.deepEqual(body.capabilities, ['status', 'inbound', 'react']);
    assert.deepEqual(body.policy, { groupScope: 'allowlist', dmScope: 'allowlist', hasSelfChat: true,
      excludedCount: 0, triggerPrefixes: ['/ask', '/other'] });
    const send = (await f.request('/send', {})).status;
    assert.equal(send, 405);
    assert.equal((await f.poll('now', { sessionId: 'personal-substitute:cli_other' })).status, 403);
    assert.equal((await f.request('/status', null, { Authorization: 'invalid' })).status, 401);
    assert.equal((await f.request('/status', null, { 'X-Botmux-Plugin-Id': 'invalid' })).status, 403);
    const policy = { version: 1, groupScope: 'allowlist', dmScope: 'all_internal_human',
      allowChatIds, excludeChatIds: [blocked], triggerPrefixes: ['/ASK'] };
    const poll = async since => (await f.poll(since, { effectivePolicy: policy })).body;
    f.fixture.rows = [row('old', group, '/ask history')];
    f.save();
    const cold = await poll('now');
    assert.deepEqual(cold.messages, []);
    const mine = { sender: { id: owner, sender_type: 'user' } };
    const question = row('question', group, '/Ask example');
    const rejected = [
      row('external', external, '/ask outside'), row('excluded', blocked, '/ask excluded'),
      row('prefix', group, '/other example'), row('outgoing', dm, '/ask outbound', mine),
      row('wrong', self, '/ask someone else'), row('spoof', dm, '/ask forged', {
        sender: { id: 'ou_example_stranger', sender_type: 'user' } }),
    ];
    f.fixture.rows.push(question, question, row('owner', self, '/ask self', mine),
      row('peer', dm, '/ask peer'), ...rejected);
    f.save();
    const batch = await poll(cold.cursor);
    assert.deepEqual(batch.messages.map(m => m.eventId).sort(), ['om_owner', 'om_peer', 'om_question']);
    assert.equal(batch.messages.find(m => m.eventId === 'om_owner').ownerSelfChat.peerOpenId, owner);
    assert.equal(batch.messages.find(m => m.eventId === 'om_peer').p2pPeer.isOwnerSelfChat, false);
    assert.deepEqual(await poll(cold.cursor), batch);
    const afterAck = (await poll(batch.cursor)).messages;
    assert.deepEqual(afterAck, []);
    assert(!f.calls().some(c => c.op === 'list' && [blocked, external].includes(c.id)));

    const react = async patch => (await f.request('/react', { platform: 'lark', chatId: group,
      ...manual, reactionId: undefined, action: 'add', turnKey: 'example-turn', ...patch })).body;
    const added = await react({});
    assert(added.ok && added.reactionId);
    assert.deepEqual(await react({}), added);
    assert.equal(statSync(f.ledger).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(f.ledger, 'utf8'))[0].reactionId, added.reactionId);
    await react({ action: 'remove', reactionId: manual.reactionId });
    assert.equal(f.remaining().length, 2);
    await react({ action: 'remove', reactionId: added.reactionId });
    const done = await react({ emojiType: 'DONE' });
    assert(done.ok && done.reactionId);
    assert.deepEqual(await react({ emojiType: 'DONE' }), done);
    await react({ action: 'remove', emojiType: 'DONE', reactionId: done.reactionId });
    const remaining = f.remaining();
    assert.deepEqual(remaining, [manual]);
    const writes = f.calls().filter(c => c.op === 'POST');
    const deletes = f.calls().filter(c => c.op === 'DELETE');
    assert.deepEqual(writes.map(c => c.emojiType), ['OnIt', 'DONE']);
    assert.deepEqual(deletes.map(c => c.reactionId), [added.reactionId, done.reactionId]);
    return { unconfiguredCalls: missingCount, capabilities: body.capabilities, send,
      received: batch.messages.length, afterAck: afterAck.length, rejected: rejected.length,
      added: writes.length, removed: deletes.length, manualPreserved: remaining.length };
  } finally { await f.close(); }
}
