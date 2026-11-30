/**
 * The gateway's view of each model API: what to read from a request, how
 * to add Watchtower's block to it, and what to read from a response.
 *
 * Four request shapes cover the field in late 2026:
 *  - anthropic   POST /v1/messages              (system, messages[].content blocks)
 *  - openai      POST /v1/chat/completions      (messages with role system|developer|tool)
 *  - responses   POST /v1/responses             (instructions, input items)
 *  - gemini      POST /v1beta/models/M:generateContent (systemInstruction, contents)
 * OpenAI-compatible servers (DeepSeek, Ollama, vLLM, OpenRouter, LM Studio)
 * use the openai shape. Anything else passes through untouched.
 *
 * Pure. Never throws on odd input: an unparseable body is passed through.
 */

export type Protocol = 'anthropic' | 'openai' | 'gemini';
export type Shape = 'anthropic' | 'openai' | 'responses' | 'gemini' | 'other';

export interface ToolEvent {
  /** The tool call's id, for de-duplication across turns. */
  id: string;
  tool: string;
  input: string;
  ok: boolean;
  /** The result text, only kept for failures. */
  error: string | null;
}

export interface RequestView {
  shape: Shape;
  model: string | null;
  stream: boolean;
  /** The first user message, for a session id when the client sends none. */
  first_user: string | null;
  /** The latest user message (full capture only). */
  last_user: string | null;
  tool_events: ToolEvent[];
}

export function shapeOf(protocol: Protocol, path: string): Shape {
  if (protocol === 'anthropic' && /\/messages$/.test(path)) return 'anthropic';
  if (protocol === 'openai' && /\/chat\/completions$/.test(path)) return 'openai';
  if (protocol === 'openai' && /\/responses$/.test(path)) return 'responses';
  if (protocol === 'gemini' && /:(?:stream)?[Gg]enerateContent$/.test(path)) return 'gemini';
  return 'other';
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Text of a content value: a string, or blocks with text. */
function text(v: unknown): string {
  if (typeof v === 'string') return v;
  return arr(v)
    .map((b) => (isObj(b) ? (str(b.text) ?? (b.type === 'tool_result' ? text(b.content) : '') ?? '') : typeof b === 'string' ? b : ''))
    .filter((t) => t !== '')
    .join('\n');
}

/** What the person typed: text blocks only, not tool results. */
function userText(content: unknown): string {
  if (typeof content === 'string') return content;
  return arr(content)
    .filter((b): b is Obj => isObj(b) && b.type === 'text')
    .map((b) => str(b.text) ?? '')
    .join('\n');
}

const j = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? {}));

export function readRequest(shape: Shape, body: unknown, pathModel: string | null = null): RequestView {
  const b = isObj(body) ? body : {};
  const view: RequestView = { shape, model: str(b.model) ?? pathModel, stream: b.stream === true, first_user: null, last_user: null, tool_events: [] };
  if (shape === 'anthropic') {
    const uses = new Map<string, { tool: string; input: string }>();
    const msgs = arr(b.messages).filter(isObj);
    for (const m of msgs) {
      for (const blk of arr(m.content).filter(isObj)) {
        if (blk.type === 'tool_use' && typeof blk.id === 'string') uses.set(blk.id, { tool: str(blk.name) ?? 'tool', input: j(blk.input) });
        if (blk.type === 'tool_result' && typeof blk.tool_use_id === 'string') {
          const u = uses.get(blk.tool_use_id);
          const ok = blk.is_error !== true;
          view.tool_events.push({ id: blk.tool_use_id, tool: u?.tool ?? 'tool', input: u?.input ?? '', ok, error: ok ? null : text(blk.content) });
        }
      }
    }
    const users = msgs.filter((m) => m.role === 'user').map((m) => userText(m.content)).filter((t) => t.trim() !== '');
    view.first_user = users[0] ?? null;
    view.last_user = users[users.length - 1] ?? null;
  } else if (shape === 'openai') {
    const msgs = arr(b.messages).filter(isObj);
    const calls = new Map<string, { tool: string; input: string }>();
    for (const m of msgs) {
      for (const c of arr(m.tool_calls).filter(isObj)) {
        const f = isObj(c.function) ? c.function : {};
        if (typeof c.id === 'string') calls.set(c.id, { tool: str(f.name) ?? 'tool', input: str(f.arguments) ?? '' });
      }
      if (m.role === 'tool' && typeof m.tool_call_id === 'string') {
        const out = text(m.content);
        const c = calls.get(m.tool_call_id);
        // Chat Completions has no error flag: treat explicit failure text as an error.
        const ok = !looksFailed(out);
        view.tool_events.push({ id: m.tool_call_id, tool: c?.tool ?? 'tool', input: c?.input ?? '', ok, error: ok ? null : out });
      }
    }
    const users = msgs.filter((m) => m.role === 'user').map((m) => text(m.content)).filter((t) => t.trim() !== '');
    view.first_user = users[0] ?? null;
    view.last_user = users[users.length - 1] ?? null;
  } else if (shape === 'responses') {
    const items = typeof b.input === 'string' ? [{ role: 'user', content: b.input }] : arr(b.input).filter(isObj);
    const calls = new Map<string, { tool: string; input: string }>();
    for (const it of items) {
      if (it.type === 'function_call' && typeof it.call_id === 'string') calls.set(it.call_id, { tool: str(it.name) ?? 'tool', input: str(it.arguments) ?? '' });
      if (it.type === 'function_call_output' && typeof it.call_id === 'string') {
        const out = text(it.output);
        const c = calls.get(it.call_id);
        const ok = !looksFailed(out);
        view.tool_events.push({ id: it.call_id, tool: c?.tool ?? 'tool', input: c?.input ?? '', ok, error: ok ? null : out });
      }
    }
    const users = items.filter((m) => m.role === 'user').map((m) => text(m.content)).filter((t) => t.trim() !== '');
    view.first_user = users[0] ?? null;
    view.last_user = users[users.length - 1] ?? null;
  } else if (shape === 'gemini') {
    const contents = arr(b.contents).filter(isObj);
    let n = 0;
    const calls: Array<{ tool: string; input: string }> = [];
    for (const c of contents) {
      for (const p of arr(c.parts).filter(isObj)) {
        if (isObj(p.functionCall)) calls.push({ tool: str(p.functionCall.name) ?? 'tool', input: j(p.functionCall.args) });
        if (isObj(p.functionResponse)) {
          const resp = p.functionResponse.response;
          const err = isObj(resp) && resp.error !== undefined ? j(resp.error) : null;
          const call = calls.find((x) => x.tool === str((p.functionResponse as Obj).name)) ?? calls[calls.length - 1];
          view.tool_events.push({ id: `${str((p.functionResponse as Obj).name) ?? 'fn'}#${n++}`, tool: call?.tool ?? 'tool', input: call?.input ?? '', ok: err === null, error: err });
        }
      }
    }
    const users = contents.filter((c) => c.role === 'user').map((c) => text(arr(c.parts))).filter((t) => t.trim() !== '');
    view.first_user = users[0] ?? null;
    view.last_user = users[users.length - 1] ?? null;
  }
  return view;
}

/** For APIs without an error flag: does a tool's output say it failed? */
export function looksFailed(out: string): boolean {
  const head = out.slice(0, 2000);
  return /\b(?:exit code|exited with|exit status)\s*[:=]?\s*[1-9]\d*\b/i.test(head) || /^(?:error|fatal|traceback)\b/im.test(head) || /\b\w*(?:Error|Exception):\s/.test(head);
}

/** The block Watchtower adds. Labelled, so a person reading the request can tell. */
export function wrapBlock(brief: string): string {
  return `<watchtower-memory source="Watchtower gateway">\n${brief.trim()}\n</watchtower-memory>`;
}

/** Add the block to the request's system prompt. Returns the new body, or null if the shape has nowhere to put it. */
export function inject(shape: Shape, body: unknown, brief: string): unknown | null {
  if (!isObj(body) || brief.trim() === '') return null;
  const block = wrapBlock(brief);
  if (shape === 'anthropic') {
    const sys = body.system;
    const blocks = typeof sys === 'string' ? [{ type: 'text', text: sys }] : arr(sys);
    // Appended after the client's own system text, so a cached prefix stays cached.
    return { ...body, system: [...blocks, { type: 'text', text: block }] };
  }
  if (shape === 'openai') {
    const msgs = arr(body.messages);
    const firstNonSystem = msgs.findIndex((m) => !isObj(m) || (m.role !== 'system' && m.role !== 'developer'));
    const at = firstNonSystem === -1 ? msgs.length : firstNonSystem;
    return { ...body, messages: [...msgs.slice(0, at), { role: 'system', content: block }, ...msgs.slice(at)] };
  }
  if (shape === 'responses') {
    const ins = str(body.instructions);
    return { ...body, instructions: ins === null || ins === '' ? block : `${ins}\n\n${block}` };
  }
  if (shape === 'gemini') {
    const si = isObj(body.systemInstruction) ? body.systemInstruction : { parts: [] };
    return { ...body, systemInstruction: { ...si, parts: [...arr(si.parts), { text: block }] } };
  }
  return null;
}

export interface ResponseView {
  input_tokens: number | null;
  output_tokens: number | null;
  /** Tool calls the model asked for: name and input. */
  tool_calls: Array<{ tool: string; input: string }>;
}

/** Read a non-streamed JSON response. */
export function readResponse(shape: Shape, body: unknown): ResponseView {
  const b = isObj(body) ? body : {};
  const v: ResponseView = { input_tokens: null, output_tokens: null, tool_calls: [] };
  const u = isObj(b.usage) ? b.usage : isObj(b.usageMetadata) ? b.usageMetadata : {};
  const num = (x: unknown) => (typeof x === 'number' ? x : null);
  v.input_tokens = num(u.input_tokens) ?? num(u.prompt_tokens) ?? num(u.promptTokenCount);
  v.output_tokens = num(u.output_tokens) ?? num(u.completion_tokens) ?? num(u.candidatesTokenCount);
  if (shape === 'anthropic') for (const c of arr(b.content).filter(isObj)) if (c.type === 'tool_use') v.tool_calls.push({ tool: str(c.name) ?? 'tool', input: j(c.input) });
  if (shape === 'openai') for (const ch of arr(b.choices).filter(isObj)) for (const c of arr(isObj(ch.message) ? ch.message.tool_calls : []).filter(isObj)) v.tool_calls.push({ tool: str(isObj(c.function) ? c.function.name : null) ?? 'tool', input: str(isObj(c.function) ? c.function.arguments : null) ?? '' });
  if (shape === 'responses') for (const it of arr(b.output).filter(isObj)) if (it.type === 'function_call') v.tool_calls.push({ tool: str(it.name) ?? 'tool', input: str(it.arguments) ?? '' });
  if (shape === 'gemini') for (const cand of arr(b.candidates).filter(isObj)) for (const p of arr(isObj(cand.content) ? cand.content.parts : []).filter(isObj)) if (isObj(p.functionCall)) v.tool_calls.push({ tool: str(p.functionCall.name) ?? 'tool', input: j(p.functionCall.args) });
  return v;
}

/**
 * Read a streamed (SSE) response, from the raw text. Collects usage and
 * tool calls; tool inputs that arrive as JSON deltas are concatenated.
 */
export function readStream(shape: Shape, sse: string): ResponseView {
  const v: ResponseView = { input_tokens: null, output_tokens: null, tool_calls: [] };
  const pending = new Map<number | string, { tool: string; input: string }>();
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '' || data === '[DONE]') continue;
    let e: Obj;
    try {
      e = JSON.parse(data) as Obj;
    } catch {
      continue;
    }
    if (shape === 'anthropic') {
      if (e.type === 'message_start' && isObj(e.message) && isObj(e.message.usage)) v.input_tokens = (e.message.usage.input_tokens as number) ?? null;
      if (e.type === 'message_delta' && isObj(e.usage)) v.output_tokens = (e.usage.output_tokens as number) ?? v.output_tokens;
      if (e.type === 'content_block_start' && isObj(e.content_block) && e.content_block.type === 'tool_use') pending.set(e.index as number, { tool: str(e.content_block.name) ?? 'tool', input: '' });
      if (e.type === 'content_block_delta' && isObj(e.delta) && e.delta.type === 'input_json_delta') {
        const p = pending.get(e.index as number);
        if (p !== undefined) p.input += str(e.delta.partial_json) ?? '';
      }
    } else if (shape === 'openai') {
      if (isObj(e.usage)) {
        v.input_tokens = (e.usage.prompt_tokens as number) ?? v.input_tokens;
        v.output_tokens = (e.usage.completion_tokens as number) ?? v.output_tokens;
      }
      for (const ch of arr(e.choices).filter(isObj)) {
        for (const tc of arr(isObj(ch.delta) ? ch.delta.tool_calls : []).filter(isObj)) {
          const key = (tc.index as number) ?? 0;
          const f = isObj(tc.function) ? tc.function : {};
          const p = pending.get(key) ?? { tool: '', input: '' };
          if (typeof f.name === 'string') p.tool = f.name;
          if (typeof f.arguments === 'string') p.input += f.arguments;
          pending.set(key, p);
        }
      }
    } else if (shape === 'responses') {
      if (e.type === 'response.completed' && isObj(e.response)) {
        const r = readResponse('responses', e.response);
        v.input_tokens = r.input_tokens;
        v.output_tokens = r.output_tokens;
        v.tool_calls.push(...r.tool_calls);
      }
    } else if (shape === 'gemini') {
      const r = readResponse('gemini', e);
      v.input_tokens = r.input_tokens ?? v.input_tokens;
      v.output_tokens = r.output_tokens ?? v.output_tokens;
      v.tool_calls.push(...r.tool_calls);
    }
  }
  for (const p of pending.values()) if (p.tool !== '') v.tool_calls.push(p);
  return v;
}
