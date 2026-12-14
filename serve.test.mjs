import { describe, expect, test } from 'bun:test';
import { authOk, buildMessages, chunk, completion, makeHandler, morseBody } from './serve.mjs';

const sse = (events) => `data: ${JSON.stringify(events)}\n\n`;

const reply = (content, extra = {}) =>
  new Response(sse({ choices: [{ delta: { content }, finish_reason: null }] }) + sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 5 } }) + 'data: [DONE]\n\n');

const toolCall = (name, args, id = 'call_1') =>
  new Response(
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] }) +
      sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
      'data: [DONE]\n\n',
  );

const handlerWith = (replies, extra = {}) => {
  const seen = [];
  const api = async (path, init) => {
    seen.push({ path, body: init?.body ? JSON.parse(init.body) : null });
    return replies.shift() ?? reply('done');
  };
  const handler = makeHandler({
    api,
    system: 'SYSTEM',
    browserTools: [{ type: 'function', function: { name: 'get_weather' } }],
    runTool: async (call) => `ran ${call.function.name}`,
    now: () => 1_700_000_000_000,
    ...extra,
  });
  return { handler, seen };
};

const post = (body, headers = {}) =>
  new Request('http://x/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });

describe('authOk', () => {
  test('accepts anything without a key and the exact bearer with one', () => {
    expect(authOk(undefined, undefined)).toBe(true);
    expect(authOk('Bearer k', 'k')).toBe(true);
    expect(authOk('Bearer other', 'k')).toBe(false);
    expect(authOk(null, 'k')).toBe(false);
  });
});

describe('buildMessages', () => {
  test('prepends the app system prompt and drops caller system turns', () => {
    const out = buildMessages([{ role: 'system', content: 'MINE' }, { role: 'user', content: 'hi' }], 'SYSTEM');
    expect(out).toEqual([{ role: 'system', content: 'SYSTEM\n\nMINE' }, { role: 'user', content: 'hi' }]);
  });

  test('uses the app system prompt alone when the caller sends none', () => {
    expect(buildMessages([{ role: 'user', content: 'hi' }], 'SYSTEM')).toEqual([
      { role: 'system', content: 'SYSTEM' },
      { role: 'user', content: 'hi' },
    ]);
  });
});

describe('wire shapes', () => {
  test('morseBody always streams and keeps usage', () => {
    const b = JSON.parse(morseBody('m', [], []));
    expect(b).toMatchObject({ model: 'm', stream: true, stream_options: { include_usage: true } });
  });

  test('chunk and completion carry the OpenAI fields', () => {
    expect(JSON.parse(chunk('id', 'm', 1, { content: 'a' }).slice(6))).toEqual({
      id: 'id',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'm',
      choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }],
    });
    const c = completion('id', 'm', 1, 'hello');
    expect(c.choices[0].message.content).toBe('hello');
    expect(c.choices[0].finish_reason).toBe('stop');
  });
});

describe('handler', () => {
  test('rejects a bad bearer', async () => {
    const { handler } = handlerWith([], { key: 'k' });
    expect((await handler(post({ messages: [] }))).status).toBe(401);
  });

  test('serves models through to the backend', async () => {
    const api = async () => Response.json({ data: [{ id: 'm' }] });
    const handler = makeHandler({ api, system: 'S', browserTools: [], runTool: async () => '' });
    const res = await handler(new Request('http://x/v1/models'));
    expect(await res.json()).toEqual({ data: [{ id: 'm' }] });
  });

  test('answers 404 and 400', async () => {
    const { handler } = handlerWith([]);
    expect((await handler(new Request('http://x/nope'))).status).toBe(404);
    const bad = new Request('http://x/v1/chat/completions', { method: 'POST', body: '{' });
    expect((await handler(bad)).status).toBe(400);
  });

  test('returns a plain completion when not streaming', async () => {
    const { handler, seen } = handlerWith([reply('hello')]);
    const res = await handler(post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.headers.get('content-type')).toContain('application/json');
    const json = await res.json();
    expect(json.choices[0].message.content).toBe('hello');
    expect(seen[0].body.messages[0]).toEqual({ role: 'system', content: 'SYSTEM' });
  });

  test('runs a tool call and answers with the follow-up text', async () => {
    const { handler, seen } = handlerWith([toolCall('get_weather', '{"q":1}'), reply('6C')]);
    const json = await (await handler(post({ model: 'm', messages: [{ role: 'user', content: 'w' }] }))).json();
    expect(json.choices[0].message.content).toBe('6C');
    expect(seen[1].body.messages.at(-2).tool_calls[0].function.name).toBe('get_weather');
    expect(seen[1].body.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'ran get_weather' });
  });

  test('streams deltas, the finish chunk and DONE', async () => {
    const { handler } = handlerWith([reply('ab')]);
    const res = await handler(post({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    const events = text.split('\n\n').filter(Boolean).map((e) => e.replace(/^data: /, ''));
    expect(events.at(-1)).toBe('[DONE]');
    const parsed = events.slice(0, -1).map((e) => JSON.parse(e));
    expect(parsed.map((p) => p.choices[0].delta.content ?? '').join('')).toBe('ab');
    expect(parsed.at(-1).choices[0].finish_reason).toBe('stop');
    expect(parsed.at(-1).usage.total_tokens).toBe(5);
  });

  test('turns an upstream failure into an error response', async () => {
    const { handler } = handlerWith([new Response('{"error":"nope"}', { status: 429 })]);
    const res = await handler(post({ messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.status).toBe(429);
    expect((await res.json()).error.message).toContain('nope');
  });

  test('reports a mid-stream failure as an error event', async () => {
    const { handler } = handlerWith([new Response('data: {broken\n\n')]);
    const res = await handler(post({ stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    const text = await res.text();
    expect(text).toContain('malformed stream event');
    expect(text.trimEnd().endsWith('[DONE]')).toBe(true);
  });
});
