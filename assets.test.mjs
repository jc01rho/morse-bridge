import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256, verifyAssets } from './assets.mjs';

function setup(files) {
  const dir = mkdtempSync(join(tmpdir(), 'mb-assets-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test('accepts files that match the manifest', async () => {
  const dir = setup({ 'a.js': 'one', 'b.js': 'two' });
  const manifest = { 'a.js': sha256(Buffer.from('one')), 'b.js': sha256(Buffer.from('two')) };
  expect(await verifyAssets(dir, manifest)).toEqual([]);
});

test('reports a changed file and a missing file', async () => {
  const dir = setup({ 'a.js': 'tampered' });
  const manifest = { 'a.js': sha256(Buffer.from('one')), 'gone.js': sha256(Buffer.from('x')) };
  expect(await verifyAssets(dir, manifest)).toEqual(['a.js: sha256 mismatch', 'gone.js: missing']);
});
