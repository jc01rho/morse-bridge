export async function readChatStream(body, { onDelta } = {}) {
  const dec = new TextDecoder();
  let buf = '';
  let content = '';
  let finish;
  const calls = [];
  let usage = null;

  const handle = (event) => {
    for (const line of event.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let json;
      try {
        json = JSON.parse(data);
      } catch {
        throw new Error(`malformed stream event: ${data.slice(0, 120)}`);
      }
      if (json.error) throw new Error(`stream error: ${JSON.stringify(json.error).slice(0, 300)}`);
      if (json.usage) usage = json.usage;
      const choice = json.choices?.[0];
      if (choice?.finish_reason) finish = choice.finish_reason;
      const delta = choice?.delta;
      if (!delta) continue;
      if (delta.content) {
        content += delta.content;
        onDelta?.(delta.content);
      }
      for (const tc of delta.tool_calls ?? []) {
        const call = (calls[tc.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
      }
    }
  };

  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    for (let m = /\r?\n\r?\n/.exec(buf); m; m = /\r?\n\r?\n/.exec(buf)) {
      handle(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
    }
  }
  buf += dec.decode();
  if (buf.trim()) handle(buf);
  return { content, calls: calls.filter(Boolean), finish, usage };
}
