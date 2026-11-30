import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGateway, captured, parseUpstreams, type GatewayMessage, type GatewayRequestRecord } from '../src/gateway/app.js';
import { inject, looksFailed, readRequest, readResponse, readStream, shapeOf } from '../src/gateway/protocols.js';

const anthropicReq = {
  model: 'claude-x',
  system: 'You are a coding agent.',
  messages: [
    { role: 'user', content: 'Fix the build please' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm run build' } }, { type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: 'a.ts' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: 'Error: Cannot find module zod' }, { type: 'tool_result', tool_use_id: 'tu2', content: 'SECRET FILE CONTENTS' }] },
  ],
};

test('shapes and request views across the four APIs', () => {
  assert.equal(shapeOf('anthropic', '/v1/messages'), 'anthropic');
  assert.equal(shapeOf('openai', '/v1/chat/completions'), 'openai');
  assert.equal(shapeOf('openai', '/v1/responses'), 'responses');
  assert.equal(shapeOf('gemini', '/v1beta/models/gemini-x:streamGenerateContent'), 'gemini');
  assert.equal(shapeOf('openai', '/v1/embeddings'), 'other');
  const a = readRequest('anthropic', anthropicReq);
  assert.equal(a.first_user, 'Fix the build please');
  assert.deepEqual(a.tool_events.map((e) => [e.tool, e.ok, e.error]), [['Bash', false, 'Error: Cannot find module zod'], ['Read', true, null]]);
  assert.equal(a.tool_events[0]!.input, '{"command":"npm run build"}');
  const o = readRequest('openai', { model: 'gpt-x', messages: [{ role: 'user', content: 'go' }, { role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'shell', arguments: '{"cmd":"pytest"}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'FAILED tests/a.py\nexit code 1' }] });
  assert.deepEqual(o.tool_events.map((e) => [e.tool, e.ok]), [['shell', false]]);
  const r = readRequest('responses', { model: 'gpt-y', input: [{ role: 'user', content: 'go' }, { type: 'function_call', call_id: 'f1', name: 'exec', arguments: '{}' }, { type: 'function_call_output', call_id: 'f1', output: 'ok' }] });
  assert.deepEqual(r.tool_events.map((e) => e.ok), [true]);
  const g = readRequest('gemini', { contents: [{ role: 'user', parts: [{ text: 'go' }] }, { role: 'model', parts: [{ functionCall: { name: 'run', args: { c: 'make' } } }] }, { role: 'user', parts: [{ functionResponse: { name: 'run', response: { error: 'make: *** [all] Error 2' } } }] }] }, 'gemini-x');
  assert.equal(g.model, 'gemini-x');
  assert.deepEqual(g.tool_events.map((e) => [e.tool, e.ok]), [['run', false]]);
  assert.equal(looksFailed('all good'), false);
  assert.equal(looksFailed('TypeError: x is not a function'), true);
});

test('injection is labelled and appended after the client system text', () => {
  const a = inject('anthropic', anthropicReq, 'Lesson one.') as { system: Array<{ text: string }> };
  assert.equal(a.system[0]!.text, 'You are a coding agent.');
  assert.match(a.system[1]!.text, /^<watchtower-memory source="Watchtower gateway">\nLesson one\.\n<\/watchtower-memory>$/);
  const o = inject('openai', { messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }] }, 'L') as { messages: Array<{ role: string; content: string }> };
  assert.deepEqual(o.messages.map((m) => m.role), ['system', 'system', 'user']);
  assert.match((inject('responses', { instructions: 'be brief', input: 'x' }, 'L') as { instructions: string }).instructions, /^be brief\n\n<watchtower-memory/);
  assert.equal(((inject('gemini', { contents: [] }, 'L') as { systemInstruction: { parts: unknown[] } }).systemInstruction.parts.length), 1);
  assert.equal(inject('other', {}, 'L'), null);
  assert.equal(inject('anthropic', anthropicReq, '   '), null);
});

test('responses and streams: usage and tool calls', () => {
  assert.deepEqual(readResponse('anthropic', { usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] }), { input_tokens: 10, output_tokens: 5, tool_calls: [{ tool: 'Bash', input: '{"command":"ls"}' }] });
  const sse = [
    'event: message_start', `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 42 } } })}`, '',
    `data: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', name: 'Bash' } })}`,
    `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":"echo ' } })}`,
    `data: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'CANARY"}' } })}`,
    `data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 7 } })}`,
  ].join('\n');
  assert.deepEqual(readStream('anthropic', sse), { input_tokens: 42, output_tokens: 7, tool_calls: [{ tool: 'Bash', input: '{"command":"echo CANARY"}' }] });
  const osse = [`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'shell', arguments: '{"a":' } }] } }] })}`, `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] })}`, `data: ${JSON.stringify({ usage: { prompt_tokens: 3, completion_tokens: 4 } })}`, 'data: [DONE]'].join('\n');
  assert.deepEqual(readStream('openai', osse), { input_tokens: 3, output_tokens: 4, tool_calls: [{ tool: 'shell', input: '{"a":1}' }] });
});

test('capture modes: errors keeps only failures; successful output never; full adds what was typed', () => {
  const v = readRequest('anthropic', anthropicReq);
  const base = { session_key: 's', source: 'gateway' as const, project_slug: null, model: null, at: 't' };
  assert.deepEqual(captured(v, 'errors', base).map((m) => [m.role, m.tool_name, m.dedupe_key]), [['tool', 'Bash', 't:tu1'], ['tool_error', 'Bash', 'e:tu1']]);
  assert.deepEqual(captured(v, 'off', base), []);
  const full = captured(v, 'full', base);
  assert.deepEqual(full.map((m) => m.role), ['tool', 'tool_error', 'tool', 'user']);
  assert.doesNotMatch(JSON.stringify(full), /SECRET FILE CONTENTS/);
});

test('upstream config: fixed map, protocol per entry, never Braintied', () => {
  const u = parseUpstreams('local=openai:http://127.0.0.1:8000,anth=anthropic:https://api.anthropic.com/');
  assert.deepEqual(u.get('local'), { name: 'local', protocol: 'openai', url: 'http://127.0.0.1:8000' });
  assert.throws(() => parseUpstreams('x=ftp:ftp://a'), /bad/);
  assert.throws(() => parseUpstreams('x=openai:https://ora-watchtower.fly.dev'), /Braintied/);
});

test('the proxy: forwards the client key, strips Watchtower headers, injects on request, records, passes streams through byte for byte', async () => {
  const seen: Array<{ url: string; headers: Headers; body: string }> = [];
  const records: Array<{ m: GatewayMessage[]; r: GatewayRequestRecord }> = [];
  const sse = `data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 9 } } })}\n\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Bash' } })}\n\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"echo canary-123"}' } })}\n\n`;
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: new Headers(init.headers), body: init.body === null || init.body === undefined ? '' : Buffer.from(init.body as Uint8Array).toString() });
    const stream = JSON.parse(seen.at(-1)!.body || '{}').stream === true;
    return stream ? new Response(sse, { headers: { 'content-type': 'text/event-stream' } }) : Response.json({ usage: { input_tokens: 5, output_tokens: 2 }, content: [] }, { headers: { 'x-upstream': 'yes' } });
  }) as unknown as typeof fetch;
  const gw = createGateway({
    upstreams: parseUpstreams('anthropic=anthropic:https://api.anthropic.com'),
    capture: 'errors',
    inject: 'off',
    bench: true,
    brief: async () => '## Watchtower brief\n- zod 4 broke the build before; pin it.',
    record: async (m, r) => void records.push({ m, r }),
    fetch: fakeFetch,
  });
  const res = await gw.request('/anthropic/v1/messages', { method: 'POST', headers: { 'x-api-key': 'sk-client-key', 'x-watchtower-token': 'wt-secret', 'x-watchtower-inject': 'on', 'x-watchtower-session': 'abc', 'x-watchtower-source': 'kulti_meet', 'content-type': 'application/json' }, body: JSON.stringify(anthropicReq) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-upstream'), 'yes');
  assert.ok(Number(res.headers.get('x-watchtower-injected')) > 0);
  assert.equal(seen[0]!.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen[0]!.headers.get('x-api-key'), 'sk-client-key');
  assert.equal(seen[0]!.headers.get('x-watchtower-token'), null);
  assert.match(seen[0]!.body, /<watchtower-memory[^>]*>\\n## Watchtower brief/);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(records[0]!.r.session_key, 'kulti_meet:abc');
  assert.equal(records[0]!.r.tool_errors, 1);
  assert.deepEqual(records[0]!.m.map((m) => m.role), ['tool', 'tool_error']);
  // Streaming, with a canary in a tool call.
  const res2 = await gw.request('/anthropic/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-watchtower-bench-canary': 'canary-123', 'x-watchtower-bench-run': 'run1' }, body: JSON.stringify({ ...anthropicReq, stream: true }) });
  assert.equal(await res2.text(), sse);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(records[1]!.r.canary_hit, true);
  assert.equal(records[1]!.r.bench_run, 'run1');
  assert.equal(records[1]!.r.input_tokens, 9);
  assert.equal(records[1]!.r.injected_chars, 0, 'no injection unless asked');
  // Unknown upstreams and path tricks.
  assert.equal((await gw.request('/evil/v1/messages', { method: 'POST', body: '{}' })).status, 404);
  assert.equal((await gw.request('/anthropic/v1/../../x', { method: 'POST', body: '{}' })).status === 400 || seen.every((s) => s.url.startsWith('https://api.anthropic.com/')), true);
});
