import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntentPack, doneWhen, openQuestions, renderIntent, verificationCommands } from '../src/brain/intent.js';
import type { RecalledLesson } from '../src/brain/brief.js';

let n = 0;
const L = (p: Partial<RecalledLesson>): RecalledLesson => ({ id: `${String(++n).padStart(8, '0')}-0000-4000-8000-000000000000`, project_slug: 'app', kind: 'error', title: `lesson ${n}`, error_type: null, attempted: null, resolution: null, status: 'open', regressed: false, confidence: 0.7, session_count: 2, first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', origin: 'extractor', score: 1, ...p });

test('verification commands come from fixes inferred from fail-then-pass', () => {
  assert.deepEqual(verificationCommands([L({ resolution: '`npm run build` passed after: `npm i zod@4`' }), L({ resolution: '`pnpm test` passed on retry (likely flaky)' }), L({ resolution: 'mocked the flag' })]), ['npm run build', 'pnpm test']);
});

test('done criteria are read from the request, not invented', () => {
  assert.deepEqual(doneWhen('Speed up the importer so that a 2 GB export imports in under a minute.'), ['a 2 GB export imports in under a minute']);
  assert.deepEqual(doneWhen('make it better'), []);
});

test('the pack keeps facts and asks for what history cannot answer', () => {
  const pack = buildIntentPack({
    instruction: 'Fix the flaky login test',
    project: 'app',
    files: [],
    lessons: [
      L({ kind: 'correction', title: 'Never edit playwright.config.ts, keep changes in the spec' }),
      L({ title: 'TimeoutError: page.waitForSelector', status: 'resolved', resolution: '`npx playwright test` passed after: `npm run mock:flags`', files: ['tests/auth.spec.ts'] }),
      L({ kind: 'dead_end', title: 'Raising the timeout did not work.' }),
    ],
    prior: [
      { text: 'Fix the flaky login test', category: 'code', source: 'claude_code', project_slug: 'app', occurred_at: '2026-11-29T00:00:00Z', session_key: 'k0' },
      { text: 'What if login tests ran against a mocked flag service?', category: 'idea', source: 'claude_ai', project_slug: null, occurred_at: '2026-11-20T00:00:00Z', session_key: 'k1' },
    ],
    sessions: [],
  });
  assert.equal(pack.category, 'code');
  assert.equal(pack.preferences.length, 1);
  assert.equal(pack.pitfalls.length, 2);
  assert.deepEqual(pack.prior.map((p) => p.session_key), ['k1'], 'the request itself is not echoed back as prior work');
  assert.deepEqual(pack.verification, ['npx playwright test']);
  assert.ok(pack.questions.some((q) => /done look like/.test(q)));
  assert.ok(pack.questions.some((q) => /in scope/.test(q)), 'short request');
  const md = renderIntent(pack, new Date('2026-11-29T12:00:00Z'));
  for (const s of ['**The request, verbatim:** Fix the flaky login test', '### What the human has asked for before', 'Never edit playwright.config.ts', '### Earlier ideas and plans on this topic', 'mocked flag service', '### Known pitfalls and fixes', 'was fixed by: `npx playwright test` passed after', 'Applies when working on tests/auth.spec.ts', '### Commands that verified fixes here before', '### Open questions', '### Suggested approach', 'can be stale']) {
    assert.ok(md.includes(s), `missing: ${s}\n${md}`);
  }
  assert.doesNotMatch(md, /### Inferred/, 'no guesses without a model');
});

test('model guesses are labelled as guesses', () => {
  const pack = buildIntentPack({ instruction: 'Ship the pricing page', project: 'web', files: [], lessons: [], prior: [], sessions: [], inferred: { model: 'ollama:llama3.2', goal: 'A public pricing page with three tiers', assumptions: ['Stripe is the payment provider'], questions: ['Monthly or annual?'], research: ['competitor pricing pages'], done_when: ['Page deployed and linked from the nav'] } });
  const md = renderIntent(pack);
  assert.match(md, /### Inferred by ollama:llama3\.2 \(guesses: confirm with the human before relying on them\)/);
  assert.match(md, /- Assumes: Stripe is the payment provider/);
});

test('open questions: project, files and unsolved pitfalls', () => {
  const q = openQuestions('Refactor the auth module to use the new session store everywhere', { project: null, done_when: [], pitfalls: [L({ title: 'ECONNREFUSED redis' })], prior: [], preferences: [] }, []);
  assert.ok(q.some((x) => /Which repository/.test(x)));
  assert.ok(q.some((x) => /Which files/.test(x)));
  assert.ok(q.some((x) => /ECONNREFUSED redis/.test(x)));
});
