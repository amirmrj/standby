// Parse Workers AI text-generation output into tool calls. Accepts the documented shapes in
// @cloudflare/workers-types (legacy {name, arguments} and OpenAI-style {function:{name, arguments}}),
// an OpenAI "choices" envelope, and a tool call written into the text (some small models do this).
// Free text is never forwarded to the visitor.

export function parseModelOutput(res) {
  if (!res || typeof res !== 'object') return { calls: [], text: typeof res === 'string' ? res : '' };
  let raw = res.tool_calls ?? res.choices?.[0]?.message?.tool_calls ?? res.result?.tool_calls ?? [];
  const text = String(res.response ?? res.choices?.[0]?.message?.content ?? '');
  const calls = [];
  for (const c of Array.isArray(raw) ? raw : []) {
    const name = c?.function?.name ?? c?.name;
    const args = c?.function?.arguments ?? c?.arguments ?? c?.parameters ?? {};
    if (typeof name === 'string') calls.push({ id: typeof c.id === 'string' ? c.id.slice(0, 64) : undefined, name, arguments: args });
  }
  if (!calls.length && text) calls.push(...extractFromText(text));
  return { calls, text, usage: res.usage };
}

function extractFromText(text) {
  const out = [];
  const blocks = [...text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)].map((m) => m[1]);
  if (!blocks.length) {
    const t = text.trim().replace(/^```(?:json)?|```$/g, '').trim();
    if (t.startsWith('{') || t.startsWith('[')) blocks.push(t);
  }
  for (const b of blocks) {
    try {
      const v = JSON.parse(b);
      for (const c of Array.isArray(v) ? v : [v]) {
        const name = c?.name ?? c?.function?.name;
        if (typeof name === 'string') out.push({ name, arguments: c.arguments ?? c.parameters ?? c.function?.arguments ?? {} });
      }
    } catch { /* not a tool call */ }
  }
  return out.slice(0, 3);
}

/** For models that reject structured tool history: the same history as plain turns. */
export function flattenHistory(messages) {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.tool_calls?.length) {
      return { role: 'assistant', content: m.tool_calls.map((c) => `<tool_call>${JSON.stringify({ name: c.function.name, arguments: safeJson(c.function.arguments) })}</tool_call>`).join('\n') };
    }
    if (m.role === 'tool') return { role: 'user', content: `Tool result for ${m.name}: ${m.content}` };
    return { role: m.role, content: m.content };
  });
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return {}; }
}
