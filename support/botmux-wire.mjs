// Optional cross-check against a TRUSTED local Botmux source checkout.
// Run with Bun in a loopback-only network namespace. No daemon is started.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaults, dm, group, owner, row, startFixture } from './fixture.mjs';

if (!process.argv[2]) throw new Error('Pass a trusted Botmux checkout');
const root = resolve(process.argv[2], 'src');
if (!process.env.BRIDGE_SYNTHETIC_HOME) {
  const home = mkdtempSync(join(tmpdir(), 'bridge-wire-'));
  try {
    const child = spawnSync(process.execPath, ['--no-env-file', import.meta.path, resolve(process.argv[2])], {
      stdio: 'inherit', cwd: home, env: { HOME: home, TMPDIR: home, PATH: process.env.PATH,
        BRIDGE_SYNTHETIC_HOME: home, SESSION_DATA_DIR: join(home, 'state'), BOTMUX_FENCED_RUN: '1' },
    });
    process.exitCode = child.status ?? 1;
  } finally { rmSync(home, { recursive: true, force: true }); }
} else {
  await matrix();
}

async function matrix() {
  assert.equal(process.cwd(), process.env.BRIDGE_SYNTHETIC_HOME);
  const core = name => import(join(root, 'core', name + '.ts'));
  const { createImUserBridgeGateway } = await core('plugins/im-user-bridge/gateway');
  const { scanPluginContributions } = await core('plugins/convention-scanner');
  const source = await core('personal-substitute-inbound-source');
  const inbound = await core('personal-substitute-inbound');
  const runtime = await core('personal-substitute-runtime');
  const config = await core('personal-substitute-config');
  const plans = await core('personal-substitute-reply-plan');
  const lanes = await core('personal-substitute-session-lane');
  const ingress = await core('guest-governance/ingress');
  const identity = await core('guest-governance/identity');
  const { GuestLedger } = await core('guest-governance/ledger');
  const { GuestWorkflow } = await core('guest-governance/workflow');
  const { sendSubstituteOwnerFinal } = await core('substitute-owner-reply');
  const { reminderEligible } = await core('personal-substitute-reminder');
  const { PersonalSubstituteReactions } = await core('personal-substitute-reactions');
  const id = 'lark-cli-inbound', app = defaults.expectedAppId, self = 'oc_self_example';
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).botmux;
  const contributions = scanPluginContributions(fileURLToPath(new URL('../dist/', import.meta.url)), manifest);
  assert.deepEqual(contributions.imUserBridge.endpoints, { status: '/status', inboundPoll: '/inbound/poll', react: '/react' });
  const registry = { plugins: { [id]: { id, manifest, contributions } } };
  config.validatePersonalSubstitutePrefixText('');
  assert.deepEqual(config.parsePersonalSubstitutePrefixText(''), []);
  assert.throws(() => config.validatePersonalSubstitutePrefixText('x'.repeat(33)));
  const targets = [{ openId: owner, unionId: 'on_example_owner' }];
  const bot = { larkAppId: app };
  const chats = [group, dm, self];
  const mention = { key: '@_user_1', id: owner, name: 'Owner' };
  const legacyWord = /matchPersonalSubstitutePrefix\(gateText, \['([^']+)'\]/.exec(
    readFileSync(join(root, 'core/personal-substitute-inbound.ts'), 'utf8'))?.[1];

  // Load just the actual entry functions, without the daemon's startup
  // side effects. Inject the same state providers used by the test harness.
  function entry(file, name, deps) {
    const src = readFileSync(join(root, file), 'utf8');
    const start = src.indexOf('async function ' + name + '(');
    const end = src.indexOf('\n}', start);
    assert(start >= 0 && end > start);
    const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(src.slice(start, end + 2));
    return Function(...Object.keys(deps), js + '\nreturn ' + name)(...Object.values(deps));
  }
  const defaultsHost = {
    targetBotAppId: app, targets, enabled: true, transport: 'platform', inboundTransport: 'plugin',
    ownerSendSignature: defaults.ownerSendSignature, tieredAccessEnabled: true, enableDm: true, enableGroup: true,
    chatScope: 'allowlist', dmScope: 'allowlist', chats, requireMention: true, replyFormat: 'card',
    groupRequirePrefix: true, dmRequirePrefix: true, keywords: [],
  };
  const cases = [
    ['same', ['ask'], ['ask'], 'ask', {}, 3, 3],
    ['change', ['old'], ['ask'], 'ask', {}, 3, 3],
    ['empty-local', [], ['ask'], 'ask', {}, 3, 3],
    ['empty-host', ['ask'], [], '', {}, 3, 2],
    ['off', ['ask'], ['ask'], '', { groupRequirePrefix: false, dmRequirePrefix: false }, 0, 0],
    ['simulate-off', ['ask'], ['ask'], '', { groupRequirePrefix: false, dmRequirePrefix: false }, 3, 2],
    ['simulate-off-wide', [], ['ask'], '', { groupRequirePrefix: false, dmRequirePrefix: false,
      chatScope: 'all', dmScope: 'all_internal_human' }, 3, 0],
    ['no-keywords', ['ask'], ['ask'], 'ask', { keywords: [] }, 3, 3],
    ['keyword-hit', [], ['ask'], 'ask', { keywords: ['sample'] }, 3, 3],
    ['keyword-miss', [], ['ask'], 'ask', { keywords: ['absent'] }, 3, 0],
    ['omitted-host', [], undefined, '/ai', {}, 3, 3],
    ['discovery-bare', [], [], '', { chatScope: 'all', dmScope: 'all_internal_human' }, 3, 0],
    ['discovery-prefix', [], ['ask'], 'ask', { chatScope: 'all', dmScope: 'all_internal_human' }, 3, 3],
  ];
  if (legacyWord) cases.push(['legacy', [], [legacyWord], legacyWord, {}, 3, 3]);
  for (const [name, local, prefixes, word, patch, offered, accepted] of cases) {
    const host = { ...defaultsHost, triggerPrefixes: prefixes, ...patch };
    const wide = host.chatScope === 'all';
    const mode = runtime.composeEffectiveSubstituteMode(app, undefined, host);
    const fixture = await startFixture({ allowChatIds: wide ? [self] : [...chats, 'oc_external'],
      allowOwnerSelfChatId: self, allowOwnerPrefixedCommands: true, triggerPrefixes: local, minSearchSpacingMs: 1000,
      ...(wide ? { groupScope: 'all_internal', dmScope: 'all_internal_human', searchFallbackEveryNScans: 1 } : {}) });
    try {
      const requests = [];
      const gateway = createImUserBridgeGateway({
        readRegistry: () => registry, resolveTarget: () => ({ ok: true, port: fixture.port, token: fixture.token }),
        request: (url, init) => {
          assert.equal(new URL(url).origin, 'http://127.0.0.1:' + fixture.port);
          if (url.endsWith('/inbound/poll')) {
            const body = JSON.parse(init.body);
            requests.push(body.effectivePolicy);
            // Counterfactual only. Preserve the actual old wire separately,
            // then test how the unchanged host admits an offered bare row.
            if (name.startsWith('simulate-')) {
              body.effectivePolicy = { ...body.effectivePolicy, groupRequirePrefix: false, dmRequirePrefix: false };
              const serialized = JSON.stringify(body);
              init = { ...init, body: serialized, headers: { ...init.headers, 'content-length': String(Buffer.byteLength(serialized)) } };
            }
          }
          return fetch(url, init);
        },
      });
      const signal = new AbortController().signal;
      const reader = (await source.PluginInboundSource.select(gateway, [id], host, signal)).source;
      assert(reader);
      const poll = (since, waitSec = 0) => reader.poll({ platform: 'lark', sessionId: 'personal-substitute:' + app, since, waitSec }, signal);
      fixture.fixture.chats.push({ chat_id: self, chat_mode: 'p2p', external: false,
        p2p_target_id: owner, p2p_target_type: 'user' }, { chat_id: 'oc_external', chat_mode: 'group', external: true });
      fixture.fixture.activeChats = wide ? [self] : undefined;
      fixture.save();
      const baseline = await poll('now');
      assert.deepEqual(requests[0].triggerPrefixes, prefixes ?? ['/ai', '!ai']);
      assert(!('keywords' in requests[0]));
      assert(!('groupRequirePrefix' in requests[0] || 'dmRequirePrefix' in requests[0]));
      const question = (word ? word + ' ' : '') + 'sample ' + name;
      const mine = { sender: { id: owner, sender_type: 'user' } };
      const groupRow = (key, extra = {}) => row(name + key, group, '@_user_1 ' + question, { mentions: [mention], ...extra });
      fixture.fixture.rows = [groupRow('g'), row(name + 'd', dm, question), row(name + 's', self, question, mine),
        row(name + 'echo', self, question + defaults.ownerSendSignature, mine),
        row(name + 'out', dm, question, mine), groupRow('external', { chat_id: 'oc_external' })];
      if (!word) fixture.fixture.rows.push(row(name + 'noAt', group, question), groupRow('forward', { forwarded: true }),
        groupRow('media', { has_attachments: true }), groupRow('recalled', { recalled: true }));
      if (wide) fixture.fixture.activeChats = [group, dm, self];
      fixture.save();
      const result = await poll(baseline.cursor);
      assert.equal(result.messages.length, offered, name);
      const effects = [], reactions = [], reasons = [], notices = [];
      const rx = new PersonalSubstituteReactions(async (_, payload, opts) => {
        opts.onDispatch?.();
        reactions.push(payload.action + '/' + payload.emojiType);
        return { ok: true, reactionId: 'example' };
      }, () => [id]);
      const services = {
        ledger: new GuestLedger(join(process.cwd(), name)), current: () => true, native: true,
        tools: () => ({ names: [] }),
        agent: async request => {
          assert.equal(request.lane, 'guest');
          assert(request.prompt.includes('sample'));
          return 'Synthetic answer ' + request.origin.chatType + ' ' + name;
        },
        answer: async (origin, text, key, final) => {
          assert(final);
          await answer(origin.delivery.ownerPolicy, origin.chatId, origin.messageId, text, key);
        },
      };
      const deps = { ...runtime, ...source, ...config, ...plans, ...lanes, ...ingress, ...identity,
        resolveEffectiveSubstituteMode: () => mode, isPersonalSubstituteOwnerMessage: () => false,
        isPersonalSubstituteChatPaused: () => false, personalSubstituteOwnerSpokeAt: () => undefined,
        personalSubstituteReactions: rx,
        service: () => ({ ledger: services.ledger, workflow: new GuestWorkflow(services),
          snapshot: () => ({ appId: app, ownerId: owner, cliId: 'codex', model: 'synthetic', revision: 'example' }) }),
      };
      const prepare = entry('daemon.ts', 'prepareSubstituteModeAdmission', deps);
      const tiered = entry('core/guest-governance/daemon.ts', 'handleTieredTurn', deps);
      async function answer(policy, chatId, messageId, text, key) {
        notices.push(reminderEligible(policy));
        rx.begin(app, chatId, messageId, policy);
        let granted = false;
        const receipt = await sendSubstituteOwnerFinal({ bot, global: { personalSubstitute: host }, phase: 'final',
          ownerPolicy: policy, sessionId: key, chatId, target: policy.personalBridge.source.replyTarget,
          clientRequestId: key, text, platform: {
            probe: async () => ({ bound: true, endpointDeployed: true, larkUserScopesStatus: 'known',
              sendAsUserSupported: true, userAuthorizedSendAsUser: true }),
            requestGrant: async req => {
              assert.equal(req.unionId, targets[0].unionId);
              assert(req.requiredScopes.includes('im:message.send_as_user'));
              granted = true;
              return { ok: true, value: { expiresAt: Date.now() + 60_000, variables: {} } };
            },
            get: async () => { throw new Error('unexpected lookup'); },
            post: async (_url, body) => {
              assert(granted);
              effects.push(body.msg_type);
              return { status: 200, json: { code: 0, data: { message_id: 'om_receipt_' + messageId } } };
            },
          } });
        assert(receipt.messageId);
        rx.delivered(app, chatId, policy);
      }
      async function route(data, ctx) {
        const trigger = ctx.substituteTrigger;
        const outcome = await tiered(data, ctx, (a, c, t) => prepare(a, c, t, bot, true), false);
        if (typeof outcome === 'function') {
          assert.equal(trigger.sessionLane, 'owner');
          assert.equal(ctx.chatId, self);
          assert(trigger.promptText.includes('sample'));
          outcome();
          await answer(trigger.ownerPolicy, self, ctx.messageId, 'Synthetic self answer ' + name, ctx.messageId);
        } else assert.equal(outcome, true);
      }
      const admissionDeps = { isKnownOwnerEcho: () => false, isPaused: () => false, noteOwnerSpoke() {},
        ownerSpokeAt: () => 0, isDirectBotMention: () => false };
      const deliver = inbound.createPersonalSubstituteInboundDelivery({ larkAppId: app, resolveMode: () => mode,
        ownsSession: () => false, handleNewTopic: route, handleThreadReply: route, admissionDeps });
      for (const message of result.messages) {
        const verdict = inbound.admitPersonalSubstituteInboundMessage({ larkAppId: app, mode, message,
          deps: { ...admissionDeps, dedup: new inbound.PersonalSubstituteMessageDedupLedger() } });
        reasons.push(verdict.ok ? 'ok' : verdict.reason);
        if (verdict.ok) verdict.completeClaim();
        await deliver(message, { pluginId: id, self: result.self });
      }
      await Bun.sleep(5);
      const rich = !!word && (!legacyWord || word === legacyWord);
      assert.equal(effects.length, accepted, name + ' ' + JSON.stringify(reasons));
      // A fixed peer DM has no all-human discovery proof in these hosts.
      const enhancements = rich && accepted ? (wide ? 3 : 2) : 0;
      assert.equal(effects.filter(m => m === 'interactive').length, enhancements);
      assert.equal(notices.filter(Boolean).length, enhancements);
      assert.equal(reactions.filter(op => op === 'add/OnIt').length, enhancements);
      assert.equal(reactions.filter(op => op === 'add/DONE').length, enhancements);
      if (name === 'same') {
        assert.equal((await fixture.request('/botmux/im-user-bridge/status')).status, 404);
        for (const policy of [undefined, {}, { ...requests[0], version: 2 }, { ...requests[0], triggerPrefixes: null }]) {
          assert.equal((await fixture.poll(result.cursor, { effectivePolicy: policy })).status, 409);
        }
      }
      if (name === 'discovery-prefix') {
        fixture.fixture.searchError = { code: 99991400 };
        fixture.save();
        await assert.rejects(poll(result.cursor), /inbound_rate_limited/);
      }
      if (name === 'discovery-bare') {
        fixture.fixture.slowSearch = true;
        fixture.save();
        await assert.rejects(poll(result.cursor, 20), /inbound_timeout/);
      }
      console.log(name, { offered, accepted, reasons, effects, reactions: reactions.length, notices: notices.filter(Boolean).length });
    } finally { await fixture.close(); }
  }
}
