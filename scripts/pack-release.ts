import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { integrity, verifyArchive } from './archive.ts';
import { checkInputs, checkTree, readJson, runtime } from './tree.ts';

checkInputs();
checkTree('dist', runtime);
const pkg = readJson('package.json');
assert.equal(pkg.name, 'botmux-plugin-lark-cli-inbound');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
const name = pkg.name + '-' + pkg.version + '.tgz';
const dir = 'release-assets';
const archive = join(dir, name);
const previous = lstatSync(dir, { throwIfNoEntry: false });
if (previous) {
  checkTree(dir);
  assert(readdirSync(dir).every(file => /^botmux-plugin-lark-cli-inbound-\d+\.\d+\.\d+\.tgz(?:\.sha512)?$/.test(file)),
    'refusing to replace unrelated release assets');
}
const work = mkdtempSync('.release-');
const backup = join(work, 'previous');
if (previous) renameSync(dir, backup);
try {
  mkdirSync(dir);
  execFileSync('npm', ['pack', '--pack-destination', dir, '--ignore-scripts', '--offline'], {
    stdio: 'pipe', env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  checkTree(dir, [name]);
  const bytes = readFileSync(archive);
  const entries = verifyArchive(bytes);
  const sri = integrity(bytes);
  assert.match(sri, /^sha512-[A-Za-z0-9+/]{86}==$/);
  writeFileSync(archive + '.sha512', sri + '\n', { flag: 'wx' });
  assert.equal(readFileSync(archive + '.sha512', 'utf8'), integrity(readFileSync(archive)) + '\n');
  checkTree(dir, [name, name + '.sha512']);
  console.log(name, bytes.length, 'bytes,', entries.length, 'files');
  console.log(entries.join('\n'));
  console.log(sri);
} catch (error) {
  rmSync(dir, { force: true, recursive: true });
  if (previous) renameSync(backup, dir);
  rmSync(work, { recursive: true, force: true });
  throw error;
}
rmSync(work, { recursive: true, force: true });
