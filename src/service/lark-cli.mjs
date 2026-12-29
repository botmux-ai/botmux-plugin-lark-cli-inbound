import { cli, CliError, identityReason, mapReads } from './cli-runtime.mjs';
import { allowsBare, validChatId } from './config.mjs';

export async function authStatus(config, signal) {
  if (config.error) return config.error;
  try {
    const status = await cli(config, 'auth', ['auth', 'status', '--json'], signal);
    const reason = identityReason(config, status);
    if (reason) config.metrics?.error('auth', new CliError('auth_required'));
    return reason;
  } catch {
    signal.throwIfAborted();
    return 'auth_status_unavailable';
  }
}

const api = (method, path, params, data) => ['api', method, '/open-apis/im/v1/' + path,
  '--as', 'user', '--params', JSON.stringify(params), ...(data ? ['--data', JSON.stringify(data)] : [])];

function items(data) {
  if (!Array.isArray(data?.items)) throw new CliError('invalid_response');
  return data.items;
}

function batches(ids) {
  return Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) => ids.slice(i * 50, i * 50 + 50));
}

export async function verifiedChats(config, signal, ids = config.allowChatIds) {
  const chats = new Map();
  await mapReads(batches(ids), config.maxReadConcurrency, async batch => {
    const data = await cli(config, 'metadata',
      api('POST', 'chats/batch_query', { user_id_type: 'open_id' }, { chat_ids: batch }), signal);
    const returned = new Set();
    for (const chat of items(data)) {
      if (!batch.includes(chat?.chat_id)) continue;
      if (returned.has(chat.chat_id)) throw new CliError('invalid_response');
      returned.add(chat.chat_id);
      if (chat.external !== false || (chat.chat_status && chat.chat_status !== 'normal')
          || !['p2p', 'group', 'topic'].includes(chat.chat_mode)) continue;
      const isInternalHumanDm = chat.chat_mode === 'p2p' && chat.p2p_target_type === 'user'
        && typeof chat.p2p_target_id === 'string' && /^ou_[\w-]{1,125}$/.test(chat.p2p_target_id);
      const peerOpenId = isInternalHumanDm ? chat.p2p_target_id : undefined;
      chats.set(chat.chat_id, { mode: chat.chat_mode, isInternalHumanDm, peerOpenId,
        isOwnerSelfChat: isInternalHumanDm && peerOpenId === config.expectedOwnerOpenId });
    }
  });
  return chats;
}

// Order only. No chat attributes from this endpoint confer authority.
export async function activeChats(config, types, signal) {
  const data = await cli(config, 'activeProbe', api('GET', 'chats', {
    sort_type: 'ByActiveTimeDesc', user_id_type: 'open_id', page_size: config.activeChatPageSize, types,
  }), signal);
  const ids = items(data).slice(0, config.activeChatPageSize).map(c => c?.chat_id);
  if (!ids.every(validChatId) || new Set(ids).size !== ids.length) throw new CliError('invalid_response');
  return ids;
}

function searchTime(value) {
  const time = typeof value === 'string' && value.includes('T') ? Date.parse(value) : Number(value);
  if (!Number.isSafeInteger(time) || time <= 0) return;
  return time < 10_000_000_000 ? time * 1000 : time;
}

/** Search is only an index. Discard any preview or author returned by it. */
export async function* searchCandidates(config, chatType, query, sinceMs, endMs, signal, onPage = () => {}) {
  const unprefixed = query === '';
  if (!['group', 'p2p'].includes(chatType)
      || (unprefixed && (!config.requested || !allowsBare(config.requested, chatType) || !Number.isFinite(endMs)
        || !(endMs > sinceMs) || endMs - sinceMs > 120_000))
      || (!unprefixed && !query.trim())
      || (chatType === 'p2p' && /^\/(ok|reject|cancel)$/i.test(query))) throw new CliError('invalid_parameters');
  // Search rejects fractional seconds. Round outwards and let mget enforce the exact floor.
  const utc = seconds => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const time_range = { start_time: utc(Math.floor(sinceMs / 1000)),
    ...(endMs === undefined ? {} : { end_time: utc(Math.ceil(endMs / 1000)) }) };
  const filter = { chat_type: chatType, time_range, ...(unprefixed && chatType === 'group' ? { is_at_me: true } : {}) };
  const tokens = new Set();
  let pageToken;
  for (let page = 0; page < 3; page++) {
    const params = { page_size: '35', ...(pageToken ? { page_token: pageToken } : {}) };
    const data = await cli(config, 'search', api('POST', 'messages/search', params, { query, filter }), signal);
    onPage();
    for (const item of items({ items: data.items ?? data.messages })) {
      const meta = item?.meta_data ?? item;
      yield { messageId: meta?.message_id, chatId: meta?.chat_id, createdAtMs: searchTime(meta?.create_time) };
    }
    if (data.has_more !== true) break;
    pageToken = data.page_token;
    if (!pageToken || typeof pageToken !== 'string' || tokens.has(pageToken)) throw new CliError('invalid_response');
    tokens.add(pageToken);
  }
}

export async function* messagesById(config, ids, signal) {
  const groups = await mapReads(batches(ids), config.maxReadConcurrency, async message_ids => {
    const params = { message_ids, card_msg_content_type: 'raw_card_content' };
    const data = await cli(config, 'mget', api('GET', 'messages/mget', params), signal);
    return items(data).filter(item => message_ids.includes(item?.message_id));
  });
  for (const group of groups) yield* group;
}

export async function* messages(config, chatId, sinceMs, signal, phase = 'directChat') {
  const tokens = new Set();
  let pageToken;
  const active = phase === 'activeDirect';
  do {
    const params = { container_id_type: 'chat', container_id: chatId, start_time: String(Math.floor(sinceMs / 1000)),
      sort_type: active ? 'ByCreateTimeDesc' : 'ByCreateTimeAsc', page_size: 50, ...(pageToken ? { page_token: pageToken } : {}) };
    const data = await cli(config, phase, api('GET', 'messages', params), signal);
    for (const item of items(data)) if (item?.chat_id === chatId) yield item;
    if (active || data.has_more !== true) return;
    pageToken = data.page_token;
    if (typeof pageToken !== 'string' || !pageToken || tokens.has(pageToken) || tokens.size >= 100) {
      throw new CliError('invalid_response');
    }
    tokens.add(pageToken);
  } while (pageToken);
}

export const validThread = id => typeof id === 'string' && /^omt_[\w-]{1,251}$/.test(id);

export async function* threadMessages(config, threadId, chatId, signal) {
  if (!validThread(threadId) || !validChatId(chatId)) throw new CliError('invalid_parameters');
  // Thread containers do not support either time parameter.
  const data = await cli(config, 'hotThread', api('GET', 'messages', {
    container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc', page_size: config.hotThreadPageSize,
  }), signal);
  for (const item of items(data).slice(0, config.hotThreadPageSize)) {
    if (!item || (item.chat_id != null && item.chat_id !== chatId)
        || (item.thread_id != null && item.thread_id !== threadId)) continue;
    yield { ...item, chat_id: chatId, thread_id: threadId };
  }
}

export function createReaction(config, { messageId, emojiType }, signal) {
  return cli(config, 'reaction', ['api', 'POST', '/open-apis/im/v1/messages/' + messageId + '/reactions', '--as', 'user',
    '--data', JSON.stringify({ reaction_type: { emoji_type: emojiType } })], signal, { mutation: true });
}

export function deleteReaction(config, { messageId, reactionId }, signal) {
  return cli(config, 'reaction', ['api', 'DELETE', '/open-apis/im/v1/messages/' + messageId + '/reactions/' + encodeURIComponent(reactionId),
    '--as', 'user'], signal, { mutation: true, deleted: true });
}
