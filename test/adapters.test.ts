import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { codexAdapter, codexCallInput, codexToolFailure } from '../src/session-adapters.js';
import { extractLessons } from '../src/brain/extract.js';
import { turnsFromMessages } from '../src/brain/transcript.js';

const ROLLOUT = fileURLToPath(new URL('./fixtures/codex/rollout-2026-11-20T10-00-00-abc.jsonl', import.meta.url));

test('codexToolFailure reads both output shapes', () => {
  assert.match(codexToolFailure('{"output":"boom","metadata":{"exit_code":2}}') ?? '', /boom/);
  assert.equal(codexToolFailure('{"output":"fine","metadata":{"exit_code":0}}'), null);
  assert.match(codexToolFailure('Exit code: 1\nOutput:\nFAIL x') ?? '', /FAIL x/);
  assert.equal(codexToolFailure('Exit code: 0\nOutput:\nok'), null);
  assert.match(codexToolFailure('apply_patch verification failed: no such hunk') ?? '', /verification failed/);
  assert.equal(codexToolFailure('Success. Updated the following files'), null);
});

test('codexCallInput extracts the command', () => {
  assert.equal(codexCallInput('shell', '{"command":["bash","-lc","npm test"]}'), 'npm test');
  assert.equal(codexCallInput('shell', '{"command":["ls","-la"]}'), 'ls -la');
  assert.equal(codexCallInput('apply_patch', '*** Begin Patch\n*** Update File: a.ts'), 'apply_patch *** Begin Patch');
});

test('codex rollout: failed calls become tool/tool_error, successful output never appears', async () => {
  const payload = await codexAdapter.parse({ path: ROLLOUT, mtimeMs: 0 });
  assert.ok(payload);
  assert.equal(payload.session_key, 'codex:0f3a1111-2222-3333-4444-555555555555');
  const roles = payload.messages.map((m) => m.role);
  assert.deepEqual(roles, ['user', 'tool', 'tool_error', 'tool', 'tool_error', 'assistant']);
  assert.ok(!JSON.stringify(payload).includes('SECRET PACKAGE BODY'));
  assert.equal(payload.messages[1]?.content, 'npm run build');
  assert.equal(payload.messages[2]?.tool_name, 'shell');

  const lessons = extractLessons(turnsFromMessages(payload.messages), 'my-repo');
  const ts = lessons.find((l) => l.error_type === 'error TS2305');
  assert.ok(ts, 'TS error lesson');
  assert.equal(ts.attempted, 'shell: npm run build');
  assert.equal(ts.status, 'resolved');
});

test('WATCHTOWER_CAPTURE_TOOL_ERRORS=0 keeps Codex conversation only', async () => {
  process.env.WATCHTOWER_CAPTURE_TOOL_ERRORS = '0';
  try {
    const payload = await codexAdapter.parse({ path: ROLLOUT, mtimeMs: 0 });
    assert.deepEqual(payload?.messages.map((m) => m.role), ['user', 'assistant']);
  } finally {
    delete process.env.WATCHTOWER_CAPTURE_TOOL_ERRORS;
  }
});
