import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { test } from '../support/cases.mjs';

function checkout(t) {
  const root = mkdtempSync(join(tmpdir(), 'bridge-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = relative => join(root, relative);
  for (const name of ['src', 'scripts', 'support', 'examples', 'package.json', 'LICENSE',
    'README.md', 'README.zh-CN.md', '.gitignore', 'bunfig.toml']) {
    cpSync(new URL('../' + name, import.meta.url), path(name), { recursive: true });
  }
  const run = (...args) => execFileSync('bun', args, { cwd: root, encoding: 'utf8', stdio: 'pipe', timeout: 30_000,
    env: { HOME: root, PATH: process.env.PATH, TMPDIR: root, npm_config_offline: 'true', npm_config_update_notifier: 'false' } });
  const read = relative => readFileSync(path(relative), 'utf8');
  const write = (relative, value) => writeFileSync(path(relative), value);
  return { path, read, write, run, root };
}

test('build replaces old files and rolls back a failed completion stamp', t => {
  const { path, run, root, read, write } = checkout(t);
  run('run', 'build');
  const stamp = 'dist/botmux-build/stamp';
  assert.match(read(stamp), /^\d+\n$/);
  const previous = read(stamp);
  write('dist/old.txt', 'previous build');
  // Force a failure after the directory swap, before the new build can be announced.
  write('clock.mjs', "Date.now = () => { throw new Error('unavailable clock'); };\n");
  assert.throws(() => run('--preload', path('clock.mjs'), 'scripts/build.ts'), /unavailable clock/);
  assert.equal(read(stamp), previous);
  assert.equal(read('dist/old.txt'), 'previous build');
  assert(!readdirSync(root).some(entry => entry.startsWith('.dist-')));
  run('run', 'build');
  assert.throws(() => read('dist/old.txt'), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(read('dist/package.json')), { private: true, type: 'module' });
});

test('build and validation both refuse source, output and nested symbolic links', t => {
  const { path, run, read, write } = checkout(t);
  run('run', 'build');
  write('protected', 'unchanged');
  for (const file of ['src/service/link', 'dist/botmux-build/link', 'dist/service/link']) {
    symlinkSync(path('protected'), path(file));
    for (const script of ['build', 'validate']) assert.throws(() => run('run', script), /symbolic link/);
    rmSync(path(file));
  }
  rmSync(path('dist'), { recursive: true });
  symlinkSync(path('src'), path('dist'));
  assert.throws(() => run('run', 'build'), /symbolic link/);
  assert.equal(read('protected'), 'unchanged');
});

test('validation runs isolated probes and rejects extra capabilities, routes, artifacts or a bad definition', t => {
  const { run, path, read, write } = checkout(t);
  run('run', 'build');
  run('run', 'validate');
  const bridge = 'dist/im-user-bridge/index.json';
  const manifest = JSON.parse(read(bridge));
  for (const patch of [{ capabilities: [...manifest.capabilities, 'send'] },
    { endpoints: { ...manifest.endpoints, send: '/send' } }, { endpoints: { ...manifest.endpoints, react: '/wrong' } }]) {
    write(bridge, JSON.stringify({ ...manifest, ...patch }));
    assert.throws(() => run('run', 'validate'));
  }
  run('run', 'build');
  write('dist/config.json', '{}');
  assert.throws(() => run('run', 'validate'));
  rmSync(path('dist/config.json'));
  write('src/service/index.js', "export default () => ({mode:'auto', port:0, pm2:{script:'invalid'}});\n");
  run('run', 'build');
  assert.throws(() => run('run', 'validate'));
});

test('validation enforces npm and Botmux metadata independently of service startup', t => {
  const { run, read, write } = checkout(t);
  run('run', 'build');
  const pkg = JSON.parse(read('package.json'));
  for (const patch of [{ name: pkg.botmux.id }, { files: ['src/'] }, { keywords: [] },
    { botmux: { ...pkg.botmux, id: 'different' } }, { botmux: { ...pkg.botmux, schemaVersion: 2 } },
    { dependencies: { unwanted: '1' } }]) {
    write('package.json', JSON.stringify({ ...pkg, ...patch }));
    assert.throws(() => run('scripts/validate.ts'));
  }
});

test('npm release has one runtime archive, exact SRI and no traversal, symlink or hardlink entries', t => {
  const { run, root, read, path, write } = checkout(t);
  run('run', 'pack:release');
  const name = 'botmux-plugin-lark-cli-inbound-' + JSON.parse(read('package.json')).version + '.tgz';
  assert.deepEqual(readdirSync(path('release-assets')).sort(), [name, name + '.sha512']);
  const archive = 'release-assets/' + name;
  const bytes = readFileSync(path(archive));
  const sri = read(archive + '.sha512');
  assert.match(sri, /^sha512-[A-Za-z0-9+/]{86}==\n$/);
  assert.equal(sri, 'sha512-' + createHash('sha512').update(bytes).digest('base64') + '\n');
  const entries = execFileSync('tar', ['-tzf', archive], { cwd: root, encoding: 'utf8' }).trim().split('\n');
  for (const file of ['package.json', 'README.md', 'LICENSE', 'dist/service/index.js', 'dist/service/runner.mjs',
    'dist/im-user-bridge/index.json', 'dist/botmux-build/stamp']) assert(entries.includes('package/' + file));
  assert(entries.every(file => file.startsWith('package/dist/') || /^package\/(LICENSE|README(\.zh-CN)?\.md|package\.json)$/.test(file)));
  const verify = () => run('-e', "import { verifyArchive } from './scripts/archive.ts';" +
    "import { readFileSync } from 'node:fs'; verifyArchive(readFileSync('candidate.tgz'));");
  write('candidate.tgz', bytes);
  verify();
  for (const type of ['1', '2', '0']) {
    const tar = gunzipSync(bytes);
    tar.write(type, 156, 1);
    if (type === '0') {
      tar.fill(0, 0, 100);
      tar.write('package/../escape');
    }
    tar.fill(32, 148, 156);
    const sum = tar.subarray(0, 512).reduce((n, byte) => n + byte, 0);
    tar.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    write('candidate.tgz', gzipSync(tar));
    assert.throws(verify, /non-regular tar entry|unexpected tar path/);
  }
  write('release-assets/other.tgz', bytes);
  assert.throws(() => run('scripts/pack-release.ts'));
  assert.equal(read(archive + '.sha512'), sri);
});
