// Context-capacity probe for the Morse chat endpoint.
//
// Sends requests of increasing user-text sizes through the same sealed path
// as the browser app (proxy transport, same endpoint, same headers) and prints
// one JSON line per probe with the reported prompt_tokens and whether the
// request succeeded. Use it to find the largest input the model accepts; the
// server itself reports the limit in its context_length_exceeded error.
//
// Usage: TM_TOKEN=<jwt> bun context-probe.mjs [model] [sizes]
//   model   chat-completions model id (default: deepseek-ai/deepseek-v4.1-flash-uncensored)
//   sizes   comma-separated user-text character counts, e.g. 4000,1000000,4500000
// Env: MORSE_TIMEOUT_MS=<ms>  deadline for one probe (default 600000)
//      TM_REFRESH_CMD=<cmd>  renews the JWT when it expires instead of stopping (see token.mjs)
import './globs.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyAssets } from './assets.mjs';
import { readChatStream } from './sse.mjs';
import { makeTokens, runRefreshCommand } from './token.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, 'tm', 'assets');
const REQUEST_TIMEOUT_MS = Number(process.env.MORSE_TIMEOUT_MS) || 600_000;
const DEFAULT_MODEL = 'deepseek-ai/deepseek-v4.1-flash-uncensored';
const DEFAULT_SIZES = [1000, 10000, 100000, 1000000, 4000000, 4500000];

export function fillerText(chars) {
  const block = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. ';
  return block.repeat(Math.ceil(chars / block.length)).slice(0, chars);
}

export function parseSizes(text) {
  return text.split(',').map((part) => {
    const n = Number(part.trim());
    if (!Number.isInteger(n) || n <= 0) throw new Error('invalid size: ' + JSON.stringify(part));
    return n;
  });
}

export function buildBody(model, system, chars) {
  return {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: fillerText(chars) + '\n\nReply with exactly: OK' },
    ],
    stream: true,
    stream_options: { include_usage: true },
  };
}

async function main() {
  const model = process.argv[2] ?? DEFAULT_MODEL;
  let sizes = DEFAULT_SIZES;
  if (process.argv[3]) {
    try {
      sizes = parseSizes(process.argv[3]);
    } catch (e) {
      console.error('usage: TM_TOKEN=<jwt> bun context-probe.mjs [model] [sizes e.g. 4000,1000000]');
      console.error(e.message);
      process.exit(2);
    }
  }
  const refreshCmd = process.env.TM_REFRESH_CMD;
  if (!process.env.TM_TOKEN && !refreshCmd) {
    console.error('usage: TM_TOKEN=<jwt> bun context-probe.mjs [model] [sizes e.g. 4000,1000000]');
    console.error('   or: TM_REFRESH_CMD="./refresh-jwt.aside.sh" bun context-probe.mjs [model] [sizes]');
    process.exit(2);
  }

  const problems = await verifyAssets(ASSETS, JSON.parse(readFileSync(join(HERE, 'assets.json'), 'utf8')));
  if (problems.length) {
    console.error(`bundle files are missing or changed (run: bun fetch-assets.mjs)\n${problems.slice(0, 5).join('\n')}`);
    process.exit(2);
  }

  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url;
    if (typeof url === 'string' && url.startsWith('/')) return realFetch(`https://trymorse.ai${url}`, init);
    return realFetch(input, init);
  };

  const tp = await import(pathToFileURL(join(ASSETS, 'proxy-transport-BxSey9Z7.js')).href);
  tp.n();
  const num = (name) => (process.env[name] ? Number(process.env[name]) : undefined);
  const tokens = makeTokens({
    initial: process.env.TM_TOKEN,
    refresh: refreshCmd ? () => runRefreshCommand(refreshCmd, num('TM_REFRESH_TIMEOUT_MS')) : null,
    skewMs: num('TM_REFRESH_SKEW_MS'),
    cooldownMs: num('TM_REFRESH_COOLDOWN_MS'),
  });
  const api = tp.t(
    { get: tokens.cached, refresh: tokens.fresh, stepUp: async () => null },
    'https://backend.trymorse.ai',
    { environment: 'prod' },
  );
  await tokens.cached();
  const system = readFileSync(join(HERE, 'browser-system.txt'), 'utf8');

  for (const chars of sizes) {
    const result = await probe(api, model, system, chars);
    console.log(JSON.stringify(result));
    if (!result.ok && /401|403|unauthor|expired|invalid.*token/i.test(JSON.stringify(result))) {
      console.error('token rejected; stopping probes');
      break;
    }
  }
}

export async function probe(api, model, system, chars, timeoutMs = REQUEST_TIMEOUT_MS) {
  const body = buildBody(model, system, chars);
  const started = Date.now();
  let res;
  try {
    res = await api('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Surface': 'chat', 'X-Turn-Id': crypto.randomUUID() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { chars, ok: false, error: String(e?.code ?? e?.message ?? e) + (e?.said ? ': ' + e.said : ''), ms: Date.now() - started };
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    return { chars, ok: false, status: res.status, error: text.slice(0, 400), ms: Date.now() - started };
  }
  try {
    const stream = await readChatStream(res.body);
    return { chars, ok: true, prompt_tokens: stream.usage?.prompt_tokens ?? null, reply: stream.content.slice(0, 60), ms: Date.now() - started };
  } catch (e) {
    return { chars, ok: false, error: 'stream: ' + (e?.message ?? String(e)), ms: Date.now() - started };
  }
}

if (import.meta.main) await main();

