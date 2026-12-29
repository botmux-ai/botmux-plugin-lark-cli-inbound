import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkInputs, checkTree, sources } from './tree.ts';

checkInputs();
const previous = lstatSync('dist', { throwIfNoEntry: false });
if (previous) checkTree('dist');
const stage = mkdtempSync('.dist-next-');
const backup = stage + '-previous';
let saved = false;
let installed = false;
try {
  // ESM sources already run unchanged on Node and Bun. Copy only runtime files.
  for (const file of sources) {
    const dest = join(stage, file);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join('src', file), dest);
  }
  writeFileSync(join(stage, 'package.json'), '{"private":true,"type":"module"}\n');
  mkdirSync(join(stage, 'botmux-build'));
  if (previous) {
    renameSync('dist', backup);
    saved = true;
  }
  renameSync(stage, 'dist');
  installed = true;
  const stamp = 'dist/botmux-build/stamp';
  writeFileSync(stamp + '.tmp', String(Date.now()) + '\n', { flag: 'wx' });
  renameSync(stamp + '.tmp', stamp);
} catch (error) {
  if (installed) rmSync('dist', { recursive: true, force: true });
  if (saved) renameSync(backup, 'dist');
  throw error;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
if (saved) rmSync(backup, { recursive: true });
console.log('Built dist/ with an inbound bridge and a loopback service.');
