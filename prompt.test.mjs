import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSystemPrompt, selectToolDefs, usableLabel } from './prompt.mjs';
import { findModelLabel, isPaidPlan, modelLabelOrFallback, planKindOf } from './plan.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const template = readFileSync(join(here, 'browser-prompt-template.txt'), 'utf8');
// Browser captures (2026-12-12 Free, 2026-12-13 Pro uncensored) used as the byte-for-byte fixtures.
const freeSystem = readFileSync(join(here, 'browser-system.txt'), 'utf8');
const proSystem = readFileSync(join(here, 'browser-system-pro.txt'), 'utf8');
const freeTools = JSON.parse(readFileSync(join(here, 'browser-tools.json'), 'utf8'));

const PAID_NAMES = [
  'web_search', 'read_page', 'find_products', 'show_products', 'ask_choices',
  'search_wikipedia', 'read_wikipedia', 'get_weather', 'convert_currency', 'get_crypto_price',
  'search_papers', 'generate_image', 'run_python', 'search_chats', 'get_time',
  'save_memory', 'forget_memory',
  'show_widget', 'publish_page', 'edit_page', 'load_skill',
];
const paidDefs = PAID_NAMES.map((name) => ({ type: 'function', function: { name, description: `d-${name}`, parameters: { type: 'object' } } }));

test('builds the Free prompt byte-for-byte from the template', () => {
  const out = buildSystemPrompt(template, { label: 'DeepSeek V4.1 Flash 1017', paid: false, today: 'Sat Dec 12 2026' });
  expect(out).toBe(freeSystem.replace('{{TODAY}}', 'Sat Dec 12 2026'));
});

test('builds the Pro prompt byte-for-byte against the browser capture', () => {
  const out = buildSystemPrompt(template, { label: 'DeepSeek V4.1 Flash 1017 Uncensored', paid: true, today: 'Sun Dec 13 2026' });
  expect(out).toBe(proSystem);
});

test('selectToolDefs keeps the app order on a shuffled registry', () => {
  const shuffled = [...freeTools].reverse();
  expect(selectToolDefs(shuffled, false).map((d) => d.function.name)).toEqual(freeTools.map((d) => d.function.name));
  expect(selectToolDefs(shuffled, false)).toEqual(freeTools);
});

test('selectToolDefs returns the literal paid order including the memory tools', () => {
  const shuffled = [...paidDefs].reverse();
  const picked = selectToolDefs(shuffled, true);
  expect(picked.map((d) => d.function.name)).toEqual(PAID_NAMES);
  expect(picked).toEqual(paidDefs);
});

test('selectToolDefs throws naming the missing tools instead of dropping them', () => {
  const partial = freeTools.filter((d) => d.function.name !== 'get_weather');
  expect(() => selectToolDefs(partial, false)).toThrow('bundle is missing tool definitions: get_weather');
  expect(() => selectToolDefs(partial, true)).toThrow('get_weather, save_memory, forget_memory');
});

test('planKindOf fails closed on a missing, malformed or unknown plan', () => {
  expect(planKindOf({ plan: { kind: 'pro' } })).toBe('pro');
  expect(planKindOf({ plan: { kind: 'free' } })).toBe('free');
  expect(planKindOf({ plan: { kind: 'max' } })).toBe('max');
  for (const bad of [{}, { plan: {} }, { plan: { kind: '' } }, { plan: { kind: 7 } }, null, undefined,
    { plan: { kind: 'Free' } }, { plan: { kind: 'PRO' } }, { plan: { kind: ' pro' } }, { plan: { kind: 'pro ' } },
    { plan: { kind: 'enterprise' } }, { plan: { kind: 'trial' } }]) {
    expect(() => planKindOf(bad)).toThrow('unknown plan kind');
  }
  expect(isPaidPlan('free')).toBe(false);
  expect(isPaidPlan('pro')).toBe(true);
  expect(isPaidPlan('max')).toBe(true);
  expect(isPaidPlan('Free')).toBe(false);
  expect(isPaidPlan('enterprise')).toBe(false);
});

test('findModelLabel prefers an exact id, then a unique suffix', () => {
  const data = [
    { id: 'x/deepseek-v4.1-flash-1017-uncensored', label: 'Wrong Provider Thing' },
    { id: 'deepseek/deepseek-v4.1-flash-1017-abliterated', label: 'DeepSeek V4.1 Flash 1017 Uncensored' },
    { id: 'deepseek/deepseek-v4.1-flash-1017', label: 'DeepSeek V4.1 Flash 1017' },
  ];
  expect(findModelLabel(data, 'deepseek-v4.1-flash-1017')).toBe('DeepSeek V4.1 Flash 1017');
  // suffix "deepseek-v4.1-flash-1017-uncensored" matches the wrong-provider entry too -> ambiguous -> undefined
  expect(findModelLabel(data, 'deepseek-v4.1-flash-1017-uncensored')).toBeUndefined();
  const unique = data.filter((m) => m.id !== 'x/deepseek-v4.1-flash-1017-uncensored');
  expect(findModelLabel(unique, 'deepseek-v4.1-flash-1017-uncensored')).toBe('DeepSeek V4.1 Flash 1017 Uncensored');
  expect(findModelLabel(data, 'no-such-model')).toBeUndefined();
  expect(findModelLabel(null, 'x')).toBeUndefined();
  expect(findModelLabel([{ id: 3, label: 'Bad' }, { id: 'a/b', label: '' }], 'b')).toBeUndefined();
  expect(modelLabelOrFallback(data, 'no-such-model')).toBe('no-such-model');
});

test('usableLabel falls back on empty, oversized, multi-line or placeholder-like labels', () => {
  expect(usableLabel('DeepSeek V4.1 Flash 1017', 'id')).toBe('DeepSeek V4.1 Flash 1017');
  expect(usableLabel('  Padded  ', 'id')).toBe('Padded');
  expect(usableLabel('', 'id')).toBe('id');
  expect(usableLabel('   ', 'id')).toBe('id');
  expect(usableLabel('x'.repeat(81), 'id')).toBe('id');
  expect(usableLabel('two\nlines', 'id')).toBe('id');
  expect(usableLabel('evil {{TODAY}}', 'id')).toBe('id');
  expect(usableLabel(undefined, 'id')).toBe('id');
});

test('buildSystemPrompt is single-pass: a label with placeholders is not rescanned', () => {
  const out = buildSystemPrompt('{{MODEL}}|{{TODAY}}', { label: '{{TODAY}}', paid: false, today: 'Mon' });
  expect(out).toBe('{{TODAY}}|Mon');
});
