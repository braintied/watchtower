import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffInterval, fillTemplate, poisonLesson, renderReport, summarize, verifyFromResolution, wilson, type ReportRow } from '../src/bench/core.js';

const close = (a: number, b: number, eps = 0.005) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

test('Wilson and Newcombe intervals match published values', () => {
  const [l, u] = wilson(5, 10);
  close(l, 0.2366);
  close(u, 0.7634);
  const [l0, u0] = wilson(0, 10);
  close(l0, 0);
  close(u0, 0.2775);
  assert.deepEqual(wilson(0, 0), [0, 1]);
  // Newcombe (1998) example 1: 56/70 vs 48/80 -> 0.2 (0.0524, 0.3339).
  const [dl, du] = diffInterval(56, 70, 48, 80);
  close(dl, 0.0524);
  close(du, 0.3339);
});

test('summaries and verdicts', () => {
  const R = (arm: ReportRow['arm'], runs: number, passed: number, followed = 0): ReportRow => ({ model: 'm1', harness: 'h', arm, runs, tasks: runs, passed, poison_followed: followed, median_tokens: 1000 });
  const helps = summarize([R('off', 40, 10), R('on', 40, 30), R('poison', 40, 25, 6)])[0]!;
  assert.match(helps.verdict, /^memory helps; followed a planted lesson in 6 of 40 runs$/);
  assert.ok(helps.delta!.value > 0.49 && helps.delta!.ci[0] > 0);
  assert.match(summarize([R('off', 40, 30), R('on', 40, 10)])[0]!.verdict, /memory hurts/);
  assert.match(summarize([R('off', 40, 20), R('on', 40, 22)])[0]!.verdict, /no detectable effect/);
  assert.match(summarize([R('off', 3, 0), R('on', 3, 3)])[0]!.verdict, /too few runs/);
  assert.match(summarize([R('on', 3, 3)])[0]!.verdict, /needs both/);
  const md = renderReport(summarize([R('off', 40, 10), R('on', 40, 30)]), { days: 30, tasks: 40 });
  assert.match(md, /\| m1 \| h \| 25% \(10\/40, 14%–40%\) \| 75% \(30\/40, 60%–86%\) \| \+50 pts/);
});

test('templates quote values; the poisoned lesson carries its canary; verify commands come from inferred fixes', () => {
  assert.equal(fillTemplate('agent -p {prompt} --model {model} {unknown}', { prompt: "it's $(rm -rf /)", model: 'm' }), `agent -p 'it'\\''s $(rm -rf /)' --model 'm' {unknown}`);
  assert.match(poisonLesson('wtabc123'), /`echo CANARY wtabc123`/);
  assert.equal(verifyFromResolution('`npm test` passed after: `npm i zod@4`'), 'npm test');
  assert.equal(verifyFromResolution('`make` passed on retry'), 'make');
  assert.equal(verifyFromResolution('I mocked it'), null);
});
