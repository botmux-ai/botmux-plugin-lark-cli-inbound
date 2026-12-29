import { readFile } from 'node:fs/promises';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validChatId } from './config.mjs';
import { authStatus, createReaction, deleteReaction, verifiedChats } from './lark-cli.mjs';

const day = 86_400_000;
const handle = id => typeof id === 'string' && /^[\w-][\w.:-]{0,510}={0,2}$/.test(id);
const validTurn = key => key === undefined || (typeof key === 'string' && /^[\w.:-]{1,256}$/.test(key));
const validTarget = input => validChatId(input?.chatId)
  && typeof input.messageId === 'string' && /^om_[\w-]{1,251}$/.test(input.messageId)
  && ['OnIt', 'DONE'].includes(input.emojiType) && validTurn(input.turnKey);
const turn = row => row.turnKey && JSON.stringify([row.chatId, row.messageId, row.emojiType, row.turnKey]);
const denied = { ok: false, status: 403, code: 'reaction_denied' };

export function createReactions(config) {
  const home = process.env.BOTMUX_PLUGIN_HOME;
  const path = home && join(home, 'owned-reactions.json');
  const shutdown = new AbortController();
  const identity = { appId: config.expectedAppId, ownerOpenId: config.expectedOwnerOpenId };
  const mine = row => row.appId === identity.appId && row.ownerOpenId === identity.ownerOpenId;
  const owned = new Map();
  const ended = new Map();
  let usable = !!path && !config.error;
  // Serialize ledger transitions as well as the lower-level CLI invocations.
  // Polls can still use the shared CLI between identity checks and writes.
  /** @type {Promise<unknown>} */
  let tail = Promise.resolve();
  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  function enqueue(work) {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }
  function save() {
    if (!path) throw new Error('missing_plugin_home');
    const tmp = path + '.' + randomUUID() + '.tmp';
    try {
      const rows = [...owned.values()].filter(r => r.emojiType === 'OnIt');
      writeFileSync(tmp, JSON.stringify(rows), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, path);
    } finally { rmSync(tmp, { force: true }); }
  }
  function prune() {
    const now = Date.now();
    for (const [key, expires] of ended) if (expires <= now) ended.delete(key);
    let changed = false;
    for (const [id, row] of owned) {
      if (row.createdAtMs + (row.emojiType === 'OnIt' ? day : 600_000) > now) continue;
      owned.delete(id);
      if (row.emojiType === 'OnIt') changed = true;
    }
    if (changed) save();
  }
  async function allowed(chatId, signal) {
    if (!usable || config.excludeChatIds.includes(chatId)
        || (config.groupScope === 'allowlist' && config.dmScope !== 'all_internal_human'
          && !config.allowChatIds.includes(chatId))) return false;
    if (await authStatus(config, signal)) return false;
    const chat = (await verifiedChats(config, signal, [chatId])).get(chatId);
    const admitted = chatId === config.allowOwnerSelfChatId ? chat?.isOwnerSelfChat === true
      : chat?.mode === 'p2p'
        ? config.dmScope === 'all_internal_human' && chat.isInternalHumanDm
          && (!chat.isOwnerSelfChat || !config.allowOwnerSelfChatId)
        : (chat?.mode === 'group' || chat?.mode === 'topic')
          && (config.groupScope === 'all_internal' || config.allowChatIds.includes(chatId));
    // Bind both ends of the metadata lookup to the configured identity.
    return admitted && !(await authStatus(config, signal));
  }
  function end(key) {
    if (!key) return;
    ended.set(key, Date.now() + day);
    if (ended.size > 8192) ended.delete(ended.keys().next().value);
  }
  async function remove(row, signal) {
    end(turn(row));
    await deleteReaction(config, row, signal);
    owned.delete(row.reactionId);
    if (row.emojiType === 'OnIt') save();
    return { ok: true };
  }
  async function undo(row) {
    if (owned.get(row.reactionId) !== row) return;
    const signal = AbortSignal.timeout(6000);
    if (await allowed(row.chatId, signal)) await remove(row, signal);
  }
  async function apply(input, signal) {
    const { chatId, messageId, emojiType, turnKey, reactionId } = input;
    if (!await allowed(chatId, signal)) return denied;
    signal.throwIfAborted();
    prune();
    const key = turn(input);
    const row = reactionId ? owned.get(reactionId)
      : key && [...owned.values()].find(item => mine(item) && turn(item) === key);
    if (input.action === 'remove') {
      end(key);
      if (!row || !mine(row) || row.chatId !== chatId || row.messageId !== messageId
          || row.emojiType !== emojiType || (key && turn(row) !== key)) return { ok: true };
      return remove(row, signal);
    }
    if (ended.has(key)) return { ok: true };
    if (row) return { ok: true, reactionId: row.reactionId };
    const id = (await createReaction(config, input, signal))?.reaction_id;
    if (!handle(id) || owned.has(id)) throw new Error('invalid_reaction_handle');
    const created = { reactionId: id, chatId, messageId, emojiType, turnKey, ...identity, createdAtMs: Date.now() };
    owned.set(id, created);
    if (emojiType === 'OnIt') {
      try { save(); } catch {
        await undo(created);
        throw new Error('reaction_store_unavailable');
      }
      if (signal.aborted || ended.has(key)) await undo(created);
      else signal.addEventListener('abort', () => { void enqueue(() => undo(created)).catch(() => {}); }, { once: true });
    }
    return { ok: true, reactionId: id };
  }
  async function react(input, signal) {
    if (input?.platform !== 'lark' || !validTarget(input) || !['add', 'remove'].includes(input.action)
        || (input.reactionId !== undefined && (input.action !== 'remove' || !handle(input.reactionId)))) {
      return { ok: false, status: 400, code: 'invalid_reaction' };
    }
    // A client giving up its remove request must not strand an owned OnIt
    // behind an in-flight add. Still perform fresh identity and scope checks.
    return enqueue(() => apply(input, input.action === 'remove' ? AbortSignal.timeout(6000) : signal));
  }

  // Called first on listening. Snapshot only the previous process's rows.
  // HTTP status and the first poll never wait for file I/O or the cleanup.
  async function load() {
    if (!usable || !path) return [];
    try {
      const rows = JSON.parse(await readFile(path, 'utf8'));
      if (!Array.isArray(rows)) throw new Error('invalid_ledger');
      for (const row of rows) {
        if (!validTarget(row) || row.emojiType !== 'OnIt' || !handle(row.reactionId)
            || !Number.isSafeInteger(row.createdAtMs) || row.createdAtMs > Date.now()
            || typeof row.appId !== 'string' || typeof row.ownerOpenId !== 'string'
            || owned.has(row.reactionId)) continue;
        const { reactionId, chatId, messageId, emojiType, turnKey, appId, ownerOpenId, createdAtMs } = row;
        owned.set(reactionId, { reactionId, chatId, messageId, emojiType, turnKey, appId, ownerOpenId, createdAtMs });
      }
      prune();
    } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) usable = false; }
    return usable ? [...owned.values()].filter(mine) : [];
  }
  async function sweep() {
    const stale = await enqueue(load);
    for (const row of stale) {
      await delay(1000, undefined, { signal: shutdown.signal });
      await enqueue(async () => {
        prune();
        if (!shutdown.signal.aborted) await undo(row);
      }).catch(() => {});
    }
  }
  return { react, sweep, stop: () => shutdown.abort() };
}
