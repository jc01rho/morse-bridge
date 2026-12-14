import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function toolOutputText(output) {
  return typeof output === 'string' ? output : JSON.stringify(output ?? '');
}

export function makeDumper(dir) {
  if (!dir) return () => {};
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return (n, json) => writeFileSync(join(dir, `req-${n}.json`), json, { mode: 0o600 });
}

// Sends requests until the model answers without tool calls. The last allowed request must be
// the final answer: its tool calls are not run because there would be no request to use them.
export async function runChat({ messages, send, runTool, maxRequests = 8, log = () => {}, onDelta }) {
  for (let n = 1; n <= maxRequests; n++) {
    const r = await send(n, messages, onDelta);
    log(`[request ${n}] funding=${r.funding} finish=${r.finish ?? '-'} tool_calls=${r.calls.map((c) => c.function.name).join(',') || '-'}`);
    if (r.calls.length === 0) {
      if (!r.content) throw new Error(`empty reply (finish_reason=${r.finish ?? 'none'})`);
      return r.content;
    }
    if (n === maxRequests) throw new Error(`request ${n} still asked for tools; stopping without running them`);
    messages.push({ role: 'assistant', content: r.content || null, tool_calls: r.calls });
    for (const call of r.calls) {
      const output = toolOutputText(await runTool(call));
      log(`[tool ${call.function.name}] ${call.function.arguments.slice(0, 80)} -> ${output.slice(0, 120).replace(/\n/g, ' ')}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: output });
    }
  }
}
