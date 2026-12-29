import { authStatus, searchCandidates, messages, messagesById, verifiedChats, threadMessages, validThread } from './lark-cli.mjs';
import { CliError, mapReads, runtimeFor, pollMetrics } from './cli-runtime.mjs';
import { createDiscovery, permitted, requested } from './discovery.mjs';
import { allowsBare, prefixesFor, restrictPolicy, validChatId } from './config.mjs';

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
  let prefixAt, leadingAt;
  if (typeof post.title === 'string' && post.title) lines.push(post.title);
  for (const row of post.content) {
    if (!Array.isArray(row)) return;
    let line = '';
    for (const node of row) {
      if (node?.tag === 'at') {
        if (![...lines, line].join('').trim()) leadingAt = node.user_id;
        if (prefixBeforeAt([...lines, line].join('\n'), prefixes)) prefixAt = node.user_id;
        line += node.user_id;
      } else if (['text', 'md', 'a'].includes(node?.tag)) line += node.text ?? '';
      else hasAttachments = true;
    }
    lines.push(line);
  }
  return { text: lines.join('\n'), hasAttachments, prefixAt, leadingAt };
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
      || (item.thread_id && !validThread(item.thread_id))) return;
  const prefixes = prefixesFor(config.requested, mode === 'p2p' ? 'p2p' : 'group');
  const body = render(item, prefixes);
  if (!body?.text || (config.ownerSendSignature && body.text.includes(config.ownerSendSignature))) return;
  const isSelf = senderId === config.expectedOwnerOpenId;
  const group = mode !== 'p2p';
  const forwarded = Boolean(item.forwarded || item.is_forwarded || item.merge_forward || item.upper_message_id);
  if (!group && (!isInternalHumanDm || senderId !== peerOpenId || isSelf !== isOwnerSelfChat)) return;
  const discovered = group && config.groupScope === 'all_internal';
  const human = !group && (config.dmScope === 'all_internal_human'
    || (config.dmScope === 'allowlist' && config.requested?.dmScope === 'all_internal_human' && !isSelf));
  if (human && isOwnerSelfChat && config.allowOwnerSelfChatId && item.chat_id !== config.allowOwnerSelfChatId) return;
  const unprefixed = allowsBare(config.requested, group ? 'group' : 'p2p');
  if ((isSelf || discovered || human || unprefixed) && (forwarded || body.hasAttachments || item.has_attachments)) return;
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
    const rest = stripTriggerPrefix(body.text, prefixes);
    const at = mentions.find(m => m.isSelf && rest !== body.text && rest.startsWith(m.key)
      && /^(?:\s|$)/u.test(rest.slice(m.key.length))
      && (item.msg_type === 'post' ? body.prefixAt === m.key : /^@_[\w-]+$/.test(m.key)));
    if (at) at.afterPrefix = true;
  }
  // Lark text contains placeholders. Botmux classifies the visible leading names.
  for (const m of [...mentions].sort((a, b) => b.key.length - a.key.length)) {
    text = text.replaceAll(m.key, () => '@' + m.name);
  }
  const authored = body.text.trimStart();
  const target = mentions.find(m => m.isSelf && authored.startsWith(m.key) && /^\s/u.test(authored.slice(m.key.length))
    && (item.msg_type === 'post' ? body.leadingAt === m.key : /^@_[\w-]+$/.test(m.key)));
  const question = group && target ? authored.slice(target.key.length).trim() : authored.trim();
  // Apply the same evidence to a thread seed (including allowlisted
  // chats), a direct follow-up and an index hit during a later scan.
  if (item.thread_id && group && !isSelf && !target) return;
  const prefixed = ownerQuestion(question, [], prefixes);
  if (unprefixed && !prefixed && !decision.test(text.trim())) {
    // An unsigned self reply cannot be distinguished from a new question.
    // Require an explicit pin, opt-in and echo marker for this path.
    if (isSelf && (!isOwnerSelfChat || item.chat_id !== config.allowOwnerSelfChatId
        || !config.allowOwnerPrefixedCommands || !config.ownerSendSignature)) return;
    if (group && !target) return;
    if (!question || prefixes.includes(question.toLowerCase())
        || /^\/(ok|reject|cancel)(?:\s|$)/i.test(question) || (!group && question.startsWith('@'))) return;
  } else if (isSelf) {
    if (decision.test(text.trim())) {
      if (!group || !config.allowOwnerGroupDecisionCommands || !item.root_id || item.msg_type !== 'text'
          || mentions.length || !decision.test(body.text)) return;
    } else if (config.allowOwnerPrefixedCommands !== true || !ownerQuestion(text, group ? mentions : [], prefixes)) return;
  } else if (unprefixed && (!prefixed || (group && !target))) return;
  else if (human) {
    if (!ownerQuestion(body.text, [], prefixes)) return;
  } else if (discovered) {
    // Only a real leading owner mention in the authoritative body qualifies.
    if (!group || !target || !ownerQuestion(authored.slice(target.key.length), [], prefixes)) return;
  } else if (!hasPrefix(text, mentions, prefixes)) return;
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

// A cursor commits accepted IDs and only the searches that actually completed.
// A busy direct reader, failed query or long cooldown cannot move another
// (type, prefix) past an unseen message.
export function createInbox(local, now = Date.now) {
  const runtime = runtimeFor(local);
  const discovery = local.groupScope === 'all_internal' || local.dmScope === 'all_internal_human';
  let config, floor, seq = 0, acknowledged, offered, policyKey, epoch;
  // Committed search timestamps are independent of the disposable caches.
  // Forgetting them after refresh can fill all three pages with old IDs.
  const watermarks = new Map();
  let state = createDiscovery(runtime.clock, watermarks);
  const metadata = new Map(), seen = new Set();
  let pending = new Map(), selfShortcuts = 0;

  function invalidate() {
    metadata.clear();
    state = createDiscovery(runtime.clock, watermarks);
    pending.clear();
    selfShortcuts = 0;
    if (offered) offered.key = undefined;
  }
  function remember(id) {
    seen.add(id);
    if (seen.size > 8192) seen.delete(seen.values().next().value);
  }
  async function lookup(ids, signal) {
    const time = now();
    for (const [id, entry] of metadata) if (entry.expires <= time) metadata.delete(id);
    const missing = [];
    for (const id of new Set(ids)) {
      if (!id || config.excludeChatIds.includes(id)) continue;
      config.metrics?.cache(metadata.has(id));
      if (!metadata.has(id)) missing.push(id);
    }
    if (!missing.length) return;
    const verified = await verifiedChats(config, signal, missing);
    for (const id of missing) metadata.set(id, { expires: time + 30_000, chat: verified.get(id) });
  }
  function admitted(id, type) {
    const chat = metadata.get(id)?.chat;
    if (type && type !== (chat?.mode === 'p2p' ? 'p2p' : 'group')) return;
    if (permitted(config, id, chat)) return chat;
  }
  async function hydrate(candidates, unique, signal) {
    if (!candidates.size) return;
    await lookup([...candidates.values()].map(v => v?.chatId), signal);
    const ids = [], ignored = [];
    for (const [id, hit] of candidates) {
      if (seen.has(id) || unique.has(id)) continue;
      if (hit && admitted(hit.chatId, hit.type)) ids.push(id);
      else ignored.push(id);
    }
    for await (const item of messagesById(config, ids, signal)) {
      const id = item.message_id;
      if (unique.has(id)) continue;
      const hit = candidates.get(id);
      if (item.chat_id !== hit.chatId) {
        ignored.push(id);
        continue;
      }
      const entry = project(item, metadata.get(item.chat_id).chat, config);
      if (entry && entry.createdAtMs >= floor) unique.set(id, entry);
      else ignored.push(id);
    }
    for (const id of ignored) if (!unique.has(id)) remember(id);
  }

  async function search(plan, cold, unique, marks, signal) {
    const candidates = new Map();
    for (const { type, query, key, last } of plan) {
      const began = now();
      const start = cold ? floor - 60_000 : Math.max(floor, (marks.get(key) ?? last ?? floor) - 60_000);
      // A filter-only query must have both bounds. Catch up in finite slices.
      const end = cold ? floor : query && began - start <= 120_000 ? undefined
        : Math.min(start + 120_000, Math.max(start + 1, began));
      let hadPage = false;
      try {
        const pages = searchCandidates(config, type, query, start, end, signal, () => { hadPage = true; });
        for await (const { messageId: id, chatId, createdAtMs } of pages) {
          if (!messageId(id) || !validChatId(chatId) || seen.has(id) || unique.has(id)
              || !requested(config, chatId, type) || (type === 'group' && chatId === config.allowOwnerSelfChatId)) continue;
          if (cold) {
            if (createdAtMs === undefined || createdAtMs <= floor) remember(id);
            continue;
          }
          if (createdAtMs !== undefined && createdAtMs < Math.floor(floor / 1000) * 1000) continue;
          const conflict = candidates.has(id) && candidates.get(id)?.chatId !== chatId;
          candidates.set(id, conflict ? null : { chatId, type });
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CliError && error.deferred) {
          // A full first page cannot monopolize a small rolling budget.
          if (hadPage) state.attempted(type, cold);
          break;
        }
        state.attempted(type, cold);
        // Only a failed fallback search can be isolated. Metadata, policy,
        // identity and hydration errors must still reject the whole poll.
        if (!(unique.size && error instanceof CliError && error.source === 'search'
            && ['rate_limited', 'timeout'].includes(error.kind))) throw error;
        break;
      }
      state.attempted(type, cold);
      marks.set(key, end ?? began);
    }
    await hydrate(candidates, unique, signal);
  }

  async function collect(since, limit, cold, marks, activeBudget, signal) {
    const self = config.allowOwnerSelfChatId;
    const fixed = (discovery ? (self && config.allowOwnerPrefixedCommands ? [self] : []) : config.allowChatIds)
      .filter(id => requested(config, id, 'p2p') || (!discovery && requested(config, id, 'group')));
    const hot = state.hot(config);
    await lookup([...fixed, ...hot.map(row => row.id)], signal);
    const unique = new Map();
    async function read({ id, thread, type, phase, peer, expires }) {
      const chat = admitted(id, type);
      if (!chat || (thread && (expires <= runtime.clock() || peer !== chat.peerOpenId))) {
        if (thread) state.forget(thread);
        return;
      }
      const start = cold ? floor : Math.max(floor, since - (phase === 'activeDirect' ? 60_000 : 5000));
      const stream = thread ? threadMessages(config, thread, id, signal) : messages(config, id, start, signal, phase);
      let count = 0;
      for await (const item of stream) {
        if (cold) {
          if (messageId(item.message_id) && Number(item.create_time) <= floor) remember(item.message_id);
          continue;
        }
        if (seen.has(item.message_id) || unique.has(item.message_id) || !(Number(item.create_time) >= floor)) continue;
        const entry = project(item, chat, config);
        if (!entry || (thread && (entry.forwarded || entry.hasAttachments))) continue;
        unique.set(entry.openMessageId, entry);
        if (++count > limit) break;
      }
    }
    const jobs = fixed.map(id => ({ id, phase: id === self ? 'directSelf' : 'directChat' }));
    // Don't make an already verified self message wait behind every thread
    // on the default serial reader. Neither discovery nor search is skipped,
    // and a busy self chat can defer threads at most twice in succession.
    if (discovery && config.maxReadConcurrency === 1 && jobs.length && hot.length) await read(jobs.shift());
    if (unique.size && selfShortcuts < 2) selfShortcuts++;
    else {
      selfShortcuts = 0;
      await mapReads([...jobs, ...hot.map(row => ({ ...row, phase: 'hotThread' }))], config.maxReadConcurrency, async job => {
        try { await read(job); }
        catch (error) {
          signal.throwIfAborted();
          if (!job.thread || !(error instanceof CliError) || error.kind.startsWith('auth_')) throw error;
          // A stale thread must not disable polling of unrelated chats.
          state.forget(job.thread);
          if (!error.source) config.metrics?.error('hotThread', error);
        }
      });
    }
    const { active, searches } = await state.plan(config, cold, unique.size > 0, signal);
    if (active.length && activeBudget.left) {
      await lookup(active, signal);
      const selected = active.filter(id => admitted(id)).slice(0, activeBudget.left);
      activeBudget.left -= selected.length;
      await mapReads(selected.map(id => ({ id, phase: 'activeDirect' })), config.maxReadConcurrency, read);
    }
    if (pending.size) await hydrate(pending, unique, signal);
    if (searches.length) await search(searches, cold, unique, marks, signal);
    return [...unique.values()].sort((a, b) => a.createdAtMs - b.createdAtMs || a.openMessageId.localeCompare(b.openMessageId));
  }

  async function checkIdentity(signal) {
    const reason = await authStatus(config, signal);
    if (!reason && runtime.epoch === epoch) return;
    invalidate();
    return { ok: false, code: reason ?? 'identity_mismatch', message: 'Inbound identity unavailable' };
  }

  async function poll({ since, waitSec, limit = 100, effectivePolicy }, signal, metrics) {
    const restricted = restrictPolicy(local, effectivePolicy);
    if (!restricted) {
      invalidate();
      return { ok: false, code: 'invalid_policy' };
    }
    config = { ...restricted, metrics };
    const nextPolicy = JSON.stringify(effectivePolicy);
    if (nextPolicy !== policyKey) watermarks.clear();
    if (nextPolicy !== policyKey || runtime.epoch !== epoch) invalidate();
    policyKey = nextPolicy;
    epoch = runtime.epoch;
    const deadline = runtime.clock() + Math.min(discovery ? 11 : 60, waitSec) * 1000;
    const unavailable = await checkIdentity(signal);
    if (unavailable) return unavailable;
    if (offered && since === offered.cursor) {
      offered.ids.forEach(remember);
      if (offered.key) {
        state.commit(offered.marks, offered.until);
        pending = offered.tail;
      }
      acknowledged = offered.cursor;
      offered = undefined;
    }
    const cold = since === 'now' || !acknowledged;
    if (!cold && since !== acknowledged) return { ok: false, code: 'invalid_cursor', message: 'Unknown cursor' };
    const requestKey = JSON.stringify([since, limit, effectivePolicy]);
    if (!cold && offered?.key === requestKey && offered.ids.length) return offered.response;
    if (cold) {
      floor = now();
      watermarks.clear();
      seen.clear();
      invalidate();
      acknowledged = offered = undefined;
    }
    const sinceMs = cold ? floor : Number(acknowledged.split(':')[1]);
    const marks = new Map(), activeBudget = { left: config.maxActiveDirectChatsPerPoll };
    let until, batch;
    for (;;) {
      until = now();
      batch = await collect(sinceMs, limit, cold, marks, activeBudget, signal);
      if (cold || batch.length || runtime.clock() >= deadline || (discovery && runtime.clock() + 1500 >= deadline)) break;
      await runtime.sleep(Math.min(discovery ? 1500 : 2000, deadline - runtime.clock()), signal);
      const changed = await checkIdentity(signal);
      if (changed) return changed;
    }
    if (batch.length || runtime.epoch !== epoch) {
      const changed = await checkIdentity(signal);
      if (changed) return changed;
    }
    signal.throwIfAborted();
    const output = [], tail = new Map();
    let bytes = 0;
    for (const row of batch) {
      const size = Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size > 1000_000) continue;
      if (tail.size || output.length >= limit || bytes + size > 1000_000) {
        until = Math.min(until, row.createdAtMs);
        if (!discovery) break;
        // Keep only IDs. Even a withheld page must be re-authorized and
        // hydrated when its query is not due on the following scan.
        tail.set(row.openMessageId, { chatId: row.chatId, type: row.chatType });
        continue;
      }
      output.push(row);
      bytes += size;
    }
    state.register(config, output);
    const cursor = 'v1:' + until + ':' + ++seq;
    const response = { ok: true, platform: 'lark', self: { openId: config.expectedOwnerOpenId }, cursor, messages: output,
      ...(config.probeFailure ? { activeProbeError: config.probeFailure } : {}) };
    offered = { cursor, key: requestKey, response, ids: output.map(m => m.openMessageId), marks, until, tail };
    return response;
  }
  return async (input, signal) => {
    const metrics = local.telemetry ? pollMetrics(runtime, local.maxReadConcurrency) : undefined;
    try { return await poll(input, signal, metrics); }
    catch (error) {
      if (runtime.epoch !== epoch) invalidate();
      if (!(error instanceof CliError && error.source)) metrics?.error('poll', error);
      throw error;
    } finally { metrics?.finish(); }
  };
}
