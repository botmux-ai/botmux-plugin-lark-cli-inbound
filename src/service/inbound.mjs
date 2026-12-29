import { setTimeout as delay } from 'node:timers/promises';
import { authStatus, searchCandidates, messages, messagesById, verifiedChats } from './lark-cli.mjs';
import { restrictPolicy, validChatId } from './config.mjs';

const messageId = id => typeof id === 'string' && /^om_[\w-]{1,251}$/.test(id);
const openId = id => typeof id === 'string' && /^ou_[\w-]{1,125}$/.test(id);
const decision = /^\/(ok|reject|cancel)(\s+[a-f0-9-]{36})?$/i;

function stripTriggerPrefix(text, prefixes) {
  const match = /^\s*(\S+)\s+/u.exec(text);
  return match && prefixes.includes(match[1].toLowerCase()) ? text.slice(match[0].length) : text;
}

function prefixBeforeAt(text, prefixes) {
  const match = /^\s*(\S+)\s+$/u.exec(text);
  return !!match && prefixes.includes(match[1].toLowerCase());
}

function render(item, prefixes) {
  let body;
  try { body = JSON.parse(item.body.content); } catch { return; }
  if (item.msg_type === 'text') return typeof body?.text === 'string' ? { text: body.text, hasAttachments: false } : undefined;
  if (item.msg_type !== 'post') return;
  const post = body?.zh_cn ?? body?.en_us ?? body;
  if (!Array.isArray(post?.content)) return;
  let hasAttachments = false;
  const lines = [];
  let prefixAt;
  if (typeof post.title === 'string' && post.title) lines.push(post.title);
  for (const row of post.content) {
    if (!Array.isArray(row)) return;
    let line = '';
    for (const node of row) {
      if (node?.tag === 'at') {
        if (prefixBeforeAt([...lines, line].join('\n'), prefixes)) prefixAt = node.user_id;
        line += node.user_id;
      } else if (['text', 'md', 'a'].includes(node?.tag)) line += node.text ?? '';
      else hasAttachments = true;
    }
    lines.push(line);
  }
  return { text: lines.join('\n'), hasAttachments, prefixAt };
}

function hasPrefix(text, mentions, prefixes) {
  if (!prefixes.length) return false;
  let rest = text.trimStart();
  for (let i = 0; i < mentions.length; i++) {
    const found = mentions.find(m => rest.startsWith('@' + m.name) && /^\s/.test(rest.slice(m.name.length + 1)));
    if (!found) break;
    rest = rest.slice(found.name.length + 1).trimStart();
  }
  return prefixes.includes(rest.split(/\s/u, 1)[0].toLowerCase());
}

function ownerQuestion(text, mentions, prefixes) {
  let authored = text.trimStart();
  const self = mentions.find(m => m.isSelf && authored.startsWith('@' + m.name)
    && /^\s/u.test(authored.slice(m.name.length + 1)));
  if (self) authored = authored.slice(self.name.length + 1).trimStart();
  const token = /^(\S+)\s+\S/u.exec(authored)?.[1];
  return !!token && prefixes.includes(token.toLowerCase());
}

function project(item, { mode, isOwnerSelfChat, peerOpenId, isInternalHumanDm }, config) {
  const id = item.message_id;
  const senderId = item.sender?.id;
  const createdAtMs = Number(item.create_time);
  if (!messageId(id) || !openId(senderId) || item.sender?.sender_type !== 'user'
      || item.deleted || item.recalled || item.is_private || item.is_ephemeral || item.visible_to_user_id
      || !Number.isSafeInteger(createdAtMs) || createdAtMs <= 0
      || (item.root_id && !messageId(item.root_id)) || (item.parent_id && !messageId(item.parent_id))
      || (item.thread_id && (typeof item.thread_id !== 'string' || item.thread_id.length > 256))) return;
  const body = render(item, config.triggerPrefixes);
  if (!body?.text || (config.ownerSendSignature && body.text.includes(config.ownerSendSignature))) return;
  const isSelf = senderId === config.expectedOwnerOpenId;
  const group = mode !== 'p2p';
  const forwarded = Boolean(item.forwarded || item.is_forwarded || item.merge_forward || item.upper_message_id);
  if (!group && (!isInternalHumanDm || senderId !== peerOpenId || isSelf !== isOwnerSelfChat)) return;
  const discovered = group && config.groupScope === 'all_internal';
  const human = !group && (config.dmScope === 'all_internal_human'
    || (config.dmScope === 'allowlist' && config.requested?.dmScope === 'all_internal_human' && !isSelf));
  if (human && isOwnerSelfChat && config.allowOwnerSelfChatId && item.chat_id !== config.allowOwnerSelfChatId) return;
  if ((isSelf || discovered || human) && (forwarded || body.hasAttachments || item.has_attachments)) return;
  // A configured self DM must not fall through to group rules on a metadata mismatch.
  if (isSelf && (item.chat_id === config.allowOwnerSelfChatId ? !isOwnerSelfChat : !group && !human)) return;

  const mentions = [];
  let text = body.text;
  if (!Array.isArray(item.mentions ?? []) || item.mentions?.length > 50) return;
  for (const mention of item.mentions ?? []) {
    const who = mention?.id?.open_id ?? mention?.id;
    if (!openId(who) || typeof mention.key !== 'string' || !mention.key) return;
    const name = typeof mention.name === 'string' && mention.name.trim() ? mention.name.trim() : mention.key.replace(/^@/, '');
    mentions.push({ openId: who, name, key: mention.key, isSelf: who === config.expectedOwnerOpenId });
  }
  // A matching display name alone is not evidence: it can be typed by hand
  // while the actual mention occurs later in the same message.
  if (isOwnerSelfChat) {
    const rest = stripTriggerPrefix(body.text, config.triggerPrefixes);
    const at = mentions.find(m => m.isSelf && rest !== body.text && rest.startsWith(m.key)
      && /^(?:\s|$)/u.test(rest.slice(m.key.length))
      && (item.msg_type === 'post' ? body.prefixAt === m.key : /^@_[\w-]+$/.test(m.key)));
    if (at) at.afterPrefix = true;
  }
  // Lark text contains placeholders. Botmux classifies the visible leading names.
  for (const m of [...mentions].sort((a, b) => b.key.length - a.key.length)) {
    text = text.replaceAll(m.key, () => '@' + m.name);
  }
  if (isSelf) {
    if (decision.test(text.trim())) {
      if (!group || !config.allowOwnerGroupDecisionCommands || !item.root_id || item.msg_type !== 'text'
          || mentions.length || !decision.test(body.text)) return;
    } else if (config.allowOwnerPrefixedCommands !== true || !ownerQuestion(text, group ? mentions : [], config.triggerPrefixes)) return;
  } else if (human) {
    if (!ownerQuestion(body.text, [], config.triggerPrefixes)) return;
  } else if (discovered) {
    // Only a real leading owner mention in the authoritative body qualifies.
    const authored = body.text.trimStart();
    const target = mentions.find(m => m.isSelf && authored.startsWith(m.key) && /^\s/u.test(authored.slice(m.key.length)));
    if (!group || !target || !ownerQuestion(authored.slice(target.key.length), [], config.triggerPrefixes)) return;
  } else if (!hasPrefix(text, mentions, config.triggerPrefixes)) return;
  return {
    eventId: id, providerMessageId: id, openMessageId: id, chatId: item.chat_id,
    providerChatId: item.chat_id, openChatId: item.chat_id,
    chatType: group ? 'group' : 'p2p', chatMode: group ? mode : 'direct', isExternal: false,
    ...(isOwnerSelfChat ? { ownerSelfChat: { chatId: item.chat_id, peerOpenId } } : {}),
    ...(human ? { p2pPeer: { chatId: item.chat_id, peerOpenId, isOwnerSelfChat, isExternal: false } } : {}),
    ...(isSelf && item.msg_type === 'post' ? { postContent: item.body.content } : {}),
    ...(item.root_id ? { rootMessageId: item.root_id } : {}),
    ...(item.parent_id ? { parentMessageId: item.parent_id } : {}),
    ...(item.thread_id ? { threadId: item.thread_id } : {}),
    sender: { openId: senderId, senderType: 'user', isSelf }, mentions, text,
    createdAtMs, hasAttachments: body.hasAttachments || item.has_attachments === true, forwarded,
  };
}

// One Botmux session per app. Commit IDs only when the caller acknowledges
// the cursor. A lost HTTP response or failed delivery can retry the same batch.
export function createInbox(local, now = Date.now) {
  let config, excluded, floor, seq = 0, acknowledged, offered;
  const discover = local.groupScope === 'all_internal';
  const discoverDms = local.dmScope === 'all_internal_human';
  const metadata = new Map();
  const positions = { group: 0, p2p: 0 };
  let nextType = 'group', searched = false;
  function requested(id, type) {
    const policy = config.requested;
    if (excluded.has(id) || config.noMatch) return false;
    if (!policy) return true;
    const scope = type === 'group' ? policy.groupScope : policy.dmScope;
    if (scope === 'disabled') return false;
    if (scope === 'inherit' && (discoverDms || policy.groupScope === 'disabled')) return false;
    if (scope === 'owner_self_only' && id !== config.allowOwnerSelfChatId) return false;
    if (scope === 'allowlist' || scope === 'owner_self_only'
        || (scope === 'inherit' && policy.groupScope === 'allowlist')) return policy.allowChatIds?.includes(id) === true;
    return true;
  }
  async function lookup(ids, signal) {
    const time = now();
    for (const [id, entry] of metadata) if (entry.expires <= time) metadata.delete(id);
    const missing = [...new Set(ids)].filter(id => id && !metadata.has(id));
    if (!missing.length) return;
    const verified = await verifiedChats(config, signal, missing);
    for (const id of missing) metadata.set(id, { expires: time + 30_000, chat: verified.get(id) });
  }
  const seen = new Set();
  function remember(id) {
    seen.add(id);
    if (seen.size > 8192) seen.delete(seen.values().next().value);
  }

  async function collectSearch(type, since, cold, unique, signal) {
    const start = cold ? floor - 60_000 : Math.max(floor, since - 60_000);
    const candidates = new Map();
    const queries = [...config.triggerPrefixes];
    if (type === 'group' && config.allowOwnerGroupDecisionCommands && !queries.includes('/ok')) queries.push('/ok');
    // In dual mode rotate one query per scan so prefixes and large result sets
    // cannot monopolize a long poll. Every scan still covers the overlap.
    const count = discoverDms ? Math.min(queries.length, 1) : queries.length;
    for (let index = 0; index < count; index++) {
      const query = queries[positions[type] % queries.length];
      const hits = searchCandidates(config, type, query, start, cold ? floor : undefined, signal, searched);
      searched = true;
      for await (const { messageId: id, chatId, createdAtMs } of hits) {
        if (!messageId(id) || !validChatId(chatId) || seen.has(id) || unique.has(id)
            || !requested(chatId, type) || (type === 'group' && chatId === config.allowOwnerSelfChatId)) continue;
        if (cold) {
          if (createdAtMs === undefined || createdAtMs <= floor) remember(id);
          continue;
        }
        // A second-resolution hit in the startup second still needs an exact mget timestamp.
        if (createdAtMs !== undefined && createdAtMs < Math.floor(floor / 1000) * 1000) continue;
        // Conflicting search hits cannot select a conversation for a message.
        candidates.set(id, candidates.has(id) && candidates.get(id) !== chatId ? null : chatId);
      }
      positions[type]++;
    }
    if (!candidates.size) return;
    await lookup([...candidates.values()], signal);
    // A rejected hit must remain rejected if the group's membership changes
    // before the overlap window expires. Fresh message IDs get a fresh check.
    const ids = [], ignored = [];
    for (const [id, chatId] of candidates) {
      const chat = metadata.get(chatId)?.chat;
      if (type === 'group' ? ['group', 'topic'].includes(chat?.mode)
        : chat?.isInternalHumanDm && (chatId !== config.allowOwnerSelfChatId || chat.isOwnerSelfChat)) ids.push(id);
      else ignored.push(id);
    }
    for await (const item of messagesById(config, ids, signal)) {
      const id = item.message_id;
      if (unique.has(id)) continue;
      if (item.chat_id !== candidates.get(id)) {
        ignored.push(id);
        continue;
      }
      const entry = project(item, metadata.get(item.chat_id).chat, config);
      if (entry && entry.createdAtMs >= floor) unique.set(id, entry);
      else ignored.push(id);
    }
    // Do not repeatedly hydrate rejected search hits during the overlap window.
    // Accepted IDs are committed only on acknowledgement, including paged tails.
    for (const id of ignored) if (!unique.has(id)) remember(id);
  }

  function collectInternalDms(since, cold, unique, signal) {
    return collectSearch('p2p', since, cold, unique, signal);
  }

  async function collect(since, limit, cold, signal) {
    const self = config.allowOwnerSelfChatId;
    const directIds = (discover || discoverDms
      ? (self && config.allowOwnerPrefixedCommands ? [self] : [])
      : config.allowChatIds).filter(id => requested(id, 'p2p') || (!discover && requested(id, 'group')));
    await lookup(directIds, signal);
    const start = cold ? floor : Math.max(floor, since - 5_000);
    const unique = new Map();
    for (const id of directIds) {
      const chat = metadata.get(id)?.chat;
      if (!chat || !requested(id, chat.mode === 'p2p' ? 'p2p' : 'group')) continue;
      if (chat.mode === 'p2p' && !chat.isInternalHumanDm) continue;
      if ((discover || discoverDms || id === self) && !chat.isOwnerSelfChat) continue;
      if (chat.mode === 'p2p' && config.dmScope === 'owner_self_only' && (id !== self || !chat.isOwnerSelfChat)) continue;
      let count = 0;
      for await (const item of messages(config, id, start, signal)) {
        if (cold) {
          if (messageId(item.message_id)) remember(item.message_id);
          continue;
        }
        if (seen.has(item.message_id) || unique.has(item.message_id) || Number(item.create_time) < floor) continue;
        const entry = project(item, chat, config);
        if (entry) {
          unique.set(entry.openMessageId, entry);
          if (++count > limit) break;
        }
      }
    }
    const groups = discover && config.requested?.groupScope !== 'disabled';
    const dms = discoverDms && (!config.requested || ['allowlist', 'all_internal_human'].includes(config.requested.dmScope));
    if (!config.noMatch && (groups || dms) && (!discoverDms || !unique.size)) {
      const scanDms = dms && (!groups || nextType === 'p2p');
      if (groups && dms) nextType = scanDms ? 'group' : 'p2p';
      if (!scanDms) await collectSearch('group', since, cold, unique, signal);
      if (scanDms || (cold && dms)) await collectInternalDms(since, cold, unique, signal);
    }
    return [...unique.values()].sort((a, b) => a.createdAtMs - b.createdAtMs || a.openMessageId.localeCompare(b.openMessageId));
  }

  async function checkIdentity(signal) {
    const reason = await authStatus(config, signal);
    if (!reason) return;
    metadata.clear();
    return { ok: false, code: reason, message: 'Inbound identity unavailable' };
  }

  return async function poll({ since, waitSec, limit = 100, effectivePolicy }, signal) {
    config = restrictPolicy(local, effectivePolicy);
    if (!config) return { ok: false, code: 'invalid_policy' };
    excluded = new Set(config.excludeChatIds);
    const deadline = now() + Math.min(discoverDms ? 11 : 60, waitSec) * 1000;
    const unavailable = await checkIdentity(signal);
    if (unavailable) return unavailable;
    if (offered && since === offered.cursor) {
      offered.ids.forEach(remember);
      acknowledged = offered.cursor;
      offered = undefined;
    }
    // A service restart cannot recover an old in-memory seen set. Baseline
    // again instead of trusting arbitrary timestamps supplied by a client.
    const cold = since === 'now' || !acknowledged;
    if (!cold && since !== acknowledged) return { ok: false, code: 'invalid_cursor', message: 'Unknown cursor' };
    // Repeat the same unacknowledged batch even when a rotating search would
    // switch to another scope. Recheck identity and never reuse across policy changes.
    const requestKey = JSON.stringify([since, limit, effectivePolicy]);
    if (!cold && offered?.key === requestKey && offered.ids.length) return offered.response;
    if (cold) {
      floor = now();
      seen.clear();
      metadata.clear();
      nextType = 'group';
      searched = false;
      positions.group = positions.p2p = 0;
      acknowledged = offered = undefined;
    }
    const sinceMs = cold ? floor : Number(acknowledged.split(':')[1]);
    let until, batch;
    for (;;) {
      until = now();
      batch = await collect(sinceMs, limit, cold, signal);
      if (cold) break;
      // CLI sessions can change during a long poll. Bind both ends of a
      // nonempty read to the configured user before offering any events.
      if (batch.length) {
        const changed = await checkIdentity(signal);
        if (changed) return changed;
        break;
      }
      if (now() >= deadline || (discoverDms && now() + 3000 >= deadline)) break;
      await delay(Math.min(discover ? 3000 : 2000, deadline - now()), undefined, { signal });
      const changed = await checkIdentity(signal);
      if (changed) return changed;
    }
    signal.throwIfAborted();
    // Leave room under the gateway's 1 MiB response limit. Never advance
    // beyond the first withheld message, including equal-time page boundaries.
    const output = [];
    let bytes = 0;
    for (const row of batch) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size > 1000_000) continue;
      if (output.length >= limit || bytes + size > 1000_000) {
        until = Math.min(until, row.createdAtMs);
        break;
      }
      output.push(row);
      bytes += size;
    }
    const cursor = 'v1:' + until + ':' + ++seq;
    const response = { ok: true, platform: 'lark', self: { openId: config.expectedOwnerOpenId }, cursor, messages: output };
    offered = { cursor, key: requestKey, response, ids: output.map(m => m.openMessageId) };
    return response;
  };
}
