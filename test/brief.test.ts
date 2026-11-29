import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderBrief, ago, dedupeLessons, formatLesson, type RecalledLesson } from '../src/brain/brief.js';
import { toTsQuery } from '../src/brain/query.js';
import { sharedTerms } from '../src/brain/service.js';
import { capTranscript } from '../src/webhook/session.js';
import { parseRawContent } from '../src/brain/transcript.js';

const now = new Date('2026-11-29T12:00:00Z');
function lesson(p: Partial<RecalledLesson>): RecalledLesson {
  return {
    id: 'x', project_slug: 'repo', kind: 'error', title: 'TypeError: boom', error_type: 'TypeError', attempted: null,
    resolution: null, status: 'open', regressed: false, confidence: 0.6, session_count: 1,
    first_seen_at: '2026-11-20T00:00:00Z', last_seen_at: '2026-11-27T12:00:00Z', origin: 'extractor', score: 1, ...p,
  };
}

test('empty recall renders nothing, so the hook prints nothing', () => {
  assert.equal(renderBrief([], [], { project: 'repo' }), '');
});

test('brief puts human instructions first and labels status', () => {
  const md = renderBrief(
    [
      lesson({ id: 'a', title: 'TimeoutError', status: 'resolved', resolution: 'mock the flag', session_count: 3 }),
      lesson({ id: 'b', kind: 'correction', title: 'Never edit the global config' }),
      lesson({ id: 'c', title: 'ECONNREFUSED <ip>', regressed: true, resolution: 'start postgres' }),
    ],
    [],
    { project: 'repo', now },
  );
  assert.ok(md.indexOf('Instructions from the human') < md.indexOf('Errors and attempts'));
  assert.match(md, /`TimeoutError` was solved \(3 sessions, last 2d ago\)\. What worked: mock the flag/);
  assert.match(md, /`ECONNREFUSED <ip>` came back after an earlier fix/);
  assert.match(md, /can be stale/);
});

test('brief respects its character budget by dropping whole lines', () => {
  const many = Array.from({ length: 200 }, (_, i) => lesson({ id: String(i), title: `Error: failure number ${i} `.repeat(5) }));
  const md = renderBrief(many, [], { project: 'repo', maxChars: 2000, now });
  assert.ok(md.length <= 2000, `length ${md.length}`);
  assert.ok(!md.includes('…\n…'));
  // Never above Claude Code's 10,000-character hook cap, whatever is asked.
  assert.ok(renderBrief(many, [], { project: 'repo', maxChars: 50_000, now }).length < 10_000);
});

test('a fix that repeats an error resolution is shown once', () => {
  const out = dedupeLessons([
    lesson({ id: 'e', resolution: 'The root cause was X.' }),
    lesson({ id: 'f', kind: 'fix', title: 'The root cause was X.' }),
    lesson({ id: 'g', kind: 'fix', title: 'Something else entirely.' }),
  ]);
  assert.deepEqual(out.map((l) => l.id), ['e', 'g']);
});

test('ago', () => {
  assert.equal(ago('2026-11-29T11:59:40Z', now), 'just now');
  assert.equal(ago('2026-11-29T11:30:00Z', now), '30m ago');
  assert.equal(ago('2026-11-29T11:00:00Z', now), '1h ago');
  assert.equal(ago('2026-11-27T12:00:00Z', now), '2d ago');
});

test('toTsQuery is an OR of safe terms', () => {
  assert.equal(toTsQuery('Fix the flaky login test on CI'), 'fix | flaky | login | test');
  assert.equal(toTsQuery("'; DROP TABLE lessons; --"), 'drop | table | lessons');
  assert.equal(toTsQuery('a b'), null);
  assert.equal(toTsQuery(null), null);
  const q = toTsQuery('TimeoutError ERR_MODULE_NOT_FOUND auth.spec.ts');
  assert.match(q ?? '', /^[a-z0-9_ |]+$/);
  assert.match(q ?? '', /timeouterror/);
  assert.match(q ?? '', /err_module_not_found/);
});

test('sharedTerms gates per-prompt recall', () => {
  assert.equal(sharedTerms('why does the login test time out', 'TimeoutError in login.spec waiting for test fixture'), 2);
  assert.equal(sharedTerms('add a dark mode toggle', 'TimeoutError in login.spec'), 0);
});

test('capTranscript keeps the start and the end', () => {
  const turns = Array.from({ length: 4000 }, (_, i) => `[assistant] turn ${i} ${'x'.repeat(20)}`).join('\n');
  const capped = capTranscript(turns, 50_000);
  assert.ok(capped.length <= 50_000);
  assert.match(capped, /^\[assistant\] turn 0 /);
  assert.match(capped, /turn 3999 x+$/);
  assert.match(capped, /middle of transcript omitted/);
  // Still parses into whole turns.
  assert.ok(parseRawContent(capped).every((t) => t.role === 'assistant'));
  assert.equal(capTranscript('short'), 'short');
});

test('lessons say when they apply; the last session is a few lines', async () => {
  const { appliesWhen, formatLastSession } = await import('../src/brain/brief.js');
  assert.equal(appliesWhen({ kind: 'error', files: ['lib/db.ts'], attempted: null }), ' Applies when working on lib/db.ts.');
  assert.equal(appliesWhen({ kind: 'error', files: ['lib/db.ts'], attempted: null, file_match: true }), '', 'already flagged as being changed');
  assert.equal(appliesWhen({ kind: 'error', files: [], attempted: 'Bash: npm run build --silent' }), ' Applies when running `npm run`.');
  assert.equal(appliesWhen({ kind: 'correction', files: ['a.ts'], attempted: null }), '');
  const lines = formatLastSession({ session_key: 'k', source: 'codex', when: '2026-11-28T12:00:00Z', goal: 'Fix the flaky login test', files: ['tests/auth.spec.ts'], solved: ['TimeoutError'], open: ['FAIL e2e'] }, new Date('2026-11-29T12:00:00Z'));
  assert.deepEqual(lines, ['- codex, 24h ago: Fix the flaky login test', '- Files: tests/auth.spec.ts', '- Solved then: `TimeoutError`', '- Still open then: `FAIL e2e`']);
  assert.ok(lines.join('\n').length < 400);
  const md = renderBrief([], [], { project: 'r', lastSession: { session_key: 'k', source: 'codex', when: '2026-11-28T12:00:00Z', goal: 'x goal', files: [], solved: [], open: [] } });
  assert.match(md, /### Last session on this project\n- codex, .*: x goal/);
});

test('no doubled punctuation when a fix already ends a sentence', () => {
  const line = formatLesson(lesson({ status: 'resolved', resolution: 'I mocked /api/flags.', attempted: 'npm test;' }));
  assert.doesNotMatch(line, /\.\.|;\./);
  assert.match(line, /What worked: I mocked \/api\/flags\. Tried without success: npm test\./);
});
