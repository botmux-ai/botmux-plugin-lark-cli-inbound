import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const pluginId = 'lark-cli-inbound';
export const validChatId = id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]{1,251}$/.test(id);
const validPrefix = p => typeof p === 'string' && /^\S{1,32}$/u.test(p) && !/[\p{Cc}\p{Cf}]/u.test(p);
const decisionPrefix = p => /^\/(ok|reject|cancel)$/i.test(p);
const validBin = bin => typeof bin === 'string' && bin === bin.trim() && !/\p{Cc}/u.test(bin)
  && (isAbsolute(bin) || /^[a-zA-Z0-9_][a-zA-Z0-9._+-]*$/.test(bin));
const defaultPort = 18972;
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

// Defaults are safe for an account also being polled by another process.
const tuning = {
  minSearchSpacingMs: [2500, 1000, 60_000],
  maxSearchesPerMinute: [12, 1, 60],
  maxHotThreads: [5, 0, 50],
  hotThreadTtlMs: [30 * 60_000, 1000, 86_400_000],
  hotThreadPageSize: [15, 1, 50],
  activeChatPageSize: [25, 1, 100],
  maxActiveDirectChatsPerPoll: [3, 0, 25],
  searchFallbackEveryNScans: [3, 1, 10],
  maxReadConcurrency: [1, 1, 8],
};

export function pollOptions(raw) {
  const { telemetry = false } = raw ?? {};
  if (typeof telemetry !== 'boolean') return;
  const options = { telemetry };
  for (const [key, [fallback, min, max]] of Object.entries(tuning)) {
    const value = raw?.[key] === undefined ? fallback : raw[key];
    if (!Number.isInteger(value) || value < min || value > max) return;
    options[key] = value;
  }
  return options;
}

export function loadConfig(path = process.env.LARK_CLI_INBOUND_CONFIG
  || (process.env.BOTMUX_PLUGIN_HOME && join(process.env.BOTMUX_PLUGIN_HOME, 'config.json'))) {
  const override = process.env.LARK_CLI_INBOUND_PORT;
  const envPort = override === undefined ? undefined : Number(override);
  const fallback = validPort(envPort) ? Number(envPort) : defaultPort;
  if (!path) return { port: fallback, error: 'config_missing' };
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    return { port: fallback, error: missing ? 'config_missing' : 'config_invalid' };
  }
  const port = envPort ?? raw?.port ?? defaultPort;
  if (!validPort(port) || (raw?.port !== undefined && !validPort(raw.port))) return { port: fallback, error: 'config_invalid' };
  const { expectedAppId, expectedOwnerOpenId, allowChatIds = [], triggerPrefixes = [],
    groupScope = 'allowlist', dmScope = 'allowlist', excludeChatIds = [],
    ownerSendSignature = '', allowOwnerGroupDecisionCommands = false,
    allowOwnerPrefixedCommands = false, cliBin: configuredBin = 'lark-cli' } = raw ?? {};
  const cliBin = process.env.LARK_CLI_BIN ?? configuredBin;
  // Earlier configurations used null to disable direct self reads.
  const allowOwnerSelfChatId = raw?.allowOwnerSelfChatId ?? '';
  const discovery = groupScope === 'all_internal' || dmScope === 'all_internal_human';
  const options = pollOptions(raw);
  if (!options || !validBin(cliBin)
      || typeof expectedAppId !== 'string' || !/^cli_[a-zA-Z0-9_-]+$/.test(expectedAppId)
      || typeof expectedOwnerOpenId !== 'string' || !/^ou_[a-zA-Z0-9_-]{1,125}$/.test(expectedOwnerOpenId)
      || !['allowlist', 'all_internal'].includes(groupScope)
      || !['allowlist', 'owner_self_only', 'all_internal_human'].includes(dmScope)
      || !Array.isArray(triggerPrefixes) || !triggerPrefixes.every(validPrefix)
      || (dmScope === 'all_internal_human' && triggerPrefixes.some(decisionPrefix))
      || !Array.isArray(excludeChatIds) || !excludeChatIds.every(validChatId)
      || !Array.isArray(allowChatIds) || !allowChatIds.every(validChatId)
      || (allowOwnerSelfChatId !== '' && !validChatId(allowOwnerSelfChatId))
      || (!discovery && (!allowChatIds.length || (allowOwnerSelfChatId && !allowChatIds.includes(allowOwnerSelfChatId))))
      || (discovery && (allowChatIds.length > 1 || allowChatIds.some(id => id !== allowOwnerSelfChatId)))
      || typeof allowOwnerPrefixedCommands !== 'boolean' || typeof allowOwnerGroupDecisionCommands !== 'boolean'
      || typeof ownerSendSignature !== 'string') {
    return { port, error: 'config_invalid' };
  }
  return { ...options, port, cliBin, expectedAppId, expectedOwnerOpenId, allowChatIds: [...new Set(allowChatIds)],
    groupScope, dmScope, excludeChatIds: [...new Set(excludeChatIds)],
    triggerPrefixes: [...new Set(triggerPrefixes.map(p => p.toLowerCase()))], ownerSendSignature: ownerSendSignature.trim(),
    allowOwnerPrefixedCommands, allowOwnerSelfChatId, allowOwnerGroupDecisionCommands };
}

export function policySummary(config) {
  const { groupScope, dmScope, allowOwnerSelfChatId, excludeChatIds } = config;
  return { groupScope, dmScope, hasSelfChat: !!allowOwnerSelfChatId && !excludeChatIds.includes(allowOwnerSelfChatId),
    excludedCount: excludeChatIds.length, triggerPrefixes: [] };
}

export function prefixesFor(policy, type) {
  return (type === 'group' ? policy.groupTriggerPrefixes : policy.dmTriggerPrefixes) ?? policy.triggerPrefixes;
}

export function allowsBare(policy, type) {
  return prefixesFor(policy, type).length === 0
    || (type === 'group' ? policy.groupRequirePrefix : policy.dmRequirePrefix) === false;
}

// The host chooses the words. It cannot grant new chats, scenes or owner
// privileges. Only an empty scene list or an explicit false on a complete
// v1 policy allows bare questions. Validate legacy words without filtering.
export function restrictPolicy(config, policy) {
  if (policy?.version !== 1 || !['allowlist', 'all_internal', 'disabled'].includes(policy.groupScope)
      || !['allowlist', 'owner_self_only', 'all_internal_human', 'inherit', 'disabled'].includes(policy.dmScope)
      || !Array.isArray(policy.excludeChatIds) || !policy.excludeChatIds.every(validChatId)
      || ['groupRequirePrefix', 'dmRequirePrefix'].some(k => k in policy && typeof policy[k] !== 'boolean')) return;
  // Botmux 3.97.0 can omit the shared list even in mixed scopes. Never fill
  // an allowlist from local IDs. Self-only DMs still require an opted-in pin.
  const selfPin = policy.dmScope === 'owner_self_only' && policy.groupScope !== 'allowlist'
    && config.allowOwnerPrefixedCommands && config.allowOwnerSelfChatId;
  const { allowChatIds = selfPin ? [selfPin] : [] } = policy;
  if (!Array.isArray(allowChatIds) || !allowChatIds.every(validChatId)) return;
  const requested = { ...policy, allowChatIds };
  for (const key of ['triggerPrefixes', 'groupTriggerPrefixes', 'dmTriggerPrefixes']) {
    if (key !== 'triggerPrefixes' && !(key in policy)) continue;
    const list = policy[key];
    if (!Array.isArray(list) || !list.every(validPrefix) || list.some(decisionPrefix)) return;
    requested[key] = [...new Set(list.map(p => p.toLowerCase()))];
  }
  return { ...config, requested,
    excludeChatIds: [...new Set([...config.excludeChatIds, ...policy.excludeChatIds])] };
}
