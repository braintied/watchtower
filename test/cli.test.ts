import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isRealFailure, readSpool, spoolToPayloads, trimSpool, type SpoolLine } from '../src/cli/terminal.js';
import { parseArgs, parseSince } from '../src/cli/index.js';
import { buildTurnRows, turnPolicy } from '../src/brain/turns.js';
import { parseRawContent } from '../src/brain/transcript.js';
import { extractLessons } from '../src/brain/extract.js';
import { turnsFromMessages } from '../src/brain/transcript.js';
import { mergeRulesBlock, promotable, renderRules, RULES_END } from '../src/brain/rules.js';
import type { RecalledLesson } from '../src/brain/brief.js';

const line = (p: Partial<SpoolLine>): SpoolLine => ({ ts: '2026-11-20T10:00:00.000Z', shell: 'zsh', session: 'h-1-1', term: 'ghostty', cwd: '/r/app', cmd: 'ls', exit: 0, ms: 1, ...p });

test('benign non-zero exits are not failures', () => {
  assert.equal(isRealFailure(line({ cmd: 'npm test', exit: 1 })), true);
  assert.equal(isRealFailure(line({ cmd: 'grep foo bar.txt', exit: 1 })), false);
  assert.equal(isRealFailure(line({ cmd: 'sudo grep x', exit: 1 })), false);
  assert.equal(isRealFailure(line({ cmd: 'npm run dev', exit: 130 })), false, 'Ctrl-C');
  assert.equal(isRealFailure(line({ cmd: 'git diff --quiet', exit: 1 })), false);
});

test('spool groups by shell session, day and project; failures become lessons', () => {
  const lines = [
    line({ cmd: 'npm run build', exit: 2, ts: '2026-11-20T10:00:00.000Z' }),
    line({ cmd: 'npm install zod@4', ts: '2026-11-20T10:01:00.000Z' }),
    line({ cmd: 'npm run build', exit: 2, ts: '2026-11-20T10:02:00.000Z' }),
    line({ cmd: 'ls', cwd: '/home', ts: '2026-11-20T10:03:00.000Z' }),
    line({ cmd: 'ls', ts: '2026-11-21T09:00:00.000Z' }),
  ];
  const payloads = spoolToPayloads(lines, (cwd) => (cwd.startsWith('/r/') ? 'app' : null), 'laptop');
  assert.deepEqual(payloads.map((p) => p.session_key).sort(), ['terminal:laptop:h-1-1:2026-11-20', 'terminal:laptop:h-1-1:2026-11-20:app', 'terminal:laptop:h-1-1:2026-11-21:app']);
  const app = payloads.find((p) => p.session_key.endsWith('2026-11-20:app'))!;
  assert.deepEqual(app.messages.map((m) => m.role), ['user', 'tool_error', 'user', 'user', 'tool_error']);
  const lessons = extractLessons(turnsFromMessages(app.messages), 'app');
  const err = lessons.filter((l) => l.kind === 'error');
  assert.equal(err.length, 1, 'the same failing command groups');
  assert.match(err[0]!.title, /npm run build/);
});

test('spool reader skips torn lines; trim keeps recent days', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wt-'));
  const f = path.join(dir, 'terminal.jsonl');
  const now = Date.parse('2026-11-29T00:00:00Z');
  writeFileSync(f, `${JSON.stringify(line({ ts: '2026-11-01T00:00:00Z' }))}\n{"torn\n${JSON.stringify(line({ ts: '2026-11-28T00:00:00Z', cmd: 'keep me' }))}\n`);
  assert.equal(readSpool(f).length, 2);
  assert.equal(trimSpool(f, 7, now), 1);
  assert.deepEqual(readSpool(f).map((l) => l.cmd), ['keep me']);
});

test('turn rows: labelled, keyed stably, policy respected', () => {
  const turns = parseRawContent('[user] What if we priced per seat?\n[assistant] Could work.\n[user] yes\n[user] yes\n[tool_error:Bash] Exit code 1');
  const rows = buildTurnRows(turns, {}, turnPolicy({}));
  assert.deepEqual(rows.map((r) => [r.role, r.category]), [['user', 'idea'], ['assistant', 'agent'], ['user', 'other'], ['user', 'other'], ['tool_error', 'agent']]);
  assert.notEqual(rows[2]!.turn_key, rows[3]!.turn_key, 'repeated text gets distinct keys');
  assert.deepEqual(buildTurnRows(turns, {}, turnPolicy({})).map((r) => r.turn_key), rows.map((r) => r.turn_key), 'stable across runs');
  assert.equal(buildTurnRows(turns, {}, turnPolicy({ WATCHTOWER_RECORD_TURNS: '0' })).length, 0);
  assert.ok(buildTurnRows(turns, {}, turnPolicy({ WATCHTOWER_RECORD_AGENT_TURNS: '0' })).every((r) => r.role === 'user'));
  const personal = parseRawContent('[user] I feel tired, my daughter was sick\n[user] fix the build in app.ts');
  assert.deepEqual(buildTurnRows(personal, {}, turnPolicy({ WATCHTOWER_TURNS_EXCLUDE: 'personal' })).map((r) => r.category), ['code']);
  const secret = buildTurnRows(parseRawContent('[user] use key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH please'), {}, turnPolicy({}));
  assert.ok(!secret[0]!.text.includes('sk-ant-api03-abcdefghij'), 'redacted');
});

const L = (p: Partial<RecalledLesson>): RecalledLesson => ({ id: 'x', project_slug: 'r', kind: 'error', title: 't', error_type: null, attempted: null, resolution: null, status: 'open', regressed: false, confidence: 0.6, session_count: 1, first_seen_at: '', last_seen_at: '', origin: 'extractor', score: 1, ...p });

test('only earned lessons become rules', () => {
  assert.equal(promotable(L({ kind: 'correction', confidence: 0.7, session_count: 2 })), true);
  assert.equal(promotable(L({ kind: 'error', resolution: 'pin zod', session_count: 2 })), true);
  assert.equal(promotable(L({ kind: 'error', resolution: null, session_count: 5 })), false, 'unsolved errors are for the brief, not rules');
  assert.equal(promotable(L({ kind: 'dead_end', session_count: 1 })), false);
  assert.equal(promotable(L({ kind: 'correction', status: 'dismissed' })), false);
});

test('rules block merges into an existing file without touching the rest', () => {
  const block = renderRules([L({ kind: 'correction', title: 'Never edit generated files', session_count: 2, confidence: 0.7 })], { project: 'r', target: 'markdown' });
  const first = mergeRulesBlock('# My project\n\nHand-written notes.\n', block).text;
  assert.match(first, /^# My project\n\nHand-written notes\.\n\n<!-- watchtower:begin sha256=[0-9a-f]{16}/);
  const again = mergeRulesBlock(first, renderRules([L({ kind: 'correction', title: 'Changed rule', session_count: 2, confidence: 0.7 })], { project: 'r', target: 'markdown' }));
  assert.equal(again.edited, false);
  assert.equal(again.text.split(RULES_END).length, 2, 'one block');
  assert.match(again.text, /Changed rule/);
  assert.doesNotMatch(again.text, /Never edit generated files/);
  assert.match(again.text, /Hand-written notes/);
  assert.match(renderRules([], { project: null, target: 'cursor' }), /^---\ndescription: .*\nalwaysApply: true\n---/);
});

test('cli args and --since', () => {
  assert.deepEqual(parseArgs(['history', 'pricing', '--category', 'idea', '--json', '--since=7d']), { _: ['history', 'pricing'], flags: { category: 'idea', json: true, since: '7d' } });
  const now = Date.now();
  assert.ok(Math.abs(parseSince('2d', 0) - (now - 2 * 864e5)) < 1000);
  assert.equal(parseSince(undefined, 5), 5);
  assert.equal(parseSince('2026-11-01', 0), Date.parse('2026-11-01'));
  assert.throws(() => parseSince('soon', 0));
});

test('different failing commands are different lessons', () => {
  const p = spoolToPayloads([line({ cmd: 'npm run build', exit: 2 }), line({ cmd: 'cargo test', exit: 101 })], () => 'app')[0]!;
  const errs = extractLessons(turnsFromMessages(p.messages), 'app').filter((l) => l.kind === 'error');
  assert.equal(errs.length, 2);
});

test('staleness: a lesson is stale only when none of its files exist', async () => {
  const { staleLessons } = await import('../src/cli/stale.js');
  const tracked = ['src/lib/db.ts', 'tests/auth.spec.ts', 'README.md'];
  const lessons = [
    L({ id: 'a', files: ['lib/db.ts'] }),
    L({ id: 'b', files: ['lib/gone.ts'] }),
    L({ id: 'c', files: ['lib/gone.ts', 'README.md'] }),
    L({ id: 'd', files: [] }),
    L({ id: 'e', files: ['old.ts'], scope: 'toolchain' }),
    L({ id: 'f', files: ['auth.spec.ts'] }),
  ];
  assert.deepEqual(staleLessons(lessons, tracked).map((l) => l.id), ['b']);
});
