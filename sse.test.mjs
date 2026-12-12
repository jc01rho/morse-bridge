import { expect, test } from 'bun:test';
import { readChatStream } from './sse.mjs';

const enc = new TextEncoder();
async function* chunks(...parts) {
  for (const p of parts) yield enc.encode(p);
}
const ev = (delta, extra = {}) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, ...extra }] })}`;

test('joins content deltas across chunk boundaries', async () => {
  const text = `${ev({ content: 'Hel' })}\n\n${ev({ content: 'lo' })}\n\ndata: [DONE]\n\n`;
  const r = await readChatStream(chunks(text.slice(0, 20), text.slice(20)));
  expect(r.content).toBe('Hello');
  expect(r.calls).toEqual([]);
});

test('accepts CRLF separators', async () => {
  const r = await readChatStream(chunks(`${ev({ content: 'a' })}\r\n\r\n${ev({ content: 'b' })}\r\n\r\n`));
  expect(r.content).toBe('ab');
});

test('parses an event left in the buffer without a closing blank line', async () => {
  const r = await readChatStream(chunks(`${ev({ content: 'x' })}\n\n${ev({ content: 'y' })}`));
  expect(r.content).toBe('xy');
});

test('assembles tool calls from fragments by index and reports finish_reason', async () => {
  const r = await readChatStream(chunks(
    `${ev({ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '{"loc' } }] })}\n\n`,
    `${ev({ tool_calls: [{ index: 0, function: { arguments: 'ation":"x"}' } }] })}\n\n`,
    `${ev({}, { finish_reason: 'tool_calls' })}\n\n`,
  ));
  expect(r.calls).toEqual([{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"location":"x"}' } }]);
  expect(r.finish).toBe('tool_calls');
});

test('throws on a malformed event instead of dropping it', async () => {
  await expect(readChatStream(chunks('data: {not json\n\n'))).rejects.toThrow('malformed stream event');
});

test('throws on an error event instead of returning an empty answer', async () => {
  await expect(readChatStream(chunks('data: {"error":{"message":"boom"}}\n\n'))).rejects.toThrow('stream error');
});
