import { describe, expect, test } from 'bun:test';
import { authOk, buildMessages, chunk, completion, makeHandler, morseBody } from './serve.mjs';

const sse = (events) => `data: ${JSON.stringify(events)}\n\n`;

const reply = (content) =>
  new Response(sse({ choices: [{ delta: { content }, finish_reason: null }] }) + sse({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { total_tokens: 5 } }) + 'data: [DONE]\n\n');

const toolCall = (name, args, id = 'call_1') =>
  new Response(
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] }) +
      sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { total_tokens: 5 } }) +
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
    keepaliveMs: 1_000_000,
    ...extra,
  });
  return { handler, seen };
};

const post = (body, headers = {}) =>
  new Request('http://x/v1/chat/completions', { method: 'POST', headers, body: JSON.stringify(body) });

const events = async (res) => (await res.text()).split('\n\n').filter((e) => e.startsWith('data: ')).map((e) => e.slice(6));

describe('authOk', () => {
  test('accepts anything without a key and only the exact bearer with one', () => {
    expect(authOk(undefined, undefined)).toBe(true);
    expect(authOk('Bearer k', 'k')).toBe(true);
    expect(authOk('Bearer other', 'k')).toBe(false);
    expect(authOk('Bearer kk', 'k')).toBe(false);
    expect(authOk(null, 'k')).toBe(false);
  });
});

describe('buildMessages', () => {
  test('prepends the app system prompt and folds caller system turns in', () => {
    const out = buildMessages([{ role: 'system', content: 'MINE' }, { role: 'user', content: 'hi' }], 'SYSTEM');
    expect(out).toEqual([{ role: 'system', content: 'SYSTEM\n\nMINE' }, { role: 'user', content: 'hi' }]);
  });

  test('reads system content sent as text parts', () => {
    const out = buildMessages([{ role: 'system', content: [{ type: 'text', text: 'A' }] }], 'SYSTEM');
    expect(out[0].content).toBe('SYSTEM\n\nA');
  });
});

describe('wire shapes', () => {
  test('morseBody always streams and keeps usage', () => {
    expect(JSON.parse(morseBody('m', [], []))).toMatchObject({ model: 'm', stream: true, stream_options: { include_usage: true } });
  });

  test('chunk and completion carry the OpenAI fields', () => {
    expect(JSON.parse(chunk('id', 'm', 1, { content: 'a' }).slice(6))).toEqual({
      id: 'id',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'm',
      choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }],
    });
    const c = completion('id', 'm', 1, { content: 'hello' }, 'stop');
    expect(c.choices[0].message.content).toBe('hello');
    expect(c.choices[0].finish_reason).toBe('stop');
  });
});

describe('handler', () => {
  test('rejects a bad bearer and answers healthz without one', async () => {
    const { handler } = handlerWith([], { key: 'k' });
    expect((await handler(post({ messages: [] }))).status).toBe(401);
    expect((await handler(new Request('http://x/healthz'))).status).toBe(200);
  });

  test('serves models through to the backend', async () => {
    const api = async () => Response.json({ data: [{ id: 'm' }] });
    const handler = makeHandler({ api, system: 'S', browserTools: [], runTool: async () => '' });
    expect(await (await handler(new Request('http://x/v1/models'))).json()).toEqual({ data: [{ id: 'm' }] });
  });

  test('maps a models failure to 502', async () => {
    const api = async () => {
      throw new Error('renew failed');
    };
    const handler = makeHandler({ api, system: 'S', browserTools: [], runTool: async () => '' });
    const res = await handler(new Request('http://x/v1/models'));
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toContain('renew failed');
  });

  test('answers 404 and rejects bad bodies', async () => {
    const { handler } = handlerWith([]);
    expect((await handler(new Request('http://x/nope'))).status).toBe(404);
    const bad = new Request('http://x/v1/chat/completions', { method: 'POST', body: '{' });
    expect((await handler(bad)).status).toBe(400);
    expect((await handler(post({ model: 'm' }))).status).toBe(400);
    expect((await handler(post(null))).status).toBe(400);
  });

  test('returns a plain completion when not streaming', async () => {
    const { handler, seen } = handlerWith([reply('hello')]);
    const json = await (await handler(post({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))).json();
    expect(json.choices[0].message.content).toBe('hello');
    expect(seen[0].body.messages[0]).toEqual({ role: 'system', content: 'SYSTEM' });
  });

  test('runs a tool call and answers with the follow-up text', async () => {
    const { handler, seen } = handlerWith([toolCall('get_weather', '{"q":1}'), reply('6C')]);
    const json = await (await handler(post({ model: 'm', messages: [{ role: 'user', content: 'w' }] }))).json();
    expect(json.choices[0].message.content).toBe('6C');
    expect(seen[1].body.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'call_1', content: 'ran get_weather' });
  });

  test('sums usage across tool rounds', async () => {
    const { handler } = handlerWith([toolCall('get_weather', '{}'), reply('ok')]);
    const json = await (await handler(post({ messages: [{ role: 'user', content: 'w' }] }))).json();
    expect(json.usage.total_tokens).toBe(10);
  });

  test('streams deltas, the finish chunk and DONE', async () => {
    const { handler } = handlerWith([reply('ab')]);
    const res = await handler(post({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const parsed = (await events(res)).slice(0, -1).map((e) => JSON.parse(e));
    expect(parsed.map((p) => p.choices[0].delta.content ?? '').join('')).toBe('ab');
    expect(parsed.at(-1).choices[0].finish_reason).toBe('stop');
    expect(parsed.at(-1).usage.total_tokens).toBe(5);
  });

  test('streams tool rounds into one answer text', async () => {
    const { handler } = handlerWith([toolCall('get_weather', '{}'), reply('6C')]);
    const parsed = (await events(await handler(post({ stream: true, messages: [{ role: 'user', content: 'w' }] })))).slice(0, -1).map((e) => JSON.parse(e));
    expect(parsed.map((p) => p.choices[0].delta.content ?? '').join('')).toBe('6C');
    expect(parsed.at(-1).choices[0].finish_reason).toBe('stop');
  });

  test('keeps the same text in both modes when a tool round has a lead-in', async () => {
    const lead = () =>
      new Response(
      sse({ choices: [{ delta: { content: '확인할게요. ' } }] }) +
        sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] }, finish_reason: null }] }) +
        sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) +
        'data: [DONE]\n\n',
    );
    const plain = await (await handlerWith([lead(), reply('6C')]).handler(post({ messages: [{ role: 'user', content: 'w' }] }))).json();
    const streamed = (await events(await handlerWith([lead(), reply('6C')]).handler(post({ stream: true, messages: [{ role: 'user', content: 'w' }] }))))
      .slice(0, -1)
      .map((e) => JSON.parse(e))
      .map((p) => p.choices[0].delta.content ?? '')
      .join('');
    expect(plain.choices[0].message.content).toBe('확인할게요. 6C');
    expect(streamed).toBe(plain.choices[0].message.content);
  });

  test('hands caller tools it cannot run back as tool_calls', async () => {
    const { handler } = handlerWith([toolCall('their_tool', '{"a":1}', 'c9'), reply('unused')], {
      browserTools: [{ type: 'function', function: { name: 'get_weather' } }],
    });
    const json = await (await handler(post({ tools: [{ type: 'function', function: { name: 'their_tool' } }], messages: [{ role: 'user', content: 'w' }] }))).json();
    expect(json.choices[0].finish_reason).toBe('tool_calls');
    expect(json.choices[0].message.tool_calls[0].function.name).toBe('their_tool');
  });

  test('fails when the model keeps asking for tools past the cap', async () => {
    const replies = Array.from({ length: 9 }, () => toolCall('get_weather', '{}'));
    const { handler } = handlerWith(replies);
    const res = await handler(post({ messages: [{ role: 'user', content: 'w' }] }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toContain('still asked for tools');
  });

  test('fails on an empty reply', async () => {
    const { handler } = handlerWith([reply('')]);
    const res = await handler(post({ messages: [{ role: 'user', content: 'w' }] }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toContain('empty reply');
  });

  test('maps an upstream 401 to 502 upstream_auth', async () => {
    const { handler } = handlerWith([new Response('no token', { status: 401 })]);
    const res = await handler(post({ messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.type).toBe('upstream_auth');
  });

  test('passes other upstream failures through', async () => {
    const { handler } = handlerWith([new Response('{"error":"nope"}', { status: 429 })]);
    const res = await handler(post({ messages: [{ role: 'user', content: 'hi' }] }));
    expect(res.status).toBe(429);
    expect((await res.json()).error.message).toContain('nope');
  });

  test('reports a mid-stream failure as an error event', async () => {
    const { handler } = handlerWith([new Response('data: {broken\n\n')]);
    const out = await events(await handler(post({ stream: true, messages: [{ role: 'user', content: 'hi' }] })));
    expect(out.join('')).toContain('malformed stream event');
    expect(out.at(-1)).toBe('[DONE]');
  });
});
