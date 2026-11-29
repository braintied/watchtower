import { test } from 'node:test';
import assert from 'node:assert/strict';
import { arm, briefBudget, decide, lessonClass, modelTier, planGate, resolveProfile, type Profile, type ReportRow } from '../src/brain/gating.js';
import type { RecalledLesson } from '../src/brain/brief.js';
import { renderBriefDetailed } from '../src/brain/brief.js';

let n = 0;
const L = (p: Partial<RecalledLesson>): RecalledLesson => ({ id: `${String(++n).padStart(8, '0')}-0000-4000-8000-000000000000`, project_slug: 'r', kind: 'error', title: `lesson ${n}`, error_type: null, attempted: null, resolution: null, status: 'open', regressed: false, confidence: 0.6, session_count: 2, first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', origin: 'extractor', score: 1, ...p });

test('lesson classes', () => {
  assert.equal(lessonClass(L({ kind: 'correction' })), 'preference');
  assert.equal(lessonClass(L({ kind: 'dead_end' })), 'constraint');
  assert.equal(lessonClass(L({ resolution: '`npm run build` passed after: `npm i zod@4`' })), 'toolchain_fix');
  assert.equal(lessonClass(L({ scope: 'toolchain' })), 'generic_error');
  assert.equal(lessonClass(L({})), 'repo_error');
  assert.equal(lessonClass(L({ kind: 'fix' })), 'repo_fact');
});

test('model tiers and budgets', () => {
  assert.equal(modelTier('claude-opus-5-5'), 'frontier');
  assert.equal(modelTier('gpt-5.5-codex'), 'frontier');
  assert.equal(modelTier('qwen3-coder:30b'), 'local');
  assert.equal(modelTier('claude-haiku-5-5'), 'standard');
  assert.equal(modelTier(null), 'unknown');
  assert.equal(modelTier('my-model', { WATCHTOWER_FRONTIER_MODELS: '^my-' }), 'frontier');
  assert.equal(briefBudget('qwen3-coder:30b'), 2000);
  assert.equal(briefBudget('claude-opus-5-5'), 3500);
  assert.equal(briefBudget('claude-opus-5-5', { WATCHTOWER_BRIEF_CHARS_FRONTIER: '5000' }), 5000);
});

test('profile precedence: exact, model, harness, any, then the evidence prior', () => {
  const rows: Profile[] = [
    { lesson_class: 'repo_error', model: '*', harness: '*', state: 'on', presentation: 'full', holdout: 0 },
    { lesson_class: 'repo_error', model: 'm1', harness: '*', state: 'index_only', presentation: 'index', holdout: 0 },
    { lesson_class: 'repo_error', model: 'm1', harness: 'codex', state: 'off', presentation: 'full', holdout: 0 },
  ];
  assert.equal(resolveProfile(rows, 'repo_error', 'm1', 'codex', {}).state, 'off');
  assert.equal(resolveProfile(rows, 'repo_error', 'm1', 'claude_code', {}).state, 'index_only');
  assert.equal(resolveProfile(rows, 'repo_error', 'm2', 'claude_code', {}).state, 'on');
  const prior = resolveProfile([], 'generic_error', 'claude-opus-5-5', 'claude_code', {});
  assert.deepEqual([prior.state, prior.presentation, prior.holdout], ['pilot', 'index', 0.15], 'frontier: pointers for generic errors');
  assert.equal(resolveProfile([], 'repo_error', 'claude-opus-5-5', 'claude_code', {}).presentation, 'full', 'repo facts stay full');
  assert.equal(resolveProfile([], 'generic_error', 'qwen3-coder:30b', 'opencode', {}).presentation, 'full', 'local models get full lines');
  assert.equal(resolveProfile([], 'repo_error', 'x', 'y', { WATCHTOWER_GATING: 'off' }).holdout, 0);
});

test('arms are deterministic per session and near the holdout rate', () => {
  assert.equal(arm('claude:abc', 'repo_error', 0.15), arm('claude:abc', 'repo_error', 0.15));
  let off = 0;
  for (let i = 0; i < 4000; i++) if (arm(`claude:s${i}`, 'repo_error', 0.15) === 'off') off++;
  assert.ok(off > 4000 * 0.12 && off < 4000 * 0.18, String(off));
  assert.equal(arm('x', 'y', 0), 'on');
});

test('planGate withholds in the off arm, never withholds preferences, logs both arms', () => {
  const lessons = [L({ kind: 'correction' }), L({}), L({})];
  // find a session key in the off arm for repo_error
  let key = '';
  for (let i = 0; i < 200 && key === ''; i++) if (arm(`s${i}`, 'repo_error', 0.15) === 'off') key = `s${i}`;
  const plan = planGate(lessons, { sessionKey: key, model: 'claude-haiku-5-5', harness: 'claude_code' }, [], {});
  assert.deepEqual(plan.shown.map((l) => l.kind), ['correction'], 'repo errors withheld, the human preference kept');
  const rec = Object.fromEntries(plan.records.map((r) => [r.lesson_class, r.arm]));
  assert.deepEqual(rec, { preference: 'on', repo_error: 'off' });
  // off state removes; index_only turns into pointers
  const off = planGate(lessons, { sessionKey: 'k', model: 'm', harness: 'h' }, [{ lesson_class: 'repo_error', model: '*', harness: '*', state: 'off', presentation: 'full', holdout: 0 }], {});
  assert.equal(off.shown.length, 1);
  const idx = planGate(lessons, { sessionKey: 'k', model: 'm', harness: 'h' }, [{ lesson_class: 'repo_error', model: '*', harness: '*', state: 'index_only', presentation: 'index', holdout: 0 }], {});
  const md = renderBriefDetailed(idx.shown, [], { project: 'r' }).text;
  assert.match(md, /\(error, 2 sessions\) \[wt:[0-9a-f]{8}\]/);
  assert.match(md, /pointers: the `watchtower` recall tool returns the detail/);
  // no session key: nothing randomised
  assert.equal(planGate(lessons, { sessionKey: null, model: 'm', harness: 'h' }, [], {}).shown.length, 3);
});

const row = (p: Partial<ReportRow>): ReportRow => ({ lesson_class: 'repo_error', model: 'm', harness: 'h', arm: 'on', sessions: 100, lessons_exposed: 300, lessons_recurred: 30, avg_tool_errors: 1, avg_corrections: 0.1, avg_messages: 20, avg_chars: 400, ...p });

test('decisions are conservative', () => {
  assert.equal(decide([row({ lessons_exposed: 10 }), row({ arm: 'off', lessons_exposed: 10 })])[0]?.suggestion, 'keep');
  const helps = decide([row({ lessons_recurred: 30 }), row({ arm: 'off', lessons_exposed: 300, lessons_recurred: 90 })])[0]!;
  assert.equal(helps.suggestion, 'on');
  assert.ok(helps.benefit !== null && helps.benefit.low > 0);
  const hurts = decide([row({ avg_corrections: 0.6 }), row({ arm: 'off', avg_corrections: 0.1, lessons_recurred: 30 })])[0]!;
  assert.equal(hurts.suggestion, 'index_only');
  assert.match(hurts.reason, /more human corrections/);
  const flat = decide([row({ lessons_recurred: 30 }), row({ arm: 'off', lessons_recurred: 31 })])[0]!;
  assert.equal(flat.suggestion, 'index_only', 'plenty of data, no benefit: pointers');
  const unsure = decide([row({ lessons_exposed: 60, lessons_recurred: 6 }), row({ arm: 'off', lessons_exposed: 60, lessons_recurred: 9 })])[0]!;
  assert.equal(unsure.suggestion, 'keep');
});
