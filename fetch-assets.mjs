// Downloads the trymorse.ai web app bundle files that morse-chat.mjs imports into ./tm/assets,
// at the exact versions listed in assets.json (file name -> sha256). A file is written next to its
// target as .part and renamed only after its hash matches, so an interrupted run never leaves a
// half-written bundle file in place. Exits 1 if any file cannot be fetched or does not match.
import { mkdirSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, verifyAssets } from './assets.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const dir = join(here, 'tm', 'assets');
const manifest = await Bun.file(join(here, 'assets.json')).json();
mkdirSync(dir, { recursive: true });

const stale = new Set((await verifyAssets(dir, manifest)).map((p) => p.split(': ')[0]));
const failed = [];
let downloaded = 0;

async function fetchOne(name) {
  const path = join(dir, name);
  try {
    const res = await fetch(`https://trymorse.ai/assets/${name}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return failed.push(`${name}: HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (sha256(Buffer.from(buf)) !== manifest[name]) return failed.push(`${name}: sha256 mismatch`);
    await Bun.write(`${path}.part`, buf);
    await rename(`${path}.part`, path);
    downloaded++;
  } catch (e) {
    await rm(`${path}.part`, { force: true });
    failed.push(`${name}: ${e?.message ?? String(e)}`);
  }
}

const queue = [...stale];
await Promise.all(Array.from({ length: 16 }, async () => {
  while (queue.length) await fetchOne(queue.shift());
}));

const total = Object.keys(manifest).length;
console.log(`${total} files: ${downloaded} downloaded, ${total - stale.size} already present, ${failed.length} failed`);
if (failed.length) {
  console.error(failed.join('\n'));
  process.exit(1);
}
