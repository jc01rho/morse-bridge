import { describe, expect, test } from 'bun:test';
import { buildBody, fillerText, parseSizes, probe } from './context-probe.mjs';

describe('fillerText', () => {
  test('returns exactly the requested length', () => {
    expect(fillerText(0)).toBe('');
    expect(fillerText(1)).toBe('T');
    expect(fillerText(4000)).toHaveLength(4000);
    expect(fillerText(4_500_000)).toHaveLength(4_500_000);
  });

  test('repeats the pangram block', () => {
    const block = fillerText(86);
    expect(block).toStartWith('The quick brown fox jumps over the lazy dog.');
    expect(block.endsWith('liquor jugs. ')).toBe(true);
    expect(fillerText(172)).toBe(block + block);
  });
});

describe('parseSizes', () => {
  test('parses comma-separated sizes', () => {
    expect(parseSizes('4000,1000000,4500000')).toEqual([4000, 1000000, 4500000]);
    expect(parseSizes(' 4000 , 100 ')).toEqual([4000, 100]);
  });

  test('rejects empty and invalid sizes', () => {
    expect(() => parseSizes('')).toThrow();
    expect(() => parseSizes('0')).toThrow();
    expect(() => parseSizes('-5')).toThrow();
    expect(() => parseSizes('1.5')).toThrow();
    expect(() => parseSizes('abc')).toThrow();
    expect(() => parseSizes('4000,')).toThrow();
  });
});

describe('buildBody', () => {
  test('builds a streaming probe request with usage', () => {
    const body = buildBody('some/model', 'SYS', 20);
    expect(body.model).toBe('some/model');
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.messages).toHaveLength(2);
    expect(body.messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(body.messages[1].role).toBe('user');
    expect(body.messages[1].content.endsWith('Reply with exactly: OK')).toBe(true);
    expect(body.messages[1].content).toHaveLength(20 + '\n\nReply with exactly: OK'.length);
  });
});

describe('probe', () => {
  test('reports prompt_tokens from a streamed usage chunk', async () => {
    const body = new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"O"}}]}\n\n'));
        controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"K"}}],"usage":{"prompt_tokens":123}}\n\n'));
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    const api = async () => new Response(body, { status: 200 });
    const result = await probe(api, 'm', 'SYS', 10);
    expect(result.ok).toBe(true);
    expect(result.prompt_tokens).toBe(123);
    expect(result.reply).toBe('OK');
  });

  test('keeps the server rejection reason', async () => {
    const api = async () => { throw Object.assign(new Error('request failed'), { code: 'context_length_exceeded', said: 'largest context window holds 1048576 tokens' }); };
    const result = await probe(api, 'm', 'SYS', 10);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('context_length_exceeded');
    expect(result.error).toContain('1048576');
  });
});

