import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { renameSync, mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, copyFileSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const example = JSON.parse(readFileSync(new URL('../examples/config.allowlist.example.json', import.meta.url), 'utf8'));
export const defaults = { ...example, triggerPrefixes: ['ask'], ownerSendSignature: 'Automated reply' };
delete defaults.cliBin;
export const [dm, group] = defaults.allowChatIds;
export const owner = defaults.expectedOwnerOpenId;
export const row = (id, chat, text, extra = {}) => ({
  chat_id: chat, message_id: 'om_' + id, msg_type: 'text', create_time: String(Date.now()),
  sender: { id: 'ou_GUEST_SYNTH', sender_type: 'user' }, body: { content: JSON.stringify({ text }) }, ...extra,
});

export async function startFixture(options = {}, clockMs, prepare, installed) {
  const bind = createServer().listen(0, '127.0.0.1');
  await once(bind, 'listening');
  const { port } = bind.address();
  bind.close();
  await once(bind, 'close');
  const home = mkdtempSync(join(tmpdir(), 'synthetic-inbox-'));
  const config = { ...defaults, ...options };
  const fixture = {
    auth: { appId: defaults.expectedAppId,
      identities: { user: { openId: owner, available: true, status: 'ready', tokenStatus: 'valid' } } },
    allowChatIds: config.allowChatIds, groupScope: config.groupScope, dmScope: config.dmScope, selfChat: config.allowOwnerSelfChatId, rows: [],
    chats: [{ chat_id: dm, chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: 'ou_GUEST_SYNTH' },
      { chat_id: group, chat_mode: 'group', external: false }],
  };
  const save = () => {
    writeFileSync(join(home, 'fixture.tmp'), JSON.stringify(fixture));
    renameSync(join(home, 'fixture.tmp'), join(home, 'fixture.json'));
  };
  const calls = () => readFileSync(join(home, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const token = installed?.token ?? randomBytes(32).toString('hex');
  const headers = { Authorization: 'Bearer ' + token, 'X-Botmux-Plugin-Id': 'lark-cli-inbound', 'Content-Type': 'application/json' };
  const url = 'http://127.0.0.1:' + port;
  const request = async (path, payload, overrides = {}, signal) => {
    const res = await fetch(url + path, {
      headers: { ...headers, ...overrides }, signal,
      ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };
  // Mirror the host's v1 policy. Passing effectivePolicy: undefined sends
  // the actual missing-policy case over the wire.
  const policy = { version: 1, groupScope: config.groupScope ?? 'allowlist', dmScope: config.dmScope ?? 'allowlist',
    allowChatIds: [...new Set([...(config.allowChatIds ?? []), config.allowOwnerSelfChatId].filter(Boolean))],
    excludeChatIds: [], triggerPrefixes: (config.triggerPrefixes ?? []).filter?.(p => !/^\/(ok|reject|cancel)$/i.test(p)) };
  const poll = (since, patch = {}, signal) => request('/inbound/poll', {
    platform: 'lark', sessionId: 'personal-substitute:' + defaults.expectedAppId, since, waitSec: 0, effectivePolicy: policy, ...patch,
  }, {}, signal);
  // Never fall back to an executable or an account on the developer's PATH.
  const node = execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).trim();
  symlinkSync(node, join(home, 'node'));
  const binary = join(home, installed?.binaryName ?? 'lark-cli');
  copyFileSync(new URL('fake-cli.mjs', import.meta.url), binary);
  chmodSync(binary, 0o700);
  const pluginHome = installed?.home ?? home;
  const ledger = join(pluginHome, 'owned-reactions.json');
  const reactions = join(home, 'fake-reactions.json');
  const env = { HOME: home, PATH: home, BOTMUX_PLUGIN_HOME: pluginHome, BOTMUX_PLUGIN_ID: 'lark-cli-inbound',
    LARK_CLI_INBOUND_PORT: String(port), BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN: token,
    BOTMUX_PLUGIN_CARD_ACTION_TOKEN: token, LARK_ACCESS_TOKEN: token };
  prepare?.({ ledger, fixture, reactions, env, config, binary, home });
  const remaining = () => JSON.parse(readFileSync(reactions));
  save();
  writeFileSync(join(home, 'calls.jsonl'), '');
  if (!installed?.missing) writeFileSync(join(pluginHome, 'config.json'), installed?.raw ?? JSON.stringify(config));
  const setTime = ms => writeFileSync(join(home, 'now'), String(ms));
  let runner = installed?.runtimeDir ? join(installed.runtimeDir, 'service/runner.mjs')
    : fileURLToPath(new URL('../dist/service/runner.mjs', import.meta.url));
  if (clockMs !== undefined) {
    setTime(clockMs);
    const bootstrap = join(home, 'clock.mjs');
    writeFileSync(bootstrap, "import {readFileSync} from 'node:fs'; Date.now = () => Number(readFileSync('now', 'utf8'));\n"
      + 'await import(' + JSON.stringify(pathToFileURL(runner).href) + ');\n');
    runner = bootstrap;
  }
  const child = spawn(process.execPath, [runner], {
    cwd: home, env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bytes = 0, output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    bytes += chunk.length;
    if (config.telemetry) output += chunk;
  });
  const exited = once(child, 'exit');
  const close = async () => {
    if (child.exitCode === null) child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(timeout); }
    rmSync(home, { recursive: true, force: true });
    if (bytes && !config.telemetry) throw new Error('unexpected runner output');
  };
  for (let i = 0; i < 100; i++) {
    try {
      if ((await request('/status', null, { Authorization: 'bad' })).status === 401) {
        return { request, poll, pid: child.pid, ledger, remaining, port, token, fixture, save, calls, close, setTime,
          logs: () => output, policy };
      }
    } catch { /* wait for loopback bind */ }
    if (child.exitCode !== null) break;
    await delay(20);
  }
  await close();
  throw new Error('missing loopback listener');
}
