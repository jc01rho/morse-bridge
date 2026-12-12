// Morse chat client in Bun that sends the same sealed requests as the trymorse.ai/chat browser app:
// same system prompt, the same 19 tool definitions, the same request options, and the same
// client-side tool loop, running the app's own tool code (tools-*.js) for tool calls.
//
// Usage: TM_TOKEN=<jwt> bun morse-chat.mjs "<prompt>" [model]
// Env:   DUMP_DIR=<dir>  writes each request body as req-<n>.json (for comparing with the browser)
// Needs the bundle files from `bun fetch-assets.mjs` in ./tm/assets.
import './globs.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const ASSETS = new URL('./tm/assets', import.meta.url).pathname;
const HERE = new URL('.', import.meta.url).pathname;

globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });

// The app fetches its own-origin paths (the enclave attestation statements) relative to the page;
// resolve them against trymorse.ai, as the browser does, so they are always current.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input?.url;
  if (typeof url === 'string' && url.startsWith('/')) return realFetch(`https://trymorse.ai${url}`, init);
  return realFetch(input, init);
};

const prompt = process.argv[2];
const model = process.argv[3] ?? 'deepseek-v4.1-flash-1017';
if (!prompt || !process.env.TM_TOKEN) {
  console.error('usage: TM_TOKEN=<jwt> bun morse-chat.mjs "<prompt>" [model]');
  process.exit(2);
}

const tp = await import(`${ASSETS}/proxy-transport-BxSey9Z7.js`);
tp.n();
const api = tp.t(
  { get: async () => process.env.TM_TOKEN, refresh: async () => null, stepUp: async () => null },
  'https://backend.trymorse.ai',
  { environment: 'prod' },
);

// Tool lookups (photon, MET Norway, ...) go through the signed-in session, as in the browser.
const client = await import(`${ASSETS}/client-D_nQSkyS.js`);
client.Xl();
client.Ql({ ended: false, user: { kind: 'user', id: 'me' }, request: (p, init) => api(p, init), onEnd() {}, peek: () => process.env.TM_TOKEN });
const toolsMod = await import(`${ASSETS}/tools-BEQBdyLL.js`);
toolsMod.f();
const registry = toolsMod.r;
// The browser account has web search on; tool lookups check this setting.
const db = { inMemory: false, getSetting: async (k) => (k === 'webSearch' ? true : undefined) };

const system = readFileSync(`${HERE}browser-system.txt`, 'utf8').replace('{{TODAY}}', new Date().toDateString());
const tools = JSON.parse(readFileSync(`${HERE}browser-tools.json`, 'utf8'));
const messages = [{ role: 'system', content: system }, { role: 'user', content: prompt }];

async function send(n) {
  // Same key order and options as the browser request body.
  const body = { model, messages, tools, stream: true, stream_options: { include_usage: true }, reasoning_effort: 'low', carry_reasoning: true };
  const json = JSON.stringify(body);
  if (process.env.DUMP_DIR) writeFileSync(`${process.env.DUMP_DIR}/req-${n}.json`, json);
  const res = await api('/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Surface': 'chat', 'X-Turn-Id': crypto.randomUUID() },
    body: json,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  let content = '';
  const calls = [];
  let buf = '';
  const dec = new TextDecoder();
  for await (const chunk of res.body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const ev = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of ev.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        const delta = JSON.parse(data).choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) content += delta.content;
        for (const tc of delta.tool_calls ?? []) {
          const c = (calls[tc.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.function.name += tc.function.name;
          if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
        }
      }
    }
  }
  return { content, calls: calls.filter(Boolean), funding: res.headers.get('x-funding') };
}

async function runTool(call) {
  const t = registry.get(call.function.name);
  if (!t) return `Unknown tool ${call.function.name}`;
  // The model still needs a tool message for every call; report any failure as the result.
  try {
    const parsed = t.parse(JSON.parse(call.function.arguments || '{}'));
    if (!parsed.success) return `Invalid arguments: ${parsed.error?.message ?? 'parse failed'}`;
    const res = await parsed.run({ signal: AbortSignal.timeout(60_000), sent: new Set(), db });
    return res.output;
  } catch (e) {
    return `Error: ${e?.message ?? String(e)}`;
  }
}

try {
  for (let n = 1; n <= 8; n++) {
    const r = await send(n);
    console.error(`[request ${n}] funding=${r.funding} tool_calls=${r.calls.map((c) => c.function.name).join(',') || '-'}`);
    if (r.calls.length === 0) {
      console.log(r.content);
      process.exit(0);
    }
    messages.push({ role: 'assistant', content: r.content || null, tool_calls: r.calls });
    for (const call of r.calls) {
      const output = await runTool(call);
      console.error(`[tool ${call.function.name}] ${call.function.arguments} -> ${String(output).slice(0, 120).replace(/\n/g, ' ')}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
  console.error('stopped after 8 requests without a final answer');
} catch (e) {
  // Server errors arrive as the app's ApiError with a code and a message (e.g. daily_limit_reached).
  console.error(e?.code ? `${e.code} (HTTP ${e.status}): ${e.said ?? ''}` : e);
}
process.exit(1);
