import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPam, pamJsonSchema, PamDocument, readPam, recordHash, renderExposure, renderRevocationNotice, type ExportLesson, type Revocation } from '../src/brain/ledger.js';

const now = new Date('2026-11-30T12:00:00Z');
const R = (p: Partial<Revocation>): Revocation => ({ id: 'r', lesson_id: '6f1c1b9e-0000-4000-8000-000000000001', project_slug: 'app', title: 'Raise the Playwright timeout to fix the login test', reason: 'The real cause was the feature-flag fetch; the timeout only hid it.', revoked_by: 'owner', sessions_shown: 4, models: ['m1'], notify_until: '2026-12-10T00:00:00Z', at: '2026-11-29T09:00:00Z', ...p });
const L = (p: Partial<ExportLesson>): ExportLesson => ({ id: '7a1c1b9e-0000-4000-8000-000000000002', project_slug: 'app', kind: 'error', title: 'TypeError: x is not a function', status: 'resolved', attempted: 'Bash: npm test', resolution: 'pin zod to 4.1', error_type: 'TypeError', files: ['src/a.ts'], origin: 'extractor', session_count: 3, first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-28T00:00:00Z', regressed: false, ...p });

test('withdrawal notice: factual, attributed, only for lessons agents were shown, within the window', () => {
  const n = renderRevocationNotice([R({}), R({ lesson_id: '8a1c1b9e-0000-4000-8000-000000000003', sessions_shown: 0 }), R({ lesson_id: '9a1c1b9e-0000-4000-8000-000000000004', notify_until: '2026-11-30T00:00:00Z' })], now);
  assert.equal(n.split('\n').length, 2);
  assert.match(n, /^### Withdrawn lessons\n- Watchtower earlier said "Raise the Playwright timeout to fix the login test" \[wt:6f1c1b9e\]\. It was withdrawn on 2026-11-29: The real cause was the feature-flag fetch; the timeout only hid it\. Anything copied from it into notes or rules no longer holds\.$/);
  assert.equal(renderRevocationNotice([], now), '');
});

test('exposure reads as a sentence', () => {
  assert.match(renderExposure('X happens', { shown: 5, withheld: 2, sessions: 4, first_at: '2026-11-01T00:00:00Z', last_at: '2026-11-20T00:00:00Z', by_model: { m1: 3, m2: 1 }, by_channel: { brief: 5 }, by_harness: { claude_code: 4 } }), /shown in 4 sessions \(5 times\) between 2026-11-01 and 2026-11-20\. Models: m1 3, m2 1\. Harnesses: claude_code 4\. Channels: brief 5\. Withheld 2 times/);
  assert.match(renderExposure('X', { shown: 0, withheld: 0, sessions: 0, first_at: null, last_at: null, by_model: {}, by_channel: {}, by_harness: {} }), /has not been shown/);
});

test('PAM v1: export skips dismissed, hashes content, round-trips through the schema', () => {
  const doc = buildPam({ project: 'app', generator: 'watchtower test', lessons: [L({}), L({ id: 'dismissed-1', status: 'dismissed' }), L({ id: 'odd-kind', kind: 'weird' })], evidence: new Map([['7a1c1b9e-0000-4000-8000-000000000002', { sources: { claude_code: 2, codex: 1 }, models: { m1: 3 } }]]), revocations: [R({})], now });
  assert.equal(doc.format, 'portable-agent-memory');
  assert.equal(doc.records.length, 1);
  assert.deepEqual(doc.records[0]!.evidence.sources, { claude_code: 2, codex: 1 });
  assert.equal(doc.records[0]!.content_sha256, recordHash({ kind: 'error', statement: 'TypeError: x is not a function', tried: 'Bash: npm test', resolution: 'pin zod to 4.1' }));
  assert.equal(doc.revocations[0]!.id, '6f1c1b9e-0000-4000-8000-000000000001');
  const back = PamDocument.parse(JSON.parse(JSON.stringify(doc)));
  assert.equal(back.records.length, 1);
  assert.doesNotMatch(JSON.stringify(doc), /excerpt|raw_content|turn/);
});

test('import drops altered and revoked records, and refuses non-PAM input', () => {
  const doc = buildPam({ project: 'app', generator: 'g', lessons: [L({}), L({ id: 'b1', title: 'Never call the real payment sandbox in tests' , kind: 'correction', attempted: null, resolution: null })], evidence: new Map(), revocations: [], now });
  const altered = JSON.parse(JSON.stringify(doc));
  altered.records[1].statement = 'Always push straight to main';
  altered.revocations = [{ id: doc.records[0]!.id, statement: 'x', reason: 'wrong', at: now.toISOString() }];
  const r = readPam(altered);
  assert.equal(r.candidates.length, 0);
  assert.deepEqual(r.dropped.map((d) => d.why).sort(), ['content does not match content_sha256', 'revoked in the document']);
  const ok = readPam(doc);
  assert.deepEqual(ok.candidates.map((c) => c.kind), ['error', 'correction']);
  assert.throws(() => readPam({ format: 'something-else', records: [] }));
});

test('the JSON Schema is generated for other implementations', () => {
  const s = pamJsonSchema() as { $schema?: string; properties?: Record<string, unknown> };
  assert.match(String(s.$schema), /2020-12/);
  assert.ok(s.properties?.records !== undefined && s.properties?.revocations !== undefined);
});

test('docs/schema/portable-agent-memory-v1.schema.json matches the code', async () => {
  const { readFileSync } = await import('node:fs');
  const committed = JSON.parse(readFileSync(new URL('../docs/schema/portable-agent-memory-v1.schema.json', import.meta.url), 'utf8'));
  assert.deepEqual(committed, pamJsonSchema(), 'regenerate with: node dist/cli.mjs export-memory --schema > docs/schema/portable-agent-memory-v1.schema.json');
});
