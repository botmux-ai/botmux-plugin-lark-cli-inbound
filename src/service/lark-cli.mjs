import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
// Never forward the bridge bearer, token overrides or a shell command.
const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SystemRoot']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));

// HTTP status probes can overlap a long poll. Queue every CLI invocation,
// including probes, so two children never refresh the same login concurrently.
let tail = Promise.resolve();
function cli({ cliBin }, args, signal, options) {
  const pending = tail.then(() => execute(cliBin, args, signal, options));
  tail = pending.then(() => {}, () => {});
  return pending;
}

// Once a write starts, drain its bounded response even after HTTP disconnect.
// Killing it on close would discard the only handle we can safely undo.
async function execute(cliBin, args, signal, { mutation = false, deleted = false } = {}) {
  signal.throwIfAborted();
  try {
    const pending = run(cliBin, args, {
      shell: false,
      env, maxBuffer: 4 * 1024 * 1024,
      ...(mutation ? { timeout: 6000, killSignal: 'SIGKILL' } : { signal, timeout: 8000 }),
    });
    // An aborted execFile rejects before the child exits. Keep the CLI slot
    // through close, including a bounded grace period for a cancelled reader.
    const closed = new Promise(resolve => pending.child.once('close', resolve));
    const { stdout } = await pending.finally(async () => {
      const kill = signal.aborted && !mutation
        ? setTimeout(() => pending.child.kill('SIGKILL'), 1000) : undefined;
      try { await closed; } finally { clearTimeout(kill); }
    });
    if (deleted && alreadyRemoved(stdout)) return {};
    const value = JSON.parse(stdout);
    if (!value || value.ok === false || (value.code !== undefined && value.code !== 0)) throw new Error();
    return value.data ?? value;
  } catch (error) {
    if (deleted && error instanceof Error && (('stdout' in error && alreadyRemoved(error.stdout))
        || ('stderr' in error && alreadyRemoved(error.stderr)))) return {};
    // execFile failures include argv and stderr. Never expose either.
    throw new Error('lark_cli_failed');
  }
}

export async function authStatus(config, signal) {
  if (config.error) return config.error;
  try {
    const status = await cli(config, ['auth', 'status', '--json'], signal);
    const user = status.identities?.user ?? status.user;
    if (!user || user.available !== true || user.status !== 'ready' || user.tokenStatus !== 'valid') return 'user_not_ready';
    if (status.appId !== config.expectedAppId || user.openId !== config.expectedOwnerOpenId) return 'identity_mismatch';
    return null;
  } catch { return 'auth_status_unavailable'; }
}

export async function verifiedChats(config, signal, ids = config.allowChatIds) {
  const { expectedOwnerOpenId } = config;
  const chats = new Map();
  for (let index = 0; index < ids.length; index += 50) {
    const batch = ids.slice(index, index + 50);
    const data = await cli(config, ['api', 'POST', '/open-apis/im/v1/chats/batch_query', '--as', 'user',
      '--params', JSON.stringify({ user_id_type: 'open_id' }), '--data', JSON.stringify({ chat_ids: batch })], signal);
    if (!Array.isArray(data.items)) throw new Error('invalid_chat_response');
    const returned = new Set();
    for (const chat of data.items) {
      if (!batch.includes(chat?.chat_id)) continue;
      if (returned.has(chat.chat_id)) throw new Error('ambiguous_chat_response');
      returned.add(chat.chat_id);
      if (chat.external === false && ['p2p', 'group', 'topic'].includes(chat.chat_mode)) {
        const isInternalHumanDm = chat.chat_mode === 'p2p' && chat.p2p_target_type === 'user'
          && typeof chat.p2p_target_id === 'string' && /^ou_[\w-]{1,125}$/.test(chat.p2p_target_id);
        const peerOpenId = isInternalHumanDm ? chat.p2p_target_id : undefined;
        chats.set(chat.chat_id, { mode: chat.chat_mode, isInternalHumanDm, peerOpenId,
          isOwnerSelfChat: isInternalHumanDm && peerOpenId === expectedOwnerOpenId });
      }
    }
  }
  return chats;
}

function searchTime(value) {
  const time = typeof value === 'string' && value.includes('T') ? Date.parse(value) : Number(value);
  if (!Number.isSafeInteger(time) || time <= 0) return;
  return time < 10_000_000_000 ? time * 1000 : time;
}

/** Search is only an index. Discard any preview or author returned by it. */
export async function* searchCandidates(config, chatType, query, sinceMs, endMs, signal, spaced = false) {
  if (!['group', 'p2p'].includes(chatType) || !query.trim()
      || (chatType === 'p2p' && /^\/(ok|reject|cancel)$/i.test(query))) throw new Error('invalid_search');
  // Search rejects fractional seconds. Round outwards and let mget enforce the exact floor.
  const utc = seconds => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const time_range = { start_time: utc(Math.floor(sinceMs / 1000)),
    ...(endMs === undefined ? {} : { end_time: utc(Math.ceil(endMs / 1000)) }) };
  const body = JSON.stringify({ query, filter: { chat_type: chatType, time_range } });
  let pageToken;
  for (let page = 0; page < 3; page++) {
    if (page > 0 || spaced) await delay(2500, undefined, { signal });
    const params = { page_size: '35', ...(pageToken ? { page_token: pageToken } : {}) };
    const data = await cli(config, ['api', 'POST', '/open-apis/im/v1/messages/search', '--as', 'user',
      '--params', JSON.stringify(params), '--data', body], signal);
    const items = data.items ?? data.messages;
    if (!Array.isArray(items)) throw new Error('invalid_search_response');
    for (const item of items) {
      const meta = item?.meta_data ?? item;
      yield { messageId: meta?.message_id, chatId: meta?.chat_id, createdAtMs: searchTime(meta?.create_time) };
    }
    if (data.has_more !== true) break;
    if (!data.page_token || typeof data.page_token !== 'string' || pageToken === data.page_token) {
      throw new Error('invalid_search_pagination');
    }
    pageToken = data.page_token;
  }
}

export async function* messagesById(config, ids, signal) {
  for (let offset = 0; offset < ids.length; offset += 50) {
    const message_ids = ids.slice(offset, offset + 50);
    const params = { message_ids, card_msg_content_type: 'raw_card_content' };
    const data = await cli(config, ['api', 'GET', '/open-apis/im/v1/messages/mget', '--as', 'user',
      '--params', JSON.stringify(params)], signal);
    if (!Array.isArray(data.items)) throw new Error('invalid_mget_response');
    for (const item of data.items) if (message_ids.includes(item?.message_id)) yield item;
  }
}

export async function* messages(config, chatId, sinceMs, signal) {
  const tokens = new Set();
  let pageToken;
  do {
    const params = { container_id_type: 'chat', container_id: chatId, start_time: String(Math.floor(sinceMs / 1000)),
      sort_type: 'ByCreateTimeAsc', page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) };
    const data = await cli(config, ['api', 'GET', '/open-apis/im/v1/messages', '--as', 'user',
      '--params', JSON.stringify(params)], signal);
    if (!Array.isArray(data.items)) throw new Error('invalid_message_response');
    for (const item of data.items) {
      if (item?.chat_id === chatId) yield item;
    }
    if (data.has_more !== true) return;
    pageToken = data.page_token;
    if (typeof pageToken !== 'string' || !pageToken || tokens.has(pageToken) || tokens.size >= 100) {
      throw new Error('invalid_pagination');
    }
    tokens.add(pageToken);
  } while (pageToken);
}

// Only an explicit missing-reaction result is equivalent to a successful
// DELETE. Generic 404s, auth failures and malformed output retain ownership.
function alreadyRemoved(raw) {
  try {
    const value = JSON.parse(raw);
    const message = value?.error?.message ?? value?.msg ?? value?.message;
    return typeof message === 'string'
      && /^(?:the )?(?:message )?reaction(?:[ _]id)? (?:does not exist|not exist|not found|has been deleted|already deleted)[.!]?$/i.test(message.trim());
  } catch { return false; }
}

export function createReaction(config, { messageId, emojiType }, signal) {
  return cli(config, ['api', 'POST', '/open-apis/im/v1/messages/' + messageId + '/reactions', '--as', 'user',
    '--data', JSON.stringify({ reaction_type: { emoji_type: emojiType } })], signal, { mutation: true });
}

export function deleteReaction(config, { messageId, reactionId }, signal) {
  return cli(config, ['api', 'DELETE', '/open-apis/im/v1/messages/' + messageId + '/reactions/' + encodeURIComponent(reactionId),
    '--as', 'user'], signal, { mutation: true, deleted: true });
}
