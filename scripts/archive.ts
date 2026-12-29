import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { runtime } from './tree.ts';

export function integrity(bytes: Buffer) {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

// npm emits short ASCII paths for this plugin. Accept only that subset of tar,
// without unpacking archive-controlled paths onto disk.
export function verifyArchive(bytes: Buffer) {
  const tar = gunzipSync(bytes, { maxOutputLength: 50 * 1024 * 1024 });
  const required = ['package.json', 'README.md', 'LICENSE', ...runtime.map(file => 'dist/' + file)];
  const allowed = new Set([...required, 'README.zh-CN.md'].map(file => 'package/' + file));
  const entries = new Set<string>();
  let pos = 0;
  while (pos + 512 <= tar.length && tar[pos] !== 0) {
    const header = tar.subarray(pos, pos + 512);
    const field = (offset: number, length: number) =>
      header.toString('utf8', offset, offset + length).split('\0')[0];
    const name = field(0, 100);
    assert(allowed.has(name) && !entries.has(name) && !field(345, 155), 'unexpected tar path: ' + name);
    assert((header[156] === 0 || header[156] === 48) && !field(157, 100), 'non-regular tar entry: ' + name);
    const sum = header.reduce((acc, byte, index) => acc + (index >= 148 && index < 156 ? 32 : byte), 0);
    assert.equal(sum, parseInt(field(148, 8), 8), 'bad tar checksum');
    const size = field(124, 12).trimEnd();
    assert.match(size, /^[0-7]+$/);
    const length = parseInt(size, 8);
    pos += 512;
    assert(pos + length <= tar.length);
    const original = readFileSync(name.slice('package/'.length));
    assert(original.equals(tar.subarray(pos, pos + length)), 'packed file differs: ' + name);
    entries.add(name);
    pos += Math.ceil(length / 512) * 512;
  }
  assert(tar.length - pos >= 1024 && tar.subarray(pos).every(byte => byte === 0), 'invalid tar terminator');
  for (const file of required) assert(entries.has('package/' + file), 'missing ' + file);
  return [...entries].sort();
}
