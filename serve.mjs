// OpenAI-compatible front for the Morse chat endpoint.
//
// CPA and other OpenAI clients cannot speak Morse's sealed transport, so this
// server takes plain /v1/chat/completions and /v1/models, sends the same sealed
// requests as the browser app, runs the model's tool calls here, and answers in
// OpenAI shape (streamed or not).
//
// Env: PORT (8787), HOST (127.0.0.1), MORSE_BRIDGE_KEY (required off loopback),
//      MORSE_DEFAULT_MODEL, MORSE_TIMEOUT_MS, plus token.mjs settings
//      (TM_TOKEN or TM_REFRESH_CMD).
import './globs.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyAssets } from './assets.mjs';
import { runChat, toolOutputText } from './chat-loop.mjs';
import { readChatStream } from './sse.mjs';
import { makeTokens, runRefreshCommand } from './token.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ASSETS = join(HERE, 'tm', 'assets');
const MAX_REQUESTS = 8;
const KEEPALIVE_MS = 5_000;
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-1017';

export function authOk(header, key) {
  if (!key) return true;
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(`Bearer ${key}`);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export class UnknownTool extends Error {
  constructor(calls) {
    super('tool_calls');
    this.calls = calls;
  }
}

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('')
      : '';

// The browser system prompt and tool set are the defaults; a caller that sends
// its own tools gets those instead, but the system prompt stays so the model
// behaves as it does in the app.
export function buildMessages(messages, system) {
  const given = messages.filter((m) => m?.role !== 'system');
  const callerSystem = messages.filter((m) => m?.role === 'system').map((m) => textOf(m.content)).join('\n\n');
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

export function completion(id, model, created, message, finish, usage) {
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

const fail = (status, message, type = 'upstream_error') =>
  new Response(JSON.stringify({ error: { message, type } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const sumUsage = (a, b) => {
  if (!b) return a;
  const out = { ...a };
  for (const k of ['prompt_tokens', 'completion_tokens', 'total_tokens']) out[k] = (out[k] ?? 0) + (b[k] ?? 0);
  return out;
};

export function makeHandler({
  api,
  system,
  browserTools,
  runTool,
  defaultModel = DEFAULT_MODEL,
  key,
  now = Date.now,
  timeoutMs = 600_000,
  keepaliveMs = KEEPALIVE_MS,
}) {
  return async function handler(req) {
    const url = new URL(req.url);
    if (req.method === 'GET' && url.pathname === '/healthz') return new Response('ok');
    if (!authOk(req.headers.get('authorization'), key)) return fail(401, 'bad or missing bearer', 'auth_error');

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      try {
        const res = await api('/v1/models', { method: 'GET', signal: req.signal });
        return new Response(res.body, {
          status: res.status,
          headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
        });
      } catch (e) {
        return fail(502, e.message ?? String(e));
      }
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') return fail(404, 'not found', 'not_found');

    let body;
    try {
      body = await req.json();
    } catch {
      return fail(400, 'body is not JSON', 'invalid_request_error');
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) {
      return fail(400, 'messages must be an array', 'invalid_request_error');
    }

    const model = body.model ?? defaultModel;
    const known = new Set(browserTools.map((t) => t.function.name));
    const callerTools = Array.isArray(body.tools) && body.tools.length ? body.tools : null;
    const tools = callerTools ?? browserTools;
    const messages = buildMessages(body.messages, typeof system === 'function' ? system() : system);
    const id = `chatcmpl-${crypto.randomUUID()}`;
    const created = Math.floor(now() / 1000);
    const signal = AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)]);
    const usage = {};
    const texts = [];
    let last = null;

    const send = async (_n, msgs, onDelta) => {
      const res = await api('/v1/chat/completions', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json', 'X-Surface': 'chat', 'X-Turn-Id': crypto.randomUUID() },
        body: morseBody(model, msgs, tools),
      });
      if (!res.ok) {
        const detail = await res.text();
        const type = res.status === 401 || res.status === 403 ? 'upstream_auth' : 'upstream_error';
        throw Object.assign(new Error(detail.slice(0, 500)), { status: res.status === 401 ? 502 : res.status, type });
      }
      const r = await readChatStream(res.body, { onDelta });
      texts.push(r.content);
      usage.total = sumUsage(usage.total, r.usage);
      last = r;
      return r;
    };

    const exec = async (call) => {
      if (callerTools && !known.has(call.function.name)) throw new UnknownTool(last.calls);
      return toolOutputText(await runTool(call, signal));
    };

    const run = (onDelta) =>
      runChat({ messages, send, runTool: exec, maxRequests: MAX_REQUESTS, onDelta }).then(
        () => ({ content: texts.join(''), usage: usage.total }),
        (e) => {
          if (e instanceof UnknownTool) return { calls: e.calls, content: texts.join(''), usage: usage.total };
          throw e;
        },
      );

    const finish = (r) => (r.calls ? { message: { content: r.content || null, tool_calls: r.calls }, finish: 'tool_calls' } : { message: { content: r.content }, finish: 'stop' });

    if (!body.stream) {
      try {
        const r = await run();
        const f = finish(r);
        return Response.json(completion(id, model, created, f.message, f.finish, r.usage));
      } catch (e) {
        return fail(e.status ?? 502, e.message ?? String(e), e.type);
      }
    }

    const enc = new TextEncoder();
    let closed = false;
    let timer;
    const stream = new ReadableStream({
      async start(controller) {
        const write = (s) => {
          if (closed) return;
          try {
            controller.enqueue(enc.encode(s));
          } catch {
            closed = true;
          }
        };
        timer = setInterval(() => write(': keepalive\n\n'), keepaliveMs);
        try {
          write(chunk(id, model, created, { role: 'assistant', content: '' }));
          const r = await run((text) => write(chunk(id, model, created, { content: text })));
          if (r.calls) {
            r.calls.forEach((c, index) =>
              write(chunk(id, model, created, { tool_calls: [{ index, id: c.id, type: 'function', function: c.function }] })),
            );
            write(chunk(id, model, created, {}, 'tool_calls', r.usage));
          } else {
            write(chunk(id, model, created, {}, 'stop', r.usage));
          }
          write('data: [DONE]\n\n');
        } catch (e) {
          write(`data: ${JSON.stringify({ error: { message: e.message ?? String(e), type: e.type ?? 'upstream_error' } })}\n\n`);
          write('data: [DONE]\n\n');
        }
        clearInterval(timer);
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
        }
      },
      cancel() {
        closed = true;
        clearInterval(timer);
      },
    });
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' },
    });
  };
}

if (import.meta.main) {
  const host = process.env.HOST ?? '127.0.0.1';
  const key = process.env.MORSE_BRIDGE_KEY;
  const refreshCmd = process.env.TM_REFRESH_CMD;
  if (!process.env.TM_TOKEN && !refreshCmd) {
    console.error('set TM_TOKEN or TM_REFRESH_CMD (see token.mjs)');
    process.exit(2);
  }
  if (!key && host !== '127.0.0.1' && host !== 'localhost') {
    console.error(`MORSE_BRIDGE_KEY is required when binding ${host}`);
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
  const runTool = async (call, signal) => {
    const t = registry.get(call.function.name);
    if (!t) return `Unknown tool ${call.function.name}`;
    try {
      const parsed = t.parse(JSON.parse(call.function.arguments || '{}'));
      if (!parsed.success) return `Invalid arguments: ${parsed.error?.message ?? 'parse failed'}`;
      return (await parsed.run({ signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), sent: new Set(), db })).output;
    } catch (e) {
      return `Error: ${e?.message ?? String(e)}`;
    }
  };

  const template = readFileSync(join(HERE, 'browser-system.txt'), 'utf8');
  const handler = makeHandler({
    api,
    system: () => template.replace('{{TODAY}}', new Date().toDateString()),
    browserTools: JSON.parse(readFileSync(join(HERE, 'browser-tools.json'), 'utf8')),
    runTool,
    defaultModel: process.env.MORSE_DEFAULT_MODEL ?? DEFAULT_MODEL,
    key,
    timeoutMs: num('MORSE_TIMEOUT_MS') ?? 600_000,
  });
  const server = Bun.serve({ port: Number(process.env.PORT) || 8787, hostname: host, idleTimeout: 0, fetch: handler });
  console.error(`listening on ${server.hostname}:${server.port}`);
}
