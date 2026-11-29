import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectSource, parseExport, toPayloads } from '../src/importers.js';

const read = (f: string) => readFileSync(new URL(`./fixtures/exports/${f}`, import.meta.url), 'utf8');

test('claude.ai export', () => {
  const text = read('claude-conversations.json');
  assert.equal(detectSource(text), 'claude_ai');
  const convs = parseExport(text);
  assert.equal(convs.length, 1, 'empty conversation skipped');
  assert.equal(convs[0]?.title, 'Pricing brainstorm');
  assert.deepEqual(convs[0]?.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(convs[0]?.messages[2]?.content ?? '', /plan the launch/, 'falls back to content when text is empty');
  const [p] = toPayloads(convs, 'claude_ai', null);
  assert.equal(p?.session_key, 'claude_ai:c1a2');
  assert.equal(p?.session_started_at, '2026-11-01T09:00:00.000Z');
});

test('ChatGPT export follows the current branch only, skips system', () => {
  const text = read('chatgpt-conversations.json');
  assert.equal(detectSource(text), 'chatgpt');
  const [c] = parseExport(text);
  assert.deepEqual(c?.messages.map((m) => m.content), ['I feel tired, my son was sick all night. Ideas for a calm weekend?', 'Here are a few calm ideas.']);
  assert.ok(c?.messages[0]?.timestamp.startsWith('2025-11-24'));
});

test('generic shapes: messages arrays, fragments, JSONL', () => {
  const ds = JSON.stringify({ data: [{ id: 'd1', title: 'x', messages: [{ role: 'user', fragments: [{ type: 'REQUEST', content: 'Plan Q1 roadmap' }] }, { role: 'assistant', fragments: [{ content: 'Sure' }] }] }] });
  assert.equal(detectSource(ds), 'deepseek');
  assert.deepEqual(parseExport(ds)[0]?.messages.map((m) => m.content), ['Plan Q1 roadmap', 'Sure']);
  const jsonl = '{"conversation_id":"a","role":"user","content":"hi there friend"}\n{"conversation_id":"a","role":"assistant","content":"hello"}\nnot json\n{"conversation_id":"b","role":"user","content":"second"}';
  const convs = parseExport(jsonl);
  assert.deepEqual(convs.map((c) => [c.id, c.messages.length]), [['a', 2], ['b', 1]]);
});
