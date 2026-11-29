import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proposeMerges, type ConsolidationLesson } from '../src/brain/consolidate.js';

let n = 0;
const C = (p: Partial<ConsolidationLesson>): ConsolidationLesson => ({ id: `id-${String(++n).padStart(3, '0')}`, project_slug: 'app', kind: 'dead_end', title: 't', error_type: null, status: 'open', origin: 'extractor', session_count: 1, first_seen_at: '2026-11-01T00:00:00Z', ...p });

test('near-duplicates merge into the lesson with the most evidence', () => {
  const a = C({ title: 'Raising the timeout did not work.', session_count: 3 });
  const b = C({ title: 'raising the timeout does not work either' });
  const c = C({ title: 'Raising the timeouts did not work' });
  const d = C({ title: 'Mocking the clock did not work.' });
  const [p, ...rest] = proposeMerges([b, a, d, c]);
  assert.equal(rest.length, 0);
  assert.equal(p?.target_id, a.id);
  assert.deepEqual(p?.source_ids, [b.id, c.id].sort());
});

test('never across projects or kinds; errors need the same type and near-identical text', () => {
  assert.equal(proposeMerges([C({ title: 'Raising the timeout did not work.' }), C({ title: 'Raising the timeout did not work.', project_slug: 'other' })]).length, 0);
  assert.equal(proposeMerges([C({ title: 'Raising the timeout did not work.' }), C({ title: 'Raising the timeout did not work.', kind: 'fix' })]).length, 0);
  assert.equal(proposeMerges([C({ kind: 'error', error_type: 'TypeError', title: 'TypeError: x is undefined in render' }), C({ kind: 'error', error_type: 'RangeError', title: 'TypeError: x is undefined in render' })]).length, 0);
  assert.equal(proposeMerges([C({ kind: 'error', error_type: 'TypeError', title: 'TypeError: x is undefined in render' }), C({ kind: 'error', error_type: 'TypeError', title: 'TypeError: y is undefined in layout' })]).length, 0);
  assert.equal(proposeMerges([C({ kind: 'error', error_type: 'TypeError', title: 'TypeError: x is undefined in render' }), C({ kind: 'error', error_type: 'TypeError', title: 'TypeError: x is undefined in render.' })]).length, 1);
});

test('a human\'s lesson is kept, never folded away; dismissed lessons are left alone', () => {
  const human = C({ title: 'The timeout is not the problem here', origin: 'human', session_count: 0 });
  const other = C({ title: 'the timeout is not the problem here either', session_count: 5 });
  const [p] = proposeMerges([other, human]);
  assert.equal(p?.target_id, human.id, 'a human-written lesson anchors the merge');
  assert.equal(proposeMerges([C({ title: 'same words exactly here' }), C({ title: 'same words exactly here', status: 'dismissed' })]).length, 0);
});
