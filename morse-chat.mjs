// Morse chat client in Bun that sends the same sealed requests as the trymorse.ai/chat browser app:
// same system prompt, the same 19 tool definitions, the same request options, and the same
// client-side tool loop, running the app's own tool code (tools-*.js) for tool calls.
//
// Usage: TM_TOKEN=<jwt> bun morse-chat.mjs "<prompt>" [model]
// Env:   DUMP_DIR=<dir>         writes each request body as req-<n>.json (for comparing with the browser)
//        MORSE_TIMEOUT_MS=<ms>  deadline for one completion request (default 300000)
// Needs the bundle files from `bun fetch-assets.mjs` in ./tm/assets; they are re-verified at start.
import './globs.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyAssets } from './assets.mjs';
import { readChatStream } from './sse.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, 'tm', 'assets');
const MAX_REQUESTS = 8;
const REQUEST_TIMEOUT_MS = Number(process.env.MORSE_TIMEOUT_MS) || 300_000;

const prompt = process.argv[2];
const model = process.argv[3] ?? 'deepseek-v4.1-flash-1017';
if (!prompt || !process.env.TM_TOKEN) {
  console.error('usage: TM_TOKEN=<jwt> bun morse-chat.mjs "<prompt>" [model]');
  process.exit(2);
}

const problems = await verifyAssets(ASSETS, JSON.parse(readFileSync(join(HERE, 'assets.json'), 'utf8')));
if (problems.length) {
  console.error(`bundle files are missing or changed (run: bun fetch-assets.mjs)\n${problems.slice(0, 5).join('\n')}`);
  process.exit(2);
}
const load = (name) => import(pathToFileURL(join(ASSETS, name)).href);

globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

// The app fetches its own-origin paths (the enclave attestation statements) relative to the page;
// resolve them against trymorse.ai, as the browser does, so they are always current.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (typeof url === 'string' && url.startsWith('/')) return realFetch(`https://trymorse.ai${url}`, init);
  return realFetch(input, init);
};

const tp = await load('proxy-transport-BxSey9Z7.js');
tp.n();
const api = tp.t(
  { get: async () => process.env.TM_TOKEN, refresh: async () => null, stepUp: async () => null },
  'https://backend.trymorse.ai',
  { environment: 'prod' },
);

// Tool lookups (photon, MET Norway, ...) go through the signed-in session, as in the browser.
const client = await load('client-D_nQSkyS.js');
client.Xl();
client.Ql({ ended: false, user: { kind: 'user', id: 'me' }, request: (p, init) => api(p, init), onEnd() {}, peek: () => process.env.TM_TOKEN });
const toolsMod = await load('tools-BEQBdyLL.js');
toolsMod.f();
const registry = toolsMod.r;
// The browser account has web search on; tool lookups check this setting.
const db = { inMemory: false, getSetting: async (k) => (k === 'webSearch' ? true : undefined) };

const system = readFileSync(join(HERE, 'browser-system.txt'), 'utf8').replace('{{TODAY}}', new Date().toDateString());
const tools = JSON.parse(readFileSync(join(HERE, 'browser-tools.json'), 'utf8'));
const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }];
if (process.env.DUMP_DIR) mkdirSync(process.env.DUMP_DIR, { recursive: true, mode: 0o700 });

async function send(n) {
  // Same key order and options as the browser request body.
  const body = { model, messages, tools, stream: true, stream_options: { include_usage: true }, reasoning_effort: 'low', carry_reasoning: true };
  const json = JSON.stringify(body);
  if (process.env.DUMP_DIR) writeFileSync(join(process.env.DUMP_DIR, `req-${n}.json`), json, { mode: 0o600 });
  const res = await api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Surface': 'chat', 'X-Turn-Id': crypto.randomUUID() },
    body: json,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return { ...(await readChatStream(res.body)), funding: res.headers.get('x-funding') };
}

async function runTool(call) {
  const t = registry.get(call.function.name);
  if (!t) return `Unknown tool ${call.function.name}`;
  // The model still needs a tool message for every call; report any failure as the result.
  try {
    const parsed = t.parse(JSON.parse(call.function.arguments || '{}'));
    if (!parsed.success) return `Invalid arguments: ${parsed.error?.message ?? 'parse failed'}`;
    const res = await parsed.run({ signal: AbortSignal.timeout(60_000), sent: new Set(), db });
    return typeof res.output === 'string' ? res.output : JSON.stringify(res.output ?? '');
  } catch (e) {
    return `Error: ${e?.message ?? String(e)}`;
  }
}

try {
  for (let n = 1; n <= MAX_REQUESTS; n++) {
    const r = await send(n);
    console.error(`[request ${n}] funding=${r.funding} finish=${r.finish ?? '-'} tool_calls=${r.calls.map((c) => c.function.name).join(',') || '-'}`);
    if (r.calls.length === 0) {
      if (!r.content) throw new Error(`empty reply (finish_reason=${r.finish ?? 'none'})`);
      console.log(r.content);
      process.exit(0);
    }
    if (n === MAX_REQUESTS) throw new Error(`request ${n} still asked for tools; stopping without running them`);
    messages.push({ role: 'assistant', content: r.content || null, tool_calls: r.calls });
    for (const call of r.calls) {
      const output = await runTool(call);
      console.error(`[tool ${call.function.name}] ${call.function.arguments.slice(0, 80)} -> ${output.slice(0, 120).replace(/\n/g, ' ')}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
} catch (e) {
  // Server errors arrive as the app's ApiError: a string code with a numeric HTTP status.
  const apiError = typeof e?.code === 'string' && typeof e?.status === 'number';
  console.error(apiError ? `${e.code} (HTTP ${e.status}): ${e.said ?? ''}` : e?.message ?? e);
}
process.exit(1);
