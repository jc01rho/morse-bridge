import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

export async function verifyAssets(dir, manifest) {
  const problems = [];
  for (const [name, hash] of Object.entries(manifest)) {
    try {
      if (sha256(await readFile(join(dir, name))) !== hash) problems.push(`${name}: sha256 mismatch`);
    } catch (e) {
      problems.push(`${name}: ${e.code === 'ENOENT' ? 'missing' : e.message}`);
    }
  }
  return problems;
}

// Downloads the files in `manifest` (name -> sha256) that are missing or changed. A file is written
// as `<name>.part` and renamed only after its hash matches, so a failed or interrupted download
// never leaves a half-written file at the real name.
export async function downloadAssets({ dir, manifest, baseUrl, fetchImpl = fetch, concurrency = 16, timeoutMs = 60_000 }) {
  mkdirSync(dir, { recursive: true });
  const stale = new Set((await verifyAssets(dir, manifest)).map((p) => p.split(': ')[0]));
  const failed = [];
  let downloaded = 0;

  async function fetchOne(name) {
    const path = join(dir, name);
    try {
      const res = await fetchImpl(`${baseUrl}/${name}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return failed.push(`${name}: HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (sha256(buf) !== manifest[name]) return failed.push(`${name}: sha256 mismatch`);
      await writeFile(`${path}.part`, buf);
      await rename(`${path}.part`, path);
      downloaded++;
    } catch (e) {
      await rm(`${path}.part`, { force: true });
      failed.push(`${name}: ${e?.message ?? String(e)}`);
    }
  }

  const queue = [...stale];
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (queue.length) await fetchOne(queue.shift());
  }));
  const total = Object.keys(manifest).length;
  return { total, downloaded, present: total - stale.size, failed };
}
