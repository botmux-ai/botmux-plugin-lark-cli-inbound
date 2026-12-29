import assert from 'node:assert/strict';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const sources = [
  'im-user-bridge/index.json',
  'service/config.mjs', 'service/inbound.mjs', 'service/index.js',
  'service/cli-runtime.mjs', 'service/discovery.mjs',
  'service/lark-cli.mjs', 'service/reactions.mjs', 'service/runner.mjs',
].sort();
export const runtime = [...sources, 'package.json', 'botmux-build/stamp'].sort();
export const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

export function checkTree(root: string, expected?: string[]) {
  const files: string[] = [];
  function walk(relative: string) {
    const path = join(root, relative);
    const entry = lstatSync(path);
    assert(!entry.isSymbolicLink(), 'symbolic link in ' + path);
    if (entry.isDirectory()) {
      for (const name of readdirSync(path)) walk(relative ? relative + '/' + name : name);
    } else {
      assert(relative && entry.isFile() && entry.nlink === 1, 'unsafe file in ' + path);
      files.push(relative);
    }
  }
  walk('');
  if (expected) assert.deepEqual(files.sort(), expected, 'unexpected file set in ' + root);
}

export function checkInputs() {
  checkTree('src', sources);
  for (const file of ['package.json', 'LICENSE', 'README.md', 'README.zh-CN.md']) {
    assert(lstatSync(file).isFile(), 'unsafe ' + file);
  }
  for (const entry of readdirSync('.', { withFileTypes: true })) {
    assert(!entry.isSymbolicLink(), 'symbolic link in ' + entry.name);
    if (!entry.isDirectory() || ['.git', 'node_modules', 'src', 'dist'].includes(entry.name)) continue;
    checkTree(entry.name);
  }
}
