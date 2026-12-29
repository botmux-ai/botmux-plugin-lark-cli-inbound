import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { loadConfig, pluginId, policySummary } from './config.mjs';
import { authStatus } from './lark-cli.mjs';
import { CliError } from './cli-runtime.mjs';
import { createReactions } from './reactions.mjs';
import { createInbox } from './inbound.mjs';

const config = loadConfig();
const token = process.env.BOTMUX_PLUGIN_IM_USER_BRIDGE_TOKEN;
if (!token?.trim()) throw new Error('missing_bridge_bearer');
const digest = value => createHash('sha256').update(String(value ?? '')).digest();
const authorization = digest('Bearer ' + token);
const plugin = digest(pluginId);
const poll = createInbox(config);
const reactions = createReactions(config);
let busy = false;

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 128 * 1024) return;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return; }
}

const server = createServer(async (req, res) => {
  const send = (status, body) => {
    if (res.destroyed) return;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const fail = (status, code) => send(status, { ok: false, code, message: code });
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  try {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/send') return fail(405, 'send_not_supported');
    const authorized = timingSafeEqual(authorization, digest(req.headers.authorization));
    const matches = timingSafeEqual(plugin, digest(req.headers['x-botmux-plugin-id']));
    if (!authorized) return fail(401, 'unauthorized');
    if (!matches) return fail(403, 'plugin_mismatch');
    if (path === '/status' && req.method === 'GET') {
      const reason = await authStatus(config, controller.signal);
      return send(200, { ok: true, platform: 'lark', ready: !reason, authenticated: !reason,
        capabilities: ['status', 'inbound', 'react'], features: { react: true }, reason,
        ...(!config.error ? { policy: policySummary(config) } : {}) });
    }
    if (path === '/react' && req.method === 'POST') {
      if (config.error) return fail(503, config.error);
      try {
        const result = await reactions.react(await readBody(req), controller.signal);
        return result.ok ? send(200, result) : fail(result.status, result.code);
      } catch { return fail(503, 'reaction_unavailable'); }
    }
    if (path !== '/inbound/poll' || req.method !== 'POST') return fail(404, 'not_found');
    if (config.error !== undefined) return fail(503, config.error);
    const input = await readBody(req);
    if (input?.sessionId !== 'personal-substitute:' + config.expectedAppId) return fail(403, 'session_mismatch');
    if (input.platform !== 'lark' || typeof input.since !== 'string' || !/^(now|v1:\d{1,16}:\d{1,16})$/.test(input.since)
        || !Number.isInteger(input.waitSec) || input.waitSec < 0 || input.waitSec > 60
        || (input.limit !== undefined && (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100))) {
      return fail(400, 'invalid_poll');
    }
    if (busy) return fail(409, 'poll_in_progress');
    busy = true;
    try {
      const result = await poll(input, controller.signal);
      send(result.ok ? 200 : 409, result);
    } finally { busy = false; }
  } catch (error) {
    const kind = error instanceof CliError && error.source !== 'auth' ? error.kind : undefined;
    fail(503, kind === 'rate_limited' ? 'inbound_rate_limited'
      : kind === 'timeout' ? 'inbound_timeout' : 'inbound_unavailable');
  }
});
server.listen(config.port, '127.0.0.1', () => { void reactions.sweep().catch(() => {}); });
for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => {
  reactions.stop();
  server.close();
  server.closeAllConnections();
});
