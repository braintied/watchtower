import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractLessons, filesIn } from '../src/brain/extract.js';
import { parseRawContent, turnsFromMessages } from '../src/brain/transcript.js';
import { spoolToPayloads, type SpoolLine } from '../src/cli/terminal.js';
import { dedupeLessons, formatLesson, renderBrief, similar, type RecalledLesson } from '../src/brain/brief.js';
import { renderDigest, type Digest } from '../src/brain/digest.js';
import { normalizeFiles } from '../src/brain/service.js';

const line = (cmd: string, exit: number, ts: string): SpoolLine => ({ ts, shell: 'zsh', session: 's', term: 'ghostty', cwd: '/r', cmd, exit, ms: 1 });

test('terminal: fail, other commands, same command passes => those commands are the fix', () => {
  const [p] = spoolToPayloads(
    [
      line('npm run build', 2, '2026-11-20T10:00:00Z'),
      line('npm install zod@4', 0, '2026-11-20T10:01:00Z'),
      line('rm -rf dist', 0, '2026-11-20T10:02:00Z'),
      line('npm run build', 0, '2026-11-20T10:03:00Z'),
    ],
    () => 'app',
  );
  const [err] = extractLessons(turnsFromMessages(p!.messages), 'app').filter((l) => l.kind === 'error');
  assert.equal(err?.status, 'resolved');
  assert.equal(err?.resolution, '`npm run build` passed after: `npm install zod@4`, `rm -rf dist`');
  assert.ok((err?.confidence ?? 0) >= 0.7, 'command evidence raises confidence');
});

test('terminal: retry with nothing in between is flagged flaky; failing again is not a fix', () => {
  const [flaky] = spoolToPayloads([line('npm test', 1, '2026-11-20T10:00:00Z'), line('npm test', 0, '2026-11-20T10:01:00Z')], () => 'app');
  assert.match(extractLessons(turnsFromMessages(flaky!.messages), 'app')[0]?.resolution ?? '', /retry \(likely flaky\)/);
  const [stuck] = spoolToPayloads([line('npm test', 1, '2026-11-20T10:00:00Z'), line('npm i', 0, '2026-11-20T10:01:00Z'), line('npm test', 1, '2026-11-20T10:02:00Z')], () => 'app');
  assert.equal(extractLessons(turnsFromMessages(stuck!.messages), 'app').find((l) => l.kind === 'error')?.status, 'open');
});

test('agent tool calls: a failed call that later succeeds is resolved by the steps in between', () => {
  const raw = ['[tool:Bash] npm test', '[tool_error:Bash] FAIL test/a.test.ts', '[tool:Bash] npm i -D vitest@3', '[tool:Bash] npm test', '[assistant] Done.'].join('\n');
  const err = extractLessons(parseRawContent(raw), 'app').find((l) => l.kind === 'error');
  assert.equal(err?.resolution, '`npm test` passed after: `npm i -D vitest@3`');
});

test('signatures are equal across projects; fingerprints are not', () => {
  const raw = "[tool_error:Bash] Error: Cannot find module 'zod'\n    at /a/b.js:1:1";
  const [a] = extractLessons(parseRawContent(raw), 'one');
  const [b] = extractLessons(parseRawContent(raw.replace('/a/b.js', '/x/y/z.js')), 'two');
  assert.equal(a?.signature, b?.signature);
  assert.notEqual(a?.fingerprint, b?.fingerprint);
});

test('files: tails of real paths, not versions', () => {
  assert.deepEqual(filesIn('at /Users/me/repo/tests/auth.spec.ts:42 and src/index.ts, zod 4.1.2, v1.2.3'), ['tests/auth.spec.ts', 'src/index.ts']);
  const err = extractLessons(parseRawContent('[tool_error:Bash] TypeError: x\n    at /r/src/lib/db.ts:3:1'), 'p')[0];
  assert.deepEqual(err?.files, ['lib/db.ts']);
  assert.deepEqual(normalizeFiles(['src/lib/db.ts', './README.md', 'a\\b\\c.ts']), ['lib/db.ts', 'README.md', 'b/c.ts']);
});

const L = (p: Partial<RecalledLesson>): RecalledLesson => ({ id: Math.random().toString(), project_slug: 'r', kind: 'dead_end', title: 't', error_type: null, attempted: null, resolution: null, status: 'open', regressed: false, confidence: 0.6, session_count: 1, first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', origin: 'extractor', score: 1, ...p });

test('near-duplicates collapse; different lessons stay', () => {
  assert.ok(similar('Raising the timeout did not work.', 'raising the timeout does not work either') >= 0.7);
  assert.ok(similar('Raising the timeout did not work.', 'Mocking the clock did not work.') < 0.7);
  const out = dedupeLessons([L({ title: 'Raising the timeout did not work.' }), L({ title: 'Raising the timeout does not work either.' }), L({ title: 'Mocking the clock did not work.' })]);
  assert.equal(out.length, 2);
});

test('brief says where a lesson comes from and why it matters now', () => {
  const tc = formatLesson(L({ kind: 'error', title: "Error: Cannot find module 'zod'", scope: 'toolchain', project_count: 4, project_slug: 'other', status: 'resolved', resolution: 'pin zod' }));
  assert.match(tc, /seen in 4\+ projects, e\.g\. other/);
  const fm = formatLesson(L({ kind: 'error', title: 'TypeError: x', files: ['lib/db.ts'], file_match: true }));
  assert.match(fm, /about lib\/db\.ts, which you are changing/);
  assert.doesNotMatch(renderBrief([L({ title: 'x happened again' })], [], { project: 'r' }), /which you are changing/);
});

test('digest renders the week', () => {
  const d: Digest = {
    days: 7, project: null, sessions: 12, by_source: { claude_code: 8, codex: 3, terminal: 1 }, by_project: { app: 9, web: 3 },
    solved: [{ title: 'TypeError: boom', resolution: 'pin zod', project: 'app', hours_to_fix: 0.5 }],
    new_errors: [{ title: 'ECONNREFUSED <ip>', project: 'web', sessions: 1 }],
    regressions: [{ title: 'TimeoutError', project: 'app', previous_fix: 'mock flags' }],
    struggles: [{ title: 'FAIL e2e', project: 'web', sessions: 4, since: '2026-11-22T00:00:00Z' }],
    median_hours_to_fix: 3, turns: { code: 40, idea: 3, planning: 2 },
    ideas: [{ text: 'What if lessons could vote?', at: '2026-11-25T10:00:00Z', source: 'claude_ai', project: null }],
    plans: [], toolchain: [{ title: "Cannot find module 'zod'", projects: 4 }],
  };
  const md = renderDigest(d);
  for (const s of ['**12 sessions**: claude_code 8', 'Projects: app 9', '### Solved', 'after 30 min: pin zod', '### Came back after a fix', '### Still a struggle', '4 sessions since 2026-11-22', '### Ideas you had', 'What if lessons could vote?', '### Across your toolchain', 'Median time from first error to fix: 3 h']) {
    assert.ok(md.includes(s), `missing: ${s}\n${md}`);
  }
  assert.match(renderDigest({ ...d, sessions: 0, turns: {} }), /Nothing captured/);
});

test('a bare file name and its fuller path are one file', () => {
  assert.deepEqual(filesIn('auth.spec.ts failed', 'at /r/tests/auth.spec.ts:1'), ['tests/auth.spec.ts']);
});

test('toolchain lessons get at most a quarter of a recall page (minimum 2)', async () => {
  const { capToolchain } = await import('../src/brain/brief.js');
  const rows = [...Array.from({ length: 20 }, (_, i) => ({ id: `t${i}`, scope: 'toolchain' })), { id: 'p1', scope: 'project' }, { id: 'p2', scope: 'project' }];
  const out = capToolchain(rows, 12);
  assert.deepEqual(out.map((r) => r.id), ['t0', 't1', 't2', 'p1', 'p2']);
  assert.equal(capToolchain(rows, 4).filter((r) => r.scope === 'toolchain').length, 2);
  assert.equal(capToolchain([{ id: 'p', scope: 'project' }], 12).length, 1);
});
