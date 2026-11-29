import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeErrorMessage, errorType, fingerprintError } from '../src/brain/fingerprint.js';
import { parseRawContent } from '../src/brain/transcript.js';
import { extractLessons } from '../src/brain/extract.js';

test('normalize strips run-specific values but keeps identity', () => {
  const a = normalizeErrorMessage('TimeoutError: waited 5000ms at /Users/a/repo/tests/auth.spec.ts:42:7');
  const b = normalizeErrorMessage('TimeoutError: waited 30000ms at /home/ci/work/tests/auth.spec.ts:118:3');
  assert.equal(a, b);
  assert.match(a, /auth\.spec\.ts/);
  assert.notEqual(
    normalizeErrorMessage("Error: Cannot find module 'zod'"),
    normalizeErrorMessage("Error: Cannot find module 'hono'"),
  );
  assert.equal(
    normalizeErrorMessage('request 3f2b1c9e-1d2c-4b5a-9e8f-0a1b2c3d4e5f failed at 2026-11-20T10:00:00Z'),
    normalizeErrorMessage('request 00000000-1111-2222-3333-444444444444 failed at 2025-01-01T00:00:01Z'),
  );
});

test('errorType recognises common shapes', () => {
  assert.equal(errorType('TypeError: x is not a function'), 'TypeError');
  assert.equal(errorType('error TS2345: Argument of type'), 'error TS2345');
  assert.equal(errorType('npm ERR! code ERESOLVE'), 'npm ERR!');
  assert.equal(errorType('just prose'), null);
});

test('fingerprints are project scoped', () => {
  const n = normalizeErrorMessage('TypeError: boom');
  assert.notEqual(fingerprintError('a', n, 'TypeError'), fingerprintError('b', n, 'TypeError'));
});

const RAW = [
  '[user] Fix the flaky login test',
  '[assistant] I will raise the timeout in the test config.',
  '[tool:Bash] npx playwright test auth.spec.ts --timeout 30000',
  '[tool_error:Bash] Exit code 1',
  'TimeoutError: page.waitForSelector: Timeout 30000ms exceeded.',
  '    at /Users/me/repo/tests/auth.spec.ts:42:7',
  '[assistant] Raising the timeout did not work. The test still fails the same way.',
  '[tool:Bash] npx playwright test auth.spec.ts',
  '[tool_error:Bash] TimeoutError: page.waitForSelector: Timeout 5000ms exceeded.',
  '    at /Users/me/repo/tests/auth.spec.ts:42:9',
  '[assistant] The root cause was that the login form renders after a feature-flag fetch, so I mocked the flag endpoint. All 12 tests pass now.',
  '[user] Don\'t touch the global playwright config again, keep changes in the spec.',
].join('\n');

test('extracts error with attempt and resolution, plus dead end, fix, correction', () => {
  const lessons = extractLessons(parseRawContent(RAW), 'my-repo');
  const err = lessons.find((l) => l.kind === 'error');
  assert.ok(err, 'error lesson');
  assert.equal(err.error_type, 'TimeoutError');
  assert.match(err.title, /auth\.spec\.ts|waitForSelector/);
  assert.match(err.attempted ?? '', /timeout 30000/);
  assert.equal(err.status, 'resolved');
  assert.match(err.resolution ?? '', /root cause/);
  assert.ok(err.confidence > 0.6, 'seen twice raises confidence');
  assert.ok(lessons.some((l) => l.kind === 'dead_end'));
  assert.ok(lessons.some((l) => l.kind === 'fix'));
  assert.ok(lessons.some((l) => l.kind === 'correction' && /playwright config/.test(l.title)));
  assert.equal(lessons.filter((l) => l.kind === 'error').length, 1, 'two timeouts group into one');
});

test('prose about errors in assistant text is not an error lesson', () => {
  const lessons = extractLessons(parseRawContent('[assistant] An Error: thrown here would be caught by the boundary.'), 'x');
  assert.equal(lessons.filter((l) => l.kind === 'error').length, 0);
});

test('unresolved error stays open', () => {
  const lessons = extractLessons(parseRawContent('[tool_error:Bash] ECONNREFUSED 127.0.0.1:5432\n[assistant] Postgres is not running here.'), 'x');
  const err = lessons.find((l) => l.kind === 'error');
  assert.equal(err?.status, 'open');
});

test('common dead-end phrasings are caught, plain progress is not', () => {
  const caught = [
    'Retrying with a longer timeout failed: TimeoutError at auth.spec.ts:42',
    'Tried pinning zod to 3.x, made no difference.',
    'Clearing the cache had no effect on the build.',
    'That approach failed because the mock is hoisted.',
  ];
  for (const s of caught) {
    const l = extractLessons(parseRawContent(`[assistant] ${s}`), 'x');
    assert.ok(l.some((x) => x.kind === 'dead_end'), s);
  }
  const quiet = ['Running the tests now.', 'Adding a failing test first, then the fix.', 'The build passes.'];
  for (const s of quiet) {
    const l = extractLessons(parseRawContent(`[assistant] ${s}`), 'x');
    assert.equal(l.filter((x) => x.kind === 'dead_end').length, 0, s);
  }
});

test('relative paths keep the file name and lose the directory', () => {
  assert.equal(normalizeErrorMessage('src/index.ts(3,10): error TS2305: x'), 'index.ts: error TS2305: x');
  assert.equal(normalizeErrorMessage('lib/a/b.rs:4:5: error'), normalizeErrorMessage('other/b.rs:9:1: error'));
  assert.match(normalizeErrorMessage('read and/or write failed'), /and\/or/);
  assert.match(normalizeErrorMessage('ENOENT: open /tmp/build/cache'), /<path>/);
});

test('errorType finds codes after a location prefix', () => {
  assert.equal(errorType("src/index.ts(3,10): error TS2305: Module 'zod'"), 'error TS2305');
  assert.equal(errorType('src/main.rs:4:5: error[E0308]: mismatched types'), 'error[E0308]');
  assert.equal(errorType('app.py:3: TypeError: unsupported operand'), 'TypeError');
});
