import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatHookOutput, normalizeHookInput } from '../src/cli/hook.js';
import { failureKey, failureNote, failureMode } from '../src/brain/failure.js';
import { extractLessons } from '../src/brain/extract.js';
import { parseRawContent } from '../src/brain/transcript.js';

test('hook input from different harnesses normalizes to one shape', () => {
  const claude = normalizeHookInput({ session_id: 's1', cwd: '/r', hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'npm test' }, error: 'Exit code 1\nFAIL a.test.ts', model: 'claude-opus-5-5' });
  assert.deepEqual([claude.session_id, claude.cwd, claude.tool, claude.tool_input, claude.error?.startsWith('Exit code 1'), claude.model], ['s1', '/r', 'Bash', 'npm test', true, 'claude-opus-5-5']);
  const gemini = normalizeHookInput({ sessionId: 'g1', workspaceRoot: '/w', toolName: 'run_shell_command', tool_input: { command: 'make' }, tool_response: { exit_code: 2, stderr: 'make: *** No rule to make target' } });
  assert.deepEqual([gemini.session_id, gemini.cwd, gemini.error], ['g1', '/w', 'make: *** No rule to make target']);
  const ok = normalizeHookInput({ tool_response: { exit_code: 0, stdout: 'fine' } });
  assert.equal(ok.error, null, 'a successful tool result is not an error');
  const cursor = normalizeHookInput({ conversation_id: 'c1', workspace_roots: ['/cw'], prompt: 'fix the login test please' });
  assert.deepEqual([cursor.session_id, cursor.cwd, cursor.prompt], ['c1', '/cw', 'fix the login test please']);
  const model = normalizeHookInput({ model: { id: 'gpt-5.5' } });
  assert.equal(model.model, 'gpt-5.5');
});

test('output: Claude-style JSON by default, plain text on request, nothing when empty', () => {
  assert.equal(formatHookOutput('tool-failure', '', 'claude'), '');
  assert.deepEqual(JSON.parse(formatHookOutput('tool-failure', 'note', 'claude')), { hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'note' } });
  assert.equal(formatHookOutput('prompt', 'note', 'text'), 'note\n');
});

test('a live failure gets the same key the extractor gave its earlier occurrences', () => {
  const error = 'TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.\n    at /x/tests/auth.spec.ts:40:1';
  const live = failureKey('app', error)!;
  const [lesson] = extractLessons(parseRawContent(`[tool_error:Bash] TimeoutError: page.waitForSelector: Timeout 30000ms exceeded.\n    at /y/tests/auth.spec.ts:42:7`), 'app');
  assert.equal(live.fingerprint, lesson?.fingerprint);
  assert.equal(live.signature, lesson?.signature);
  assert.equal(failureKey('app', 'ok'), null);
});

test('failure notes are history, not orders; observe is the default mode', () => {
  const note = failureNote({ id: 'abcdef12-0000-4000-8000-000000000000', project_slug: 'other', kind: 'error', title: 'x', attempted: 'raise the timeout', resolution: '`npm test` passed after: `npm run mock`', status: 'resolved', session_count: 3 }, true);
  assert.equal(note, 'Watchtower: this error was seen in 3 past sessions in other. What worked then: `npm test` passed after: `npm run mock`. Tried without success: raise the timeout. [wt:abcdef12] (history; check it against the current code)');
  assert.doesNotMatch(note, /\b(?:MUST|Do not|NEVER|IMPORTANT)\b/);
  assert.equal(failureMode({}), 'observe');
  assert.equal(failureMode({ WATCHTOWER_FAILURE_RECALL: 'inform' }), 'inform');
});
