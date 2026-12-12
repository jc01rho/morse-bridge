import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
