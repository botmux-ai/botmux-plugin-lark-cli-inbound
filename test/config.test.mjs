import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from '../support/cases.mjs';
import { defaults, dm, group, owner, row, startFixture } from '../support/fixture.mjs';
import service from '../dist/service/index.js';
import { loadConfig } from '../dist/service/config.mjs';

async function inactive(config, options, prepare) {
  const f = await startFixture(config, undefined, prepare, options);
  try {
    const { body } = await f.request('/status');
    assert.equal(body.ready, false);
    assert.equal(body.authenticated, false);
    assert.equal(body.reason, options?.missing ? 'config_missing' : 'config_invalid');
    assert.equal((await f.poll('now', { effectivePolicy: { version: 1, triggerPrefixes: ['/ask'] } })).status, 503);
    assert.equal((await f.request('/react', { platform: 'lark', action: 'add', chatId: group,
      messageId: 'om_noop', emojiType: 'OnIt' })).status, 503);
    assert.equal((await f.request('/send', {})).status, 405);
    assert.deepEqual(f.calls(), []);
  } finally { await f.close(); }
}

test('missing, malformed and empty files never launch a child, even for cleanup', async () => {
  const prepare = ({ ledger }) => writeFileSync(ledger, JSON.stringify([{
    chatId: group, messageId: 'om_stale', reactionId: 'rx_stale', turnKey: 'previous',
    emojiType: 'OnIt', appId: defaults.expectedAppId, ownerOpenId: owner, createdAtMs: Date.now(),
  }]));
  for (const options of [{ missing: true }, { raw: '' }, { raw: '{}' }, { raw: '{' }, { raw: 'null' }]) {
    await inactive({}, options, prepare);
  }
});

test('both application and owner are required before any CLI call', async () => {
  for (const key of ['expectedAppId', 'expectedOwnerOpenId']) {
    for (const value of [undefined, '', 'invalid']) await inactive({ [key]: value });
  }
});

test('a host cannot activate a malformed legacy trigger list', async () => {
  for (const triggerPrefixes of [null, [''], ['\x00'], ['two words'], ['\u200b']]) {
    await inactive({ triggerPrefixes, allowOwnerPrefixedCommands: true, allowOwnerGroupDecisionCommands: true });
  }
});

test('rejects empty CLI names, controls, relative paths and shell command lines', async () => {
  for (const cliBin of ['', ' ', null, 22, 'cli\n', 'c\u0000li', 'bin/cli', '../cli', 'cli;echo', 'cli --flag']) {
    await inactive({ cliBin });
  }
  await inactive({}, {}, ({ env }) => { env.LARK_CLI_BIN = ''; });
});

test('the configured command name drives status, reads and both reaction operations', async t => {
  const f = await startFixture({ cliBin: 'custom-cli' }, undefined, undefined, { binaryName: 'custom-cli' });
  t.after(f.close);
  assert.equal((await f.request('/status')).body.ready, true);
  assert.equal((await f.poll('now')).status, 200);
  const input = { platform: 'lark', chatId: group, messageId: 'om_check', emojiType: 'OnIt', turnKey: 'check' };
  const add = (await f.request('/react', { ...input, action: 'add' })).body;
  assert.ok(add.reactionId);
  assert.equal((await f.request('/react', { ...input, action: 'remove', reactionId: add.reactionId })).status, 200);
  assert.deepEqual([...new Set(f.calls().map(c => c.op))].sort(), ['DELETE', 'POST', 'auth', 'batch', 'list']);
});

for (const override of [false, true]) {
  test('absolute paths are literal and credentials stay with the bridge, override=' + override, async t => {
    const f = await startFixture({}, undefined, ({ binary, config, env }) => {
      config.cliBin = override ? 'nonexistent-cli' : binary;
      if (override) env.LARK_CLI_BIN = binary;
    }, { binaryName: 'synthetic cli $(no-shell)' });
    t.after(f.close);
    assert.equal((await f.poll('now')).status, 200);
    assert.deepEqual(f.calls().filter(c => c.op === 'list').map(c => c.id), [dm, group]);
  });
}

test('an absent executable fails without fallback or path disclosure', async t => {
  const f = await startFixture({ cliBin: 'missing-cli' });
  t.after(f.close);
  const { body } = await f.request('/status');
  assert.equal(body.ready, false);
  assert.equal(body.reason, 'auth_status_unavailable');
  assert.equal(JSON.stringify(body).includes('missing-cli'), false);
  assert.deepEqual(f.calls(), []);
});

test('service resolves host config paths, environment precedence and a fixed port', t => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-definition-'));
  const path = join(dir, 'a.json');
  const other = join(dir, 'b.json');
  const keys = ['LARK_CLI_BIN', 'LARK_CLI_INBOUND_CONFIG', 'LARK_CLI_INBOUND_PORT'];
  const previous = keys.map(key => process.env[key]);
  t.after(() => {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
    rmSync(dir, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  assert.equal(service({ config: { path } }).port, 18972);
  writeFileSync(path, JSON.stringify({ port: 19200 }));
  writeFileSync(other, JSON.stringify({ port: 19201 }));
  assert.equal(service({ config: { path } }).port, 19200);
  process.env.LARK_CLI_INBOUND_CONFIG = other;
  assert.equal(service({ config: { path } }).port, 19201);
  process.env.LARK_CLI_BIN = 'private-cli';
  process.env.LARK_CLI_INBOUND_PORT = '19202';
  const definition = service({ config: { path } });
  assert.equal(definition.port, 19202);
  assert.equal(definition.pm2.script, 'service/runner.mjs');
  assert.deepEqual(definition.pm2.env, { LARK_CLI_INBOUND_CONFIG: other,
    LARK_CLI_INBOUND_PORT: '19202', LARK_CLI_BIN: 'private-cli' });
});

test('all three examples are usable, with no implicit owner opt-in', () => {
  const read = variant => loadConfig(new URL('../examples/config.' + variant + '.example.json', import.meta.url));
  const allowlist = read('allowlist');
  assert.equal(allowlist.error, undefined);
  assert.equal(allowlist.allowOwnerPrefixedCommands, false);
  assert.equal(allowlist.allowOwnerSelfChatId, '');
  assert.equal(allowlist.ownerSendSignature, '');
  assert.equal(allowlist.dmScope, 'allowlist');
  assert.equal(read('all-internal').dmScope, 'all_internal_human');
  const self = read('self-chat');
  assert.equal(self.dmScope, 'owner_self_only');
  assert.deepEqual(self.allowChatIds, [self.allowOwnerSelfChatId]);
  assert.equal(self.allowOwnerPrefixedCommands, true);
});

test('empty signature keeps ordinary text and dedup while custom prefixes drive text and rich self mentions', async t => {
  const f = await startFixture({ triggerPrefixes: ['/HELP'], allowOwnerSelfChatId: dm,
    allowOwnerPrefixedCommands: true, ownerSendSignature: undefined });
  t.after(f.close);
  f.fixture.chats[0].p2p_target_id = owner;
  f.save();
  const { cursor } = (await f.poll('now')).body;
  const authored = { sender: { id: owner, sender_type: 'user' },
    mentions: [{ key: '@_self', id: owner, name: 'Owner' }] };
  const rich = row('rich', dm, '', { ...authored, msg_type: 'post', body: { content: JSON.stringify({
    content: [[{ tag: 'text', text: '/Help ' }, { tag: 'at', user_id: '@_self' }, { tag: 'text', text: ' question' }]],
  }) } });
  f.fixture.rows = [rich, rich, row('text', dm, '/help @_self ' + defaults.ownerSendSignature, authored),
    row('ignored', dm, 'ask @_self other', authored)];
  f.save();
  const batch = (await f.poll(cursor)).body;
  assert.deepEqual(batch.messages.map(m => m.eventId).sort(), ['om_rich', 'om_text']);
  assert(batch.messages.every(m => m.ownerSelfChat && m.mentions[0].afterPrefix));
  assert.deepEqual((await f.poll(batch.cursor)).body.messages, []);
});

test('retries preserve the offered batch, never replaying it after host narrowing or login changes', async t => {
  const f = await startFixture();
  t.after(f.close);
  const { cursor } = (await f.poll('now')).body;
  f.fixture.rows = [row('first', group, 'ask one')];
  f.save();
  const first = (await f.poll(cursor)).body;
  assert.equal(first.messages.length, 1);
  f.fixture.rows.push(row('second', group, 'ask two'));
  f.save();
  assert.deepEqual((await f.poll(cursor)).body, first);
  const policy = { version: 1, groupScope: 'allowlist', dmScope: 'disabled',
    allowChatIds: [group], excludeChatIds: [group], triggerPrefixes: ['ask'] };
  assert.equal((await f.poll(cursor, { effectivePolicy: { ...policy, version: 9 } })).status, 409);
  f.fixture.auth.appId = 'cli_switched';
  f.save();
  assert.equal((await f.poll(cursor)).status, 409);
  f.fixture.auth.appId = defaults.expectedAppId;
  f.save();
  assert.deepEqual((await f.poll(cursor, { effectivePolicy: policy })).body.messages, []);
  assert.deepEqual((await f.poll(cursor, { effectivePolicy: { ...policy, excludeChatIds: [], triggerPrefixes: [] } })).body.messages, []);
});

test('allowlisted DMs reject missing peer proof, outgoing and third-party messages', async t => {
  const other = 'oc_example_unverified';
  const f = await startFixture({ allowChatIds: [dm, other], allowOwnerPrefixedCommands: true });
  t.after(f.close);
  f.fixture.chats.push({ chat_id: other, external: false, chat_mode: 'p2p' });
  f.save();
  const { cursor } = (await f.poll('now')).body;
  const from = id => ({ sender: { id, sender_type: 'user' } });
  f.fixture.rows = [row('peer', dm, 'ask received'), row('out', dm, 'ask sent', from(owner)),
    row('forged', dm, 'ask invalid', from('ou_example_other')), row('unknown', other, 'ask unverified')];
  f.save();
  assert.deepEqual((await f.poll(cursor)).body.messages.map(m => m.eventId), ['om_peer']);
  assert(!f.calls().some(c => c.op === 'list' && c.id === other));
});

test('group searches pace consecutive polls even with one prefix and zero wait', async t => {
  const f = await startFixture({ groupScope: 'all_internal', allowChatIds: [] });
  t.after(f.close);
  f.fixture.timeSearches = true;
  f.save();
  const { cursor } = (await f.poll('now')).body;
  assert.equal((await f.poll(cursor)).status, 200);
  const searches = f.calls().filter(c => c.op === 'search');
  assert.equal(searches.length, 2);
  assert(searches[1].at - searches[0].at >= 2450);
});

test('a disabled inherited scope and guest approval replies cannot bypass local prefixes', async t => {
  const f = await startFixture({ allowOwnerGroupDecisionCommands: true });
  t.after(f.close);
  const { cursor } = (await f.poll('now')).body;
  f.fixture.rows = [row('peer', dm, 'ask hello'), row('guest', group, '/ok', { root_id: 'om_root' })];
  f.save();
  const policy = { version: 1, groupScope: 'disabled', dmScope: 'inherit', triggerPrefixes: ['ask'], excludeChatIds: [], allowChatIds: [] };
  assert.deepEqual((await f.poll(cursor, { effectivePolicy: policy })).body.messages, []);
  assert.deepEqual((await f.poll(cursor)).body.messages.map(m => m.eventId), ['om_peer']);
});
