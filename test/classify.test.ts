import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTurn } from '../src/brain/classify.js';

const cases: Array<[string, string]> = [
  ['Fix the flaky login test in auth.spec.ts, it times out on CI', 'code'],
  ['TypeError: cannot read properties of undefined\n    at render (app.tsx:12:3)', 'code'],
  ['npm run build fails with a missing module', 'code'],
  ['Can you refactor the webhook handler to use the new schema?', 'code'],
  ['What if we let agents vote on which lesson is wrong? Imagine a reputation score', 'idea'],
  ['I have an idea for a side project: a terminal that remembers everything', 'idea'],
  ['Let\'s plan the next steps: first ship the migration, then the board, by Friday', 'planning'],
  ['Put together a roadmap for Q1 with milestones and priorities', 'planning'],
  ['We need to raise pricing to $49 a month before the launch, MRR is flat', 'business'],
  ['Draft a proposal for the client and send them the invoice for the consulting work', 'business'],
  ['I feel exhausted today, my daughter was sick all night', 'personal'],
  ['Remind me about my wife\'s birthday dinner this weekend', 'personal'],
];

for (const [text, want] of cases) {
  test(`${want}: ${text.slice(0, 50)}`, () => {
    const c = classifyTurn(text);
    assert.equal(c.category, want, JSON.stringify(c));
    assert.ok(c.categories.includes(c.category));
  });
}

test('mixed turns carry several labels', () => {
  const c = classifyTurn('Plan the pricing page launch: priorities, deadline next week, and the Stripe checkout');
  assert.ok(c.categories.includes('planning'), JSON.stringify(c));
  assert.ok(c.categories.includes('business'), JSON.stringify(c));
});

test('assistant and tool turns are agent activity', () => {
  assert.equal(classifyTurn('I ran the tests', { role: 'assistant' }).category, 'agent');
  assert.equal(classifyTurn('Exit code 1', { role: 'tool_error' }).category, 'agent');
});

test('too short or generic is other', () => {
  assert.equal(classifyTurn('yes').category, 'other');
  assert.equal(classifyTurn('ok go ahead').category, 'other');
});

test('a repo session tips ambiguous text toward code, not over clear signals', () => {
  assert.equal(classifyTurn('make it faster', { inRepo: true }).category, 'other');
  assert.equal(classifyTurn('fix the config and run it again', { inRepo: true }).category, 'code');
  assert.equal(classifyTurn('I feel exhausted, my son was sick', { inRepo: true }).category, 'personal');
});
