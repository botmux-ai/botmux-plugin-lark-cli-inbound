import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const pluginId = 'lark-cli-inbound';
export const validChatId = id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]{1,251}$/.test(id);
const validPrefix = p => typeof p === 'string' && /^\S{1,32}$/u.test(p) && !/\p{Cc}/u.test(p);
const validBin = bin => typeof bin === 'string' && bin === bin.trim() && !/\p{Cc}/u.test(bin)
  && (isAbsolute(bin) || /^[a-zA-Z0-9_][a-zA-Z0-9._+-]*$/.test(bin));
const defaultPort = 18972;
const validPort = port => Number.isInteger(port) && port >= 1 && port <= 65535;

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
  if (!validBin(cliBin)
      || typeof expectedAppId !== 'string' || !/^cli_[a-zA-Z0-9_-]+$/.test(expectedAppId)
      || typeof expectedOwnerOpenId !== 'string' || !/^ou_[a-zA-Z0-9_-]{1,125}$/.test(expectedOwnerOpenId)
      || !['allowlist', 'all_internal'].includes(groupScope)
      || !['allowlist', 'owner_self_only', 'all_internal_human'].includes(dmScope)
      || !Array.isArray(triggerPrefixes) || !triggerPrefixes.length || !triggerPrefixes.every(validPrefix)
      || (dmScope === 'all_internal_human' && triggerPrefixes.some(p => /^\/(ok|reject|cancel)$/i.test(p)))
      || !Array.isArray(excludeChatIds) || !excludeChatIds.every(validChatId)
      || !Array.isArray(allowChatIds) || !allowChatIds.every(validChatId)
      || (allowOwnerSelfChatId !== '' && !validChatId(allowOwnerSelfChatId))
      || (!discovery && (!allowChatIds.length || (allowOwnerSelfChatId && !allowChatIds.includes(allowOwnerSelfChatId))))
      || (discovery && (allowChatIds.length > 1 || allowChatIds.some(id => id !== allowOwnerSelfChatId)))
      || typeof allowOwnerPrefixedCommands !== 'boolean' || typeof allowOwnerGroupDecisionCommands !== 'boolean'
      || typeof ownerSendSignature !== 'string') {
    return { port, error: 'config_invalid' };
  }
  return { port, cliBin, expectedAppId, expectedOwnerOpenId, allowChatIds: [...new Set(allowChatIds)],
    groupScope, dmScope, excludeChatIds: [...new Set(excludeChatIds)],
    triggerPrefixes: [...new Set(triggerPrefixes.map(p => p.toLowerCase()))], ownerSendSignature: ownerSendSignature.trim(),
    allowOwnerPrefixedCommands, allowOwnerSelfChatId, allowOwnerGroupDecisionCommands };
}

export function policySummary(config) {
  const { groupScope, dmScope, allowOwnerSelfChatId, excludeChatIds, triggerPrefixes } = config;
  return { groupScope, dmScope, hasSelfChat: !!allowOwnerSelfChatId && !excludeChatIds.includes(allowOwnerSelfChatId),
    excludedCount: excludeChatIds.length, triggerPrefixes: triggerPrefixes.filter(p => !/(?:oc|ou|on|om|cli)_/i.test(p)) };
}

// A host policy can restrict a configured reader, never supply missing local authority.
export function restrictPolicy(config, policy) {
  if (policy === undefined) return config;
  if (policy?.version !== 1 || !['allowlist', 'all_internal', 'disabled'].includes(policy.groupScope)
      || !['allowlist', 'owner_self_only', 'all_internal_human', 'inherit', 'disabled'].includes(policy.dmScope)
      || !Array.isArray(policy.excludeChatIds) || !policy.excludeChatIds.every(validChatId)
      || (policy.allowChatIds !== undefined && (!Array.isArray(policy.allowChatIds) || !policy.allowChatIds.every(validChatId)))
      || !Array.isArray(policy.triggerPrefixes) || !policy.triggerPrefixes.every(validPrefix)) return;
  const requested = new Set(policy.triggerPrefixes.map(p => p.toLowerCase()));
  const triggerPrefixes = config.triggerPrefixes.filter(p => requested.has(p));
  return { ...config, triggerPrefixes, requested: policy, noMatch: !triggerPrefixes.length,
    excludeChatIds: [...new Set([...config.excludeChatIds, ...policy.excludeChatIds])] };
}
