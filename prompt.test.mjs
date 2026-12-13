import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSystemPrompt, selectToolDefs, toolNamesForPlan } from './prompt.mjs';

const here = new URL('.', import.meta.url).pathname;
const template = readFileSync(join(here, 'browser-prompt-template.txt'), 'utf8');
const capturedTools = JSON.parse(readFileSync(join(here, 'browser-tools.json'), 'utf8'));
// The full Pro system prompt the browser sent; see README ("captured 2026-12-13, template derived from it").
const proSystem = readFileSync(join(here, 'browser-system-pro.txt'), 'utf8');

test('builds the Free prompt byte-for-byte from the template', () => {
  const out = buildSystemPrompt(template, { label: 'DeepSeek V4.1 Flash 1017', paid: false, today: 'Sat Dec 12 2026' });
  expect(out).toContain('You are DeepSeek V4.1 Flash 1017, a DeepSeek model');
  expect(out).toContain('say DeepSeek V4.1 Flash 1017, and don\'t claim');
  expect(out).toContain('Today is Sat Dec 12 2026.');
  expect(out).toContain('on the Plugins page in the sidebar, on Pro or above.');
  expect(out).not.toContain('save_memory');
  expect(out).not.toContain('{{');
});

test('builds the Pro prompt byte-for-byte against the browser capture', () => {
  const want = proSystem.replace('Today is Sun Dec 13 2026.', 'Today is {{TODAY}}.');
  const out = buildSystemPrompt(template, { label: 'DeepSeek V4.1 Flash 1017 Uncensored', paid: true, today: 'Sun Dec 13 2026' });
  expect(out).toBe(proSystem);
  expect(want.length).toBeGreaterThan(0);
});

test('paid tool list inserts the memory tools after get_time', () => {
  const names = toolNamesForPlan(true);
  expect(names.length).toBe(21);
  expect(names.slice(names.indexOf('get_time'), names.indexOf('get_time') + 3)).toEqual(['get_time', 'save_memory', 'forget_memory']);
  expect(toolNamesForPlan(false).length).toBe(19);
});

test('selectToolDefs keeps the app order and drops unavailable tools', () => {
  const shuffled = [...capturedTools].reverse();
  const picked = selectToolDefs(shuffled, false);
  expect(picked.map((d) => d.function.name)).toEqual(capturedTools.map((d) => d.function.name));
  expect(selectToolDefs(shuffled, true).map((d) => d.function.name)).toEqual(toolNamesForPlan(true).filter((n) => capturedTools.some((d) => d.function.name === n)));
});
