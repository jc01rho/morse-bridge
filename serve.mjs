// OpenAI-compatible front for the Morse chat endpoint.
//
// CPA and other OpenAI clients cannot speak Morse's sealed transport, so this
// server takes plain /v1/chat/completions and /v1/models, sends the same sealed
// requests as the browser app, runs the model's tool calls here, and answers in
// OpenAI shape (streamed or not).
//
// Env: PORT (default 8787), HOST (default 0.0.0.0), MORSE_BRIDGE_KEY (when set,
//      callers must send it as a bearer), MORSE_DEFAULT_MODEL, plus the token
//      settings of token.mjs (TM_TOKEN or TM_REFRESH_CMD).
import './globs.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyAssets } from './assets.mjs';
import { toolOutputText } from './chat-loop.mjs';
import { readChatStream } from './sse.mjs';
import { makeTokens, runRefreshCommand } from './token.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, 'tm', 'assets');
const MAX_REQUESTS = 8;
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-1017';

export function authOk(header, key) {
  if (!key) return true;
  return header === `Bearer ${key}`;
}

// The browser system prompt and tool set are the defaults; a caller that sends
// its own tools gets those instead, but the system prompt stays so the model
// behaves as it does in the app.
export function buildMessages(messages, system) {
  const given = (messages ?? []).filter((m) => m?.role !== 'system');
  const callerSystem = (messages ?? []).filter((m) => m?.role === 'system').map((m) => m.content).join('\n\n');
  return [{ role: 'system', content: callerSystem ? `${system}\n\n${callerSystem}` : system }, ...given];
}

export function morseBody(model, messages, tools) {
  return JSON.stringify({
    model,
    messages,
    tools,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: 'low',
    carry_reasoning: true,
  });
}

const envelope = (id, model, created) => ({ id, object: 'chat.completion.chunk', created, model });

export function chunk(id, model, created, delta, finish = null, usage) {
  const payload = { ...envelope(id, model, created), choices: [{ index: 0, delta, finish_reason: finish }] };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

export function completion(id, model, created, content, usage) {
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

const fail = (status, message, type = 'upstream_error') =>
  new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

export function makeHandler({ api, system, browserTools, runTool, defaultModel = DEFAULT_MODEL, key, now = Date.now }) {
  const send = (model, messages, tools, onDelta) =>
    api('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Surface': 'chat', 'X-Turn-Id': crypto.randomUUID() },
      body: morseBody(model, messages, tools),
    }).then(async (res) => {
      if (!res.ok) throw Object.assign(new Error(await res.text()), { status: res.status });
      return readChatStream(res.body, { onDelta });
    });

  return async function handler(req) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/healthz') return new Response('ok');
    if (!authOk(req.headers.get('authorization'), key)) return fail(401, 'bad or missing bearer', 'auth_error');

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const res = await api('/v1/models', { method: 'GET' });
      return new Response(res.body, { status: res.status, headers: { 'content-type': 'application/json' } });
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') return fail(404, 'not found', 'not_found');

    let body;
    try {
      body = await req.json();
    } catch {
      return fail(400, 'body is not JSON', 'invalid_request_error');
    }
    const model = body.model ?? defaultModel;
    const tools = body.tools?.length ? body.tools : browserTools;
    const messages = buildMessages(body.messages, system);
    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(now() / 1000);

    // Run the model's tool calls here: the caller only sees the answer text.
    const run = async (onDelta) => {
      for (let n = 1; n <= MAX_REQUESTS; n++) {
        const r = await send(model, messages, tools, onDelta);
        if (r.calls.length === 0) return { content: r.content, usage: r.usage };
        if (n === MAX_REQUESTS) return { content: r.content, usage: r.usage };
        messages.push({ role: 'assistant', content: r.content || null, tool_calls: r.calls });
        for (const call of r.calls) {
          const out = toolOutputText(await runTool(call));
          messages.push({ role: 'tool', tool_call_id: call.id, content: out });
        }
      }
      return { content: '', usage: null };
    };

    if (!body.stream) {
      try {
        const { content, usage } = await run();
        return Response.json(completion(id, model, created, content, usage));
      } catch (e) {
        return fail(e.status ?? 502, e.message ?? String(e));
      }
    }

    const enc = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const write = (s) => controller.enqueue(enc.encode(s));
        try {
          write(chunk(id, model, created, { role: 'assistant', content: '' }));
          const { usage } = await run((text) => write(chunk(id, model, created, { content: text })));
          write(chunk(id, model, created, {}, 'stop', usage));
          write('data: [DONE]\n\n');
        } catch (e) {
          write(`data: ${JSON.stringify({ error: { message: e.message ?? String(e), type: 'upstream_error' } })}\n\n`);
          write('data: [DONE]\n\n');
        }
        controller.close();
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' },
    });
  };
}

if (import.meta.main) {
  const refreshCmd = process.env.TM_REFRESH_CMD;
  if (!process.env.TM_TOKEN && !refreshCmd) {
    console.error('set TM_TOKEN or TM_REFRESH_CMD (see token.mjs)');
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

  const load = (name) => import(pathToFileURL(join(ASSETS, name)).href);
  const tp = await load('proxy-transport-BxSey9Z7.js');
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

  const client = await load('client-D_nQSkyS.js');
  client.Xl();
  client.Ql({ ended: false, user: { kind: 'user', id: 'me' }, request: (p, init) => api(p, init), onEnd() {}, peek: tokens.peek });
  const toolsMod = await load('tools-BEQBdyLL.js');
  toolsMod.f();
  const registry = toolsMod.r;
  const db = { inMemory: false, getSetting: async (k) => (k === 'webSearch' ? true : undefined) };
  const runTool = async (call) => {
    const t = registry.get(call.function.name);
    if (!t) return `Unknown tool ${call.function.name}`;
    try {
      const parsed = t.parse(JSON.parse(call.function.arguments || '{}'));
      if (!parsed.success) return `Invalid arguments: ${parsed.error?.message ?? 'parse failed'}`;
      return (await parsed.run({ signal: AbortSignal.timeout(60_000), sent: new Set(), db })).output;
    } catch (e) {
      return `Error: ${e?.message ?? String(e)}`;
    }
  };

  const handler = makeHandler({
    api,
    system: readFileSync(join(HERE, 'browser-system.txt'), 'utf8').replace('{{TODAY}}', new Date().toDateString()),
    browserTools: JSON.parse(readFileSync(join(HERE, 'browser-tools.json'), 'utf8')),
    runTool,
    defaultModel: process.env.MORSE_DEFAULT_MODEL ?? DEFAULT_MODEL,
    key: process.env.MORSE_BRIDGE_KEY,
  });
  const server = Bun.serve({ port: Number(process.env.PORT) || 8787, hostname: process.env.HOST || '0.0.0.0', fetch: handler });
  console.error(`listening on ${server.hostname}:${server.port}`);
}
