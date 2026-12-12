// Downloads the trymorse.ai web app bundle files that morse-chat.mjs imports into ./tm/assets,
// at the exact versions listed in assets.json (file name -> sha256). Exits 1 if any file cannot be
// fetched or does not match its hash.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAssets } from './assets.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const manifest = JSON.parse(readFileSync(join(here, 'assets.json'), 'utf8'));
const { total, downloaded, present, failed } = await downloadAssets({
  dir: join(here, 'tm', 'assets'),
  manifest,
  baseUrl: 'https://trymorse.ai/assets',
});

console.log(`${total} files: ${downloaded} downloaded, ${present} already present, ${failed.length} failed`);
if (failed.length) {
  console.error(failed.join('\n'));
  process.exit(1);
}
