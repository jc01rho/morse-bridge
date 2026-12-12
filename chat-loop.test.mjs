import { expect, test } from 'bun:test';
import { mkdtempSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDumper, runChat, toolOutputText } from './chat-loop.mjs';

const call = (id, name, args = '{}') => ({ id, type: 'function', function: { name, arguments: args } });
const reply = (over = {}) => ({ content: '', calls: [], finish: 'stop', funding: 'included', ...over });

function scripted(replies) {
  const seen = [];
  const send = async (n, messages) => {
    seen.push({ n, roles: messages.map((m) => m.role) });
    return replies[n - 1];
  };
  return { send, seen };
}

test('returns the final answer and feeds tool results into the next request', async () => {
  const { send, seen } = scripted([reply({ calls: [call('c1', 'get_weather')], finish: 'tool_calls' }), reply({ content: 'sunny' })]);
  const ran = [];
  const messages = [{ role: 'user', content: 'hi' }];
  const answer = await runChat({ messages, send, runTool: async (c) => (ran.push(c.id), 'it is 3C') });
  expect(answer).toBe('sunny');
  expect(ran).toEqual(['c1']);
  expect(seen[1].roles).toEqual(['user', 'assistant', 'tool']);
  expect(messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'it is 3C' });
});

test('answers every tool call of one reply with its own tool message', async () => {
  const { send } = scripted([reply({ calls: [call('a', 'x'), call('b', 'y')] }), reply({ content: 'done' })]);
  const messages = [];
  await runChat({ messages, send, runTool: async (c) => `out-${c.id}` });
  expect(messages.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content])).toEqual([['a', 'out-a'], ['b', 'out-b']]);
});

test('does not run tools on the last allowed request', async () => {
  const { send } = scripted([reply({ calls: [call('c1', 'x')] }), reply({ calls: [call('c2', 'x')] })]);
  const ran = [];
  await expect(runChat({ messages: [], send, runTool: async (c) => (ran.push(c.id), 'ok'), maxRequests: 2 }))
    .rejects.toThrow('still asked for tools');
  expect(ran).toEqual(['c1']);
});

test('fails on an empty final reply', async () => {
  const { send } = scripted([reply({ content: '', finish: 'length' })]);
  await expect(runChat({ messages: [], send, runTool: async () => '' })).rejects.toThrow('empty reply (finish_reason=length)');
});

test('turns non-string tool output into a string', async () => {
  expect(toolOutputText('text')).toBe('text');
  expect(toolOutputText({ a: 1 })).toBe('{"a":1}');
  expect(toolOutputText(undefined)).toBe('""');
  const { send } = scripted([reply({ calls: [call('c1', 'x')] }), reply({ content: 'ok' })]);
  const messages = [];
  await runChat({ messages, send, runTool: async () => ({ n: 2 }) });
  expect(messages.find((m) => m.role === 'tool').content).toBe('{"n":2}');
});

test('writes request dumps with owner-only permissions and does nothing without a directory', () => {
  makeDumper(undefined)(1, '{}');
  const dir = join(mkdtempSync(join(tmpdir(), 'mb-dump-')), 'nested');
  makeDumper(dir)(2, '{"a":1}');
  expect(readFileSync(join(dir, 'req-2.json'), 'utf8')).toBe('{"a":1}');
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, 'req-2.json')).mode & 0o777).toBe(0o600);
});
