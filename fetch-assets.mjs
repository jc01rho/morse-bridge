// Downloads the trymorse.ai web app bundle files that morse-chat.mjs imports into ./tm/assets,
// at the exact versions listed in assets.json (file name -> sha256). Files already present with
// the right hash are kept. Exits 1 if any file cannot be fetched or does not match its hash.
import { existsSync, mkdirSync } from 'node:fs';

const dir = new URL('./tm/assets/', import.meta.url).pathname;
const manifest = await Bun.file(new URL('./assets.json', import.meta.url)).json();
mkdirSync(dir, { recursive: true });

const sha256 = (buf) => new Bun.CryptoHasher('sha256').update(buf).digest('hex');
const names = Object.keys(manifest);
const failed = [];
let downloaded = 0;

async function fetchOne(name) {
  const path = dir + name;
  if (existsSync(path) && sha256(await Bun.file(path).arrayBuffer()) === manifest[name]) return;
  try {
    const res = await fetch(`https://trymorse.ai/assets/${name}`);
    if (!res.ok) return failed.push(`${name}: HTTP ${res.status}`);
    const buf = await res.arrayBuffer();
    if (sha256(buf) !== manifest[name]) return failed.push(`${name}: sha256 mismatch`);
    await Bun.write(path, buf);
    downloaded++;
  } catch (e) {
    failed.push(`${name}: ${e?.message ?? String(e)}`);
  }
}

const queue = [...names];
await Promise.all(Array.from({ length: 16 }, async () => {
  while (queue.length) await fetchOne(queue.shift());
}));

console.log(`${names.length} files: ${downloaded} downloaded, ${names.length - downloaded - failed.length} already present, ${failed.length} failed`);
if (failed.length) {
  console.error(failed.join('\n'));
  process.exit(1);
}
