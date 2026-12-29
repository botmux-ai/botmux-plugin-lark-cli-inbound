import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkInputs, checkTree, readJson, runtime, sources } from './tree.ts';

checkInputs();
checkTree('dist', runtime);
const pkg = readJson('package.json');
assert.equal(pkg.name, 'botmux-plugin-lark-cli-inbound');
assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
assert(typeof pkg.description === 'string' && pkg.description.trim().length > 0 && pkg.description.length <= 1000);
assert.equal(pkg.license, 'MIT');
assert.equal(pkg.type, 'module');
assert.equal(pkg.packageManager, 'bun@1.5.0');
assert.deepEqual(pkg.engines, { node: '>=22.0.0' });
assert.deepEqual(pkg.keywords, ['botmux-plugin', 'botmux', 'im-user-bridge', 'lark', 'feishu', 'inbound']);
assert.deepEqual(pkg.files, ['dist/']);
assert.deepEqual(pkg.dependencies, {});
const repo = 'https://github.com/dafeizhou/' + pkg.name;
assert.deepEqual(pkg.repository, { type: 'git', url: 'git+' + repo + '.git' });
assert.equal(pkg.homepage, repo + '#readme');
assert.deepEqual(pkg.bugs, { url: repo + '/issues' });
assert.deepEqual(pkg.botmux, { schemaVersion: 1, id: 'lark-cli-inbound',
  displayName: 'Lark CLI Inbound Bridge', service: { mode: 'auto' } });
assert.deepEqual(readJson('dist/package.json'), { private: true, type: 'module' });
assert.match(readFileSync('dist/botmux-build/stamp', 'utf8'), /^[1-9]\d*\n$/);
assert.deepEqual(readJson('dist/im-user-bridge/index.json'), {
  schemaVersion: 1, platforms: ['lark'], capabilities: ['status', 'inbound', 'react'],
  endpoints: { status: '/status', inboundPoll: '/inbound/poll', react: '/react' },
});
for (const file of sources) {
  assert(readFileSync(join('src', file)).equals(readFileSync(join('dist', file))), 'stale build: ' + file);
}

// Validate a copy outside the checkout so imports cannot use the source tree.
const work = mkdtempSync(join(tmpdir(), 'bridge-validate-'));
try {
  const dist = join(work, 'dist');
  cpSync('dist', dist, { recursive: true });
  for (const key of ['LARK_CLI_INBOUND_PORT', 'LARK_CLI_INBOUND_CONFIG', 'LARK_CLI_BIN', 'BOTMUX_PLUGIN_HOME']) {
    delete process.env[key];
  }
  const service = (await import(pathToFileURL(join(dist, 'service/index.js')).href)).default;
  const path = join(work, 'config.json');
  for (const port of [18972, 19321]) {
    if (port !== 18972) writeFileSync(path, JSON.stringify({ port }));
    const definition = service({ config: { path } });
    assert.equal(definition.mode, 'auto');
    assert.equal(definition.port, port);
    assert.equal(definition.pm2.env.LARK_CLI_INBOUND_PORT, String(port));
    assert.equal(definition.pm2.script, 'service/runner.mjs');
  }
  const { probe } = await import(new URL('../support/smoke.mjs', import.meta.url).href);
  console.log('Loopback checks passed', JSON.stringify(await probe(dist)));
} finally {
  rmSync(work, { recursive: true, force: true });
}
