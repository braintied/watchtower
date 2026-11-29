import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLogs, parseTraces } from '../src/otel/otlp.js';
import { isRedacted, lastModel, sessionKey, toMessages } from '../src/otel/genai.js';

const kv = (o: Record<string, unknown>) =>
  Object.entries(o).map(([key, v]) => ({
    key,
    value: typeof v === 'boolean' ? { boolValue: v } : typeof v === 'number' ? { intValue: String(v) } : Array.isArray(v) ? { arrayValue: { values: v.map((x) => ({ stringValue: String(x) })) } } : { stringValue: String(v) },
  }));

const logs = (service: string, records: Array<Record<string, unknown>>, body?: string) => ({
  resourceLogs: [{ resource: { attributes: kv({ 'service.name': service }) }, scopeLogs: [{ logRecords: records.map((a, i) => ({ timeUnixNano: String(1_795_000_000_000_000_000 + i * 1e9), body: body !== undefined ? { stringValue: body } : undefined, attributes: kv(a) })) }] }],
});

test('Claude Code log events become messages; identity attributes never leave', () => {
  const recs = parseLogs(
    logs('claude-code', [
      { 'event.name': 'user_prompt', 'session.id': 's1', prompt: 'fix the flaky login test', 'user.email': 'someone@example.com', 'organization.id': 'org', 'workspace.host_paths': ['/home/u/Shop-App'] },
      { 'event.name': 'api_request', 'session.id': 's1', model: 'some-model', cost_usd: 0.01 },
      { 'event.name': 'tool_result', 'session.id': 's1', tool_name: 'Bash', success: 'false', tool_input: '{"command":"npm test"}', error: 'Error: Cannot find module zod' },
      { 'event.name': 'tool_result', 'session.id': 's1', tool_name: 'Read', success: 'true' },
      { 'event.name': 'user_prompt', 'session.id': 's1', prompt: '<REDACTED>' },
    ]),
  );
  const ms = recs.flatMap((r) => toMessages(r));
  assert.deepEqual(
    ms.map((m) => [m.role, m.content, m.tool_name]),
    [
      ['user', 'fix the flaky login test', null],
      ['meta', '', null],
      ['tool', '{"command":"npm test"}', 'Bash'],
      ['tool_error', 'Error: Cannot find module zod', 'Bash'],
    ],
  );
  assert.ok(ms.every((m) => m.session_key === 'claude:s1' && m.source === 'claude_code'));
  assert.equal(ms[0]!.project_slug, 'shop-app');
  assert.equal(lastModel(ms), 'some-model');
  assert.doesNotMatch(JSON.stringify(ms), /someone@example\.com|"org"/);
});

test('Codex events (prefixed names, conversation.id, model on every event)', () => {
  const recs = parseLogs(
    logs('codex_cli_rs', [
      { 'event.name': 'codex.user_prompt', 'conversation.id': 'c9', model: 'gpt-x', prompt: '[REDACTED]', 'user.email': 'a@b.c' },
      { 'event.name': 'codex.tool_result', 'conversation.id': 'c9', model: 'gpt-x', tool_name: 'shell', arguments: '{"command":["npm","run","build"]}', success: 'false', output: 'TypeError: x is not a function' },
      { 'event.name': 'codex.agent_response', 'conversation.id': 'c9', model: 'gpt-x', response: 'Fixed the import.' },
    ]),
  );
  const ms = recs.flatMap((r) => toMessages(r, { project: 'api' }));
  assert.deepEqual(ms.map((m) => m.role), ['tool', 'tool_error', 'assistant']);
  assert.ok(ms.every((m) => m.session_key === 'codex:c9' && m.source === 'codex' && m.project_slug === 'api' && m.model === 'gpt-x'));
});

test('a watchtower.project resource attribute wins; no session id means nothing', () => {
  const body = logs('claude-code', [{ 'event.name': 'user_prompt', 'session.id': 's2', prompt: 'hello there' }]);
  body.resourceLogs[0]!.resource.attributes.push(...kv({ 'watchtower.project': 'Mono' }));
  assert.equal(parseLogs(body).flatMap((r) => toMessages(r))[0]!.project_slug, 'Mono');
  assert.deepEqual(parseLogs(logs('claude-code', [{ 'event.name': 'user_prompt', prompt: 'x' }])).flatMap((r) => toMessages(r)), []);
});

test('spans: Claude Code tool.execution failures; GenAI execute_tool only when enabled', () => {
  const traces = {
    resourceSpans: [
      {
        resource: { attributes: kv({ 'service.name': 'claude-code' }) },
        scopeSpans: [
          {
            spans: [
              { name: 'claude_code.tool', startTimeUnixNano: '1795000000000000000', endTimeUnixNano: '1795000001000000000', attributes: kv({ 'session.id': 's3', tool_name: 'Bash', full_command: 'npm run build' }) },
              { name: 'claude_code.tool.execution', startTimeUnixNano: '1795000000000000000', attributes: kv({ 'session.id': 's3', success: false, error: 'exit 1: Error: boom' }), status: { code: 2 } },
              { name: 'execute_tool grep', startTimeUnixNano: '1795000002000000000', attributes: kv({ 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'grep', 'gen_ai.conversation.id': 'g1', 'error.type': 'ToolError' }), status: { code: 'STATUS_CODE_ERROR', message: 'grep: bad pattern' } },
            ],
          },
        ],
      },
    ],
  };
  const recs = parseTraces(traces);
  assert.equal(recs[0]!.duration_ms, 1000);
  assert.deepEqual(recs.flatMap((r) => toMessages(r)).map((m) => [m.role, m.content]), [
    ['tool', 'npm run build'],
    ['tool_error', 'exit 1: Error: boom'],
  ]);
  const g = recs.flatMap((r) => toMessages(r, { genai: true })).filter((m) => m.tool_name === 'grep');
  assert.deepEqual(g.map((m) => [m.role, m.content, m.session_key]), [['tool_error', 'grep: bad pattern', 'claude:g1']]);
});

test('helpers', () => {
  for (const r of ['[REDACTED]', '<REDACTED>', ' redacted ', null]) assert.equal(isRedacted(r), true);
  assert.equal(isRedacted('a real prompt'), false);
  assert.equal(sessionKey('claude_code', 'x'), 'claude:x');
  assert.equal(sessionKey('gemini', 'x'), 'gemini:x');
  assert.deepEqual(parseLogs({ nonsense: true }), []);
  assert.deepEqual(parseLogs(null), []);
});
