import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadAssets, sha256, verifyAssets } from './assets.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'mb-assets-'));
const hash = (text) => sha256(Buffer.from(text));

function setup(files) {
  const dir = tmp();
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

test('verifyAssets accepts files that match the manifest', async () => {
  const dir = setup({ 'a.js': 'one', 'b.js': 'two' });
  expect(await verifyAssets(dir, { 'a.js': hash('one'), 'b.js': hash('two') })).toEqual([]);
});

test('verifyAssets reports a changed file and a missing file', async () => {
  const dir = setup({ 'a.js': 'tampered' });
  expect(await verifyAssets(dir, { 'a.js': hash('one'), 'gone.js': hash('x') })).toEqual(['a.js: sha256 mismatch', 'gone.js: missing']);
});

const served = { 'a.js': 'alpha', 'b.js': 'beta', 'bad.js': 'wrong-content' };
const hits = [];
const server = Bun.serve({
  port: 0,
  fetch(req) {
    const name = new URL(req.url).pathname.slice(1);
    hits.push(name);
    return name in served ? new Response(served[name]) : new Response('no', { status: 404 });
  },
});
afterAll(() => server.stop(true));
const baseUrl = `http://localhost:${server.port}`;

test('downloadAssets fetches missing files, skips present ones and leaves no .part files', async () => {
  hits.length = 0;
  const dir = setup({ 'a.js': 'alpha' });
  const r = await downloadAssets({ dir, manifest: { 'a.js': hash('alpha'), 'b.js': hash('beta') }, baseUrl });
  expect(r).toEqual({ total: 2, downloaded: 1, present: 1, failed: [] });
  expect(hits).toEqual(['b.js']);
  expect(readdirSync(dir).sort()).toEqual(['a.js', 'b.js']);
});

test('downloadAssets replaces a corrupted file', async () => {
  const dir = setup({ 'a.js': 'corrupted' });
  const r = await downloadAssets({ dir, manifest: { 'a.js': hash('alpha') }, baseUrl });
  expect(r.downloaded).toBe(1);
  expect(await verifyAssets(dir, { 'a.js': hash('alpha') })).toEqual([]);
});

test('downloadAssets rejects a hash mismatch and an HTTP error without leaving files behind', async () => {
  const dir = tmp();
  const r = await downloadAssets({ dir, manifest: { 'bad.js': hash('expected'), 'missing.js': hash('x') }, baseUrl });
  expect(r.downloaded).toBe(0);
  expect(r.failed.sort()).toEqual(['bad.js: sha256 mismatch', 'missing.js: HTTP 404']);
  expect(readdirSync(dir)).toEqual([]);
  expect(existsSync(join(dir, 'bad.js.part'))).toBe(false);
});
