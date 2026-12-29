import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

// Deliberately closed sets. No child output, arguments, user strings or IDs
// ever become a diagnostic field or an exception message.
const phases = ['auth', 'directSelf', 'directChat', 'hotThread', 'activeProbe', 'activeDirect', 'search', 'metadata', 'mget'];
const kinds = ['rate_limited', 'auth_required', 'auth_refresh', 'timeout', 'network',
  'invalid_parameters', 'invalid_response', 'api_error', 'unknown'];

export class CliError extends Error {
  constructor(kind, retryMs = 0, scope = false) {
    super(kinds.includes(kind) ? kind : 'unknown');
    this.kind = this.message;
    this.retryMs = retryMs;
    this.scope = scope;
    this.source = '';
    this.deferred = false;
  }
}

export function pollMetrics(runtime, concurrency) {
  const start = runtime.clock();
  const stats = { maxReadConcurrency: concurrency, calls: {}, errors: {}, spacingWaitMs: 0 };
  for (const phase of phases) {
    stats.calls[phase] = 0;
    stats[phase + 'Ms'] = 0;
  }
  let hits = 0, lookups = 0;
  return {
    cache(hit) { lookups++; if (hit) hits++; },
    wait(ms) { stats.spacingWaitMs += Math.round(ms); },
    error(phase, error) {
      const key = (phases.includes(phase) ? phase : 'poll') + '.' + (error instanceof CliError ? error.kind : 'unknown');
      stats.errors[key] = (stats.errors[key] ?? 0) + 1;
    },
    call(phase, ms) {
      if (!phases.includes(phase)) return;
      stats.calls[phase]++;
      stats[phase + 'Ms'] += Math.round(ms);
    },
    finish() {
      console.error(JSON.stringify({ ...stats, metadataHitRate: lookups ? hits / lookups : null,
        totalPollMs: Math.round(runtime.clock() - start) }));
    },
  };
}

function parse(raw) {
  try { return JSON.parse(raw); } catch { return undefined; }
}

export function classifyFailure(exit, stderr, stdout = '') {
  const value = parse(stderr) ?? parse(stdout);
  const e = value?.error ?? value ?? {};
  const { code, subtype, type } = e;
  const message = typeof e.message === 'string' ? e.message : '';
  const scope = [99991672, 99991679].includes(code) || /scope/.test(subtype)
    || (Array.isArray(e.missing_scopes) && e.missing_scopes.length > 0);
  if (scope) return new CliError('auth_required', 0, true);
  if ([221801, 99991668].includes(code) || /refresh|token_(expired|invalid|revoked|reused)/i.test(subtype)
      || /\b99991668\b|\b(?:access[ _]?)?token[ _](?:invalid|expired)|\brefresh_token\b/i.test(message)) {
    return new CliError('auth_refresh');
  }
  if (exit === 3 || type === 'authorization' || type === 'authentication' || /token|dpop/.test(subtype)) {
    return new CliError('auth_required');
  }
  if (subtype === 'rate_limit' || code === 99991400 || (code === 9499 && /too many request/i.test(message))) {
    const retry = e.retry_after_seconds;
    return new CliError('rate_limited', Number.isFinite(retry) && retry > 0 ? retry * 1000 : 0);
  }
  if (exit === 4 || type === 'network') return new CliError('network');
  if (exit === 2 || code === 9499 || type === 'validation' || subtype === 'invalid_parameters') {
    return new CliError('invalid_parameters');
  }
  if (exit === 1 || type === 'api') return new CliError('api_error');
  return new CliError('unknown');
}

export function decode(stdout, auth) {
  const value = parse(stdout);
  if (value?.ok === false || (value?.code !== undefined && value.code !== 0)) throw classifyFailure(1, stdout);
  if (auth && value && !Array.isArray(value) && typeof value === 'object' && value.ok === undefined) return value;
  // Older CLIs also used a code:0 wrapper. Neither form accepts bare data.
  if (!auth && (value?.ok === true || (value?.ok === undefined && value?.code === 0))
      && value.data && typeof value.data === 'object' && !Array.isArray(value.data)) return value.data;
  throw new CliError('invalid_response');
}

function alreadyRemoved(raw) {
  const value = parse(raw);
  const message = value?.error?.message ?? value?.msg ?? value?.message;
  return typeof message === 'string'
    && /^(?:the )?(?:message )?reaction(?:[ _]id)? (?:does not exist|not exist|not found|has been deleted|already deleted)[.!]?$/i.test(message.trim());
}

const env = Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SystemRoot']
  .filter(key => process.env[key]).map(key => [key, process.env[key]]));

// Keep the slot until close. Do not lose an in-flight mutation's handle when
// the HTTP caller disconnects. A reader may be committing a credential rotation.
export function execute(bin, args, signal, { mutation = false, deleted = false,
  timeoutMs = mutation ? 6000 : 8000, graceMs = 1500 } = {}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let timedOut = false, force, result;
    const child = execFile(bin, args, { shell: false, env, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => { result = { error, stdout, stderr }; });
    const terminate = () => {
      if (force) return;
      child.kill('SIGTERM');
      force = setTimeout(() => child.kill('SIGKILL'), graceMs);
    };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    if (!mutation) signal.addEventListener('abort', terminate, { once: true });
    child.once('close', () => {
      clearTimeout(timer);
      clearTimeout(force);
      signal.removeEventListener('abort', terminate);
      if (timedOut) return reject(new CliError('timeout'));
      if (!mutation && signal.aborted) return reject(signal.reason);
      const { error, stdout, stderr } = result ?? {};
      if (deleted && (alreadyRemoved(stdout) || alreadyRemoved(stderr))) {
        const failure = classifyFailure(error?.code, stderr, stdout);
        if (failure.kind.startsWith('auth_') || failure.kind === 'rate_limited') return reject(failure);
        return resolve({});
      }
      if (error) return reject(classifyFailure(error.code, stderr, stdout));
      try { resolve(decode(stdout, args[0] === 'auth')); } catch (failure) { reject(failure); }
    });
  });
}

const statusArgs = ['auth', 'status', '--json'];
export function identityReason(config, status) {
  const user = status.identities?.user ?? status.user;
  if (!user || user.available !== true || user.status !== 'ready' || user.tokenStatus !== 'valid') return 'user_not_ready';
  if (status.appId !== config.expectedAppId || user.openId !== config.expectedOwnerOpenId) return 'identity_mismatch';
  return null;
}

// FIFO readers/writer barrier. A refresh fault places ONE identity check in
// front of the queue, after all live children close. Never replay a mutation.
// Local status does not itself rotate credentials. Serialize the next API
// call as well, so CLI-managed refresh cannot start in a new reader wave.
function barrier() {
  const queue = [];
  let active = 0, exclusive = false, recovery, serialNext = false, blocked = false, epoch = 0;
  function drain() {
    while (queue.length && !exclusive) {
      const job = queue[0];
      const writer = !job.read || serialNext;
      if (active && (writer || active >= job.limit)) return;
      queue.shift();
      if (!job.auth && (blocked || job.epoch !== epoch)) {
        job.reject(new CliError('auth_required'));
        continue;
      }
      active++;
      exclusive = writer;
      void run(job);
    }
  }
  async function run(job) {
    try {
      const value = await job.work();
      if (job.auth) {
        blocked = !!identityReason(job.config, value);
        if (blocked) epoch++;
      } else if (exclusive) serialNext = false;
      job.resolve(value);
    } catch (error) {
      if (job.auth || (error instanceof CliError && error.kind.startsWith('auth_') && !error.scope)) {
        blocked = true;
        epoch++;
      }
      const expired = error instanceof CliError && error.kind === 'auth_refresh';
      if (expired) serialNext = true;
      if (!job.auth && expired) {
        recovery ??= enqueue(job.config, 'auth', job.check, true).catch(() => {}).finally(() => { recovery = undefined; });
        // Do not await while holding the reader slot.
        void recovery.then(() => job.reject(error));
      } else job.reject(error);
    } finally {
      active--;
      exclusive = false;
      drain();
    }
  }
  function enqueue(config, phase, work, priority = false, check = work) {
    return new Promise((resolve, reject) => {
      const job = { config, work, check, resolve, reject, epoch, auth: phase === 'auth',
        read: ['directSelf', 'directChat', 'hotThread', 'activeDirect', 'metadata', 'mget'].includes(phase),
        limit: config.maxReadConcurrency ?? 1 };
      if (priority) queue.unshift(job);
      else queue.push(job);
      drain();
    });
  }
  return { enqueue, get epoch() { return epoch; } };
}

// One instance per running service, independent of inbox cursors and policy.
export function createRuntime({ clock = () => performance.now(),
  sleep = (ms, signal) => delay(ms, undefined, { signal }), invoke = execute } = {}) {
  const gate = barrier();
  const starts = [];
  let lastEnd = -Infinity, coolUntil = 0, failures = 0;
  let searchTail = Promise.resolve();
  async function run(config, phase, args, signal, options) {
    signal.throwIfAborted();
    const start = clock();
    if (phase === 'search') starts.push(start);
    try {
      const value = await invoke(config.cliBin, args, signal, options);
      if (phase === 'search') failures = 0;
      return value;
    } catch (error) {
      if (signal.aborted && !options?.mutation) throw signal.reason;
      const safe = error instanceof CliError ? error : new CliError('unknown');
      safe.source = phase;
      if (phase === 'search' && ['rate_limited', 'timeout'].includes(safe.kind)) {
        coolUntil = clock() + Math.max(safe.retryMs, 15_000 * 2 ** Math.min(2, failures++));
      }
      config.metrics?.error(phase, safe);
      throw safe;
    } finally {
      if (phase === 'search') lastEnd = clock();
      config.metrics?.call(phase, clock() - start);
    }
  }
  function call(config, phase, args, signal, options = {}) {
    const submit = () => gate.enqueue(config, phase, () => run(config, phase, args, signal, options),
      false, () => run(config, 'auth', statusArgs, new AbortController().signal, {}));
    if (phase !== 'search') return submit();
    // Spacing never occupies a CLI slot. Do not sleep through a quota window
    // or cooldown: the next scan must be able to keep doing direct reads.
    const task = searchTail.then(async () => {
      signal.throwIfAborted();
      const now = clock();
      while (starts.length && starts[0] <= now - 60_000) starts.shift();
      if (now < coolUntil || starts.length >= config.maxSearchesPerMinute) {
        const error = new CliError('rate_limited');
        error.source = 'search';
        error.deferred = true;
        throw error;
      }
      const until = lastEnd + config.minSearchSpacingMs;
      if (until > now) {
        try {
          while (clock() < until) await sleep(Math.ceil(until - clock()), signal);
        } finally { config.metrics?.wait(clock() - now); }
      }
      return submit();
    });
    searchTail = task.then(() => {}, () => {});
    return task;
  }
  return { clock, sleep, call, get epoch() { return gate.epoch; } };
}

const service = createRuntime();
export const runtimeFor = config => config.runtime ?? service;
export const cli = (config, phase, args, signal, options = {}) => runtimeFor(config).call(config, phase, args, signal, options);

// Stop starting work after an error, but always drain the other lanes before
// releasing the poll slot. Authentication failures take precedence.
export async function mapReads(items, limit, fn) {
  const results = [];
  let next = 0, failure;
  async function lane() {
    while (!failure && next < items.length) {
      const i = next++;
      try { results[i] = await fn(items[i]); }
      catch (error) {
        if (!failure || (error instanceof CliError && error.kind.startsWith('auth_'))) failure = error;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure;
  return results;
}
