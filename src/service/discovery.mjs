import { activeChats, validThread } from './lark-cli.mjs';
import { CliError } from './cli-runtime.mjs';
import { allowsBare, prefixesFor } from './config.mjs';

export function requested(config, id, type) {
  const policy = config.requested;
  if (config.excludeChatIds.includes(id)) return false;
  const scope = type === 'group' ? policy.groupScope : policy.dmScope;
  if (scope === 'disabled') return false;
  if (scope === 'inherit' && (config.dmScope === 'all_internal_human' || policy.groupScope === 'disabled')) return false;
  if (scope === 'owner_self_only' && id !== config.allowOwnerSelfChatId) return false;
  if (scope === 'allowlist' || scope === 'owner_self_only'
      || (scope === 'inherit' && policy.groupScope === 'allowlist')) return policy.allowChatIds?.includes(id) === true;
  return true;
}

// Check the authoritative type, never the type claimed by search or /chats.
export function permitted(config, id, chat) {
  if (!chat) return false;
  const dm = chat.mode === 'p2p';
  if (!requested(config, id, dm ? 'p2p' : 'group')) return false;
  if (id === config.allowOwnerSelfChatId) return chat.isOwnerSelfChat && config.allowOwnerPrefixedCommands;
  if (!dm) return config.groupScope === 'all_internal' || config.allowChatIds.includes(id);
  return chat.isInternalHumanDm && config.dmScope !== 'owner_self_only'
    && (config.dmScope === 'all_internal_human' || config.allowChatIds.includes(id))
    && (!chat.isOwnerSelfChat || (!config.allowOwnerSelfChatId && config.allowOwnerPrefixedCommands));
}

// A move requires overtaking a surviving chat. Deleting an earlier entry
// must not promote every remaining chat. A previously unseen head is new.
export function risers(previous, current) {
  if (!previous) return [];
  const old = new Map(previous.map((id, i) => [id, i]));
  const out = [];
  let best = Infinity;
  for (let i = current.length - 1; i >= 0; i--) {
    const rank = old.get(current[i]);
    if (rank === undefined ? i === 0 || best < Infinity : rank > best) out.push(current[i]);
    if (rank !== undefined) best = Math.min(best, rank);
  }
  return out.reverse();
}

export function createDiscovery(clock, watermarks) {
  const threads = new Map();
  let previous, probeAfter = 0, scans = 0, nextType = 'group';
  const positions = { group: 0, p2p: 0 };

  function register(config, rows) {
    if (!config.maxHotThreads) return;
    for (const row of rows) {
      if (!validThread(row.threadId) || row.forwarded || row.hasAttachments) continue;
      threads.delete(row.threadId);
      threads.set(row.threadId, { id: row.chatId, type: row.chatType,
        peer: row.chatType === 'p2p' ? row.sender.openId : undefined, expires: clock() + config.hotThreadTtlMs });
      if (threads.size > config.maxHotThreads) threads.delete(threads.keys().next().value);
    }
  }
  function hot(config) {
    const result = [];
    for (const [thread, entry] of threads) {
      if (entry.expires <= clock() || !requested(config, entry.id, entry.type)) threads.delete(thread);
      else result.push({ thread, ...entry });
    }
    return result;
  }

  async function plan(config, cold, directHit, signal) {
    const { groupScope, dmScope } = config.requested;
    const listed = config.requested.allowChatIds.some(id => !config.excludeChatIds.includes(id));
    const groups = config.groupScope === 'all_internal' && (groupScope === 'all_internal' || (groupScope === 'allowlist' && listed));
    const dms = config.dmScope === 'all_internal_human' && (dmScope === 'all_internal_human' || (dmScope === 'allowlist' && listed));
    const active = [];
    const searches = [];
    if (!groups && !dms) return { active, searches };
    let probing = false;
    if (config.maxActiveDirectChatsPerPoll && clock() >= probeAfter) {
      const types = groups && dms ? 'p2p,group' : groups ? 'group' : 'p2p';
      try {
        const current = await activeChats(config, types, signal);
        for (const id of risers(previous, current)) {
          if (id !== config.allowOwnerSelfChatId
              && ((groups && requested(config, id, 'group')) || (dms && requested(config, id, 'p2p')))) active.push(id);
        }
        previous = current;
        probing = true;
      } catch (error) {
        signal.throwIfAborted();
        // Only missing permission for this optional endpoint can fall back.
        // A stale login or any other authorization error must fail the poll.
        if (!(error instanceof CliError) || (error.kind.startsWith('auth_') && !error.scope)) throw error;
        if (!error.source) config.metrics?.error('activeProbe', error);
        config.probeFailure = error.kind;
        probeAfter = clock() + Math.max(60_000, error.retryMs);
        previous = undefined;
      }
    }
    // Probe even on an uninterrupted stream of self/thread hits. At least
    // every N scans, rotate a (type, prefix) independently of direct results.
    if (!cold && ++scans < config.searchFallbackEveryNScans && (probing || (directHit && dms))) {
      return { active, searches };
    }
    scans = 0;
    const type = dms && (!groups || nextType === 'p2p') ? 'p2p' : 'group';
    for (const kind of cold && groups && dms ? ['group', 'p2p'] : [type]) {
      const queries = [...prefixesFor(config.requested, kind)];
      if (allowsBare(config.requested, kind)) queries.unshift('');
      if (kind === 'group' && config.allowOwnerGroupDecisionCommands) queries.push('/ok');
      const count = dms || (probing && !cold) ? 1 : queries.length;
      for (let i = 0; i < count; i++) {
        const query = queries[(positions[kind] + i) % queries.length];
        const key = JSON.stringify([kind, query]);
        searches.push({ type: kind, query, key, last: watermarks.get(key) });
      }
    }
    return { active, searches };
  }
  return { register, hot, plan,
    forget(thread) { threads.delete(thread); },
    attempted(type, cold) {
      positions[type]++;
      // Baseline group + DM is a single turn. Resume at DM as in the
      // original dual-mode rotation. A deferred call consumes no turn.
      if (!cold || type === 'group') nextType = type === 'group' ? 'p2p' : 'group';
    },
    commit(marks, until) {
      for (const [key, value] of marks) watermarks.set(key, Math.min(until, value));
    },
  };
}
