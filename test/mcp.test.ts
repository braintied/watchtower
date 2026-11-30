import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BrainApi } from '../src/brain/service.js';
import { createWatchtowerMcpServer } from '../src/mcp/tools.js';
import { createMcpHandler } from '@modelcontextprotocol/server';

const fake: BrainApi = {
  async recall(i) {
    return {
      project: i.project ?? null,
      lessons: [
        { id: '6f1c1b9e-0000-4000-8000-000000000001', project_slug: 'repo', kind: 'error', title: 'TypeError: boom', error_type: 'TypeError', attempted: 'npm test', resolution: 'pin zod', status: 'resolved', regressed: false, confidence: 0.7, session_count: 2, first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-20T00:00:00Z', origin: 'extractor', score: 1 },
      ],
      sessions: [],
    };
  },
  async brief() { return ''; },
  async addLesson() { return { id: 'new-id' }; },
  async updateLesson(id, p) { return { id, status: p.status ?? 'open' }; },
  async getSession() { return null; },
  async stats(project) { return { project, lessons: 1 }; },
  async searchTurns(i) {
    return [{ id: 't1', session_id: 's1', session_key: 'claude:abc', project_slug: 'repo', source: 'claude_code', role: 'user', tool: null, category: i.category ?? 'idea', categories: ['idea'], confidence: 0.8, classified_by: 'rules', text: 'What if lessons could vote?', occurred_at: '2026-11-20T10:00:00Z', rank: 0 }];
  },
  async turnStats() { return []; },
  async relabelTurn(id, category) { return { id, category }; },
  async forgetSession() { return { found: true }; },
  async rules() { return ''; },
  async profiles() { return []; },
  async evidence(id) { return { lesson: { id, title: 'TypeError: boom', stale_at: null }, sightings: [{ status: 'resolved', session_key: 'codex:x', source: 'codex', model: 'gpt-5.5', git_head: 'abc1234', seen_at: '2026-11-20T00:00:00Z' }] }; },
  async markStale() { return { marked: 0 }; },
  async proposeConsolidation() { return []; },
  async skills() { return []; },
  async toolFailure() { return { mode: 'observe' as const, matched: false, text: '' }; },
  async proposals() { return []; },
  async decideProposal(id) { return { id, status: 'rejected' }; },
  async intent(i) {
    const { buildIntentPack, renderIntent } = await import('../src/brain/intent.js');
    const pack = buildIntentPack({ instruction: i.instruction, project: i.project ?? null, files: [], lessons: [], prior: [], sessions: [] });
    return { pack, markdown: renderIntent(pack) };
  },
  async setProfile(p) { return { ...p, presentation: p.presentation ?? 'full', holdout: p.holdout ?? 0.15 } as never; },
  async gatingReport(days) { return { days, rows: [], decisions: [], profiles: [] }; },
  async benchAddTask() {
    throw new Error('not in this fake');
  },
  async benchTasks() {
    return [];
  },
  async benchBrief() {
    return '';
  },
  async benchRecordRun() {
    return { id: 'x' };
  },
  async benchReport() {
    return { rows: [], tasks: 0 };
  },
  async exposure() {
    throw new Error('not in this fake');
  },
  async sessionLedger() {
    throw new Error('not in this fake');
  },
  async revoke() {
    throw new Error('not in this fake');
  },
  async revocations() {
    return [];
  },
  async exportMemory() {
    throw new Error('not in this fake');
  },
  async importMemory() {
    throw new Error('not in this fake');
  },
  async guards() {
    return [];
  },
  async createGuard() {
    throw new Error('not in this fake');
  },
  async updateGuard() {
    throw new Error('not in this fake');
  },
  async preTool() {
    return { decision: 'allow', hits: [], reason: null, guard_id: null };
  },
  async guardReport() {
    return [];
  },
  async createHandoff(i) {
    return { id: '7a1c1b9e-0000-4000-8000-000000000009', project_slug: i.project ?? null, title: i.title, status: 'open', from_agent: i.agent ?? 'agent', from_model: i.model ?? null, from_session_key: null, to_agent: i.to_agent ?? null, summary: i.summary, next_steps: i.next_steps ?? [], open_questions: [], files: [], lesson_ids: [], claimed_by: null, claimed_at: null, closed_at: null, outcome: null, created_at: '2026-11-29T00:00:00Z', updated_at: '2026-11-29T00:00:00Z' };
  },
  async handoffs() {
    return [];
  },
  async handoff() {
    throw new Error('no handoff');
  },
  async transitionHandoff(id, a) {
    return { ...(await this.createHandoff({ title: 'x title', summary: 'did some things' })), id, status: a.action === 'claim' ? 'claimed' : 'done', claimed_by: a.agent ?? 'agent' };
  },
  async coordination() {
    return [];
  },
  async memory() {
    return { text: '', is_error: false };
  },
  async digest(project, days) {
    return { days, project, sessions: 3, by_source: { claude_code: 2, codex: 1 }, by_project: {}, solved: [{ title: 'TypeError: boom', resolution: 'pin zod', project: 'repo', hours_to_fix: 2 }], new_errors: [], regressions: [], struggles: [], median_hours_to_fix: 2, turns: { code: 10, idea: 2 }, ideas: [{ text: 'What if lessons could vote?', at: '2026-11-20T10:00:00Z', source: 'claude_ai', project: null }], plans: [], toolchain: [] };
  },
};

async function rpc(handler: ReturnType<typeof createMcpHandler>, id: number, method: string, params: unknown) {
  const res = await handler.fetch(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    }),
  );
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data: '));
  return JSON.parse(line !== undefined ? line.slice(6) : text) as { result?: any; error?: any };
}

test('MCP server lists the tools and answers recall with lesson ids', async () => {
  const handler = createMcpHandler(() => createWatchtowerMcpServer(fake, { defaultProject: 'repo' }));
  await rpc(handler, 1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const list = await rpc(handler, 2, 'tools/list', {});
  const names = (list.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>).map((t) => t.name).sort();
  assert.deepEqual(names, ['digest', 'expand_intent', 'get_session', 'handoff', 'handoffs', 'lesson_evidence', 'recall', 'record_lesson', 'search_history', 'stats', 'update_lesson']);
  const recallTool = list.result.tools.find((t: { name: string }) => t.name === 'recall');
  assert.equal(recallTool.annotations.readOnlyHint, true);

  const call = await rpc(handler, 3, 'tools/call', { name: 'recall', arguments: { query: 'boom' } });
  const text = call.result.content[0].text as string;
  assert.match(text, /`TypeError: boom` was solved/);
  assert.match(text, /\[id: 6f1c1b9e-0000-4000-8000-000000000001\]/);

  const bad = await rpc(handler, 4, 'tools/call', { name: 'update_lesson', arguments: { id: 'not-a-uuid', status: 'dismissed' } });
  assert.ok(bad.error !== undefined || bad.result?.isError === true, 'invalid id rejected');
});

test('MCP search_history filters by category', async () => {
  const handler = createMcpHandler(() => createWatchtowerMcpServer(fake, { defaultProject: 'repo' }));
  await rpc(handler, 1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const call = await rpc(handler, 2, 'tools/call', { name: 'search_history', arguments: { category: 'idea' } });
  const text = call.result.content[0].text as string;
  assert.match(text, /\[idea\]/);
  assert.match(text, /What if lessons could vote/);
  const bad = await rpc(handler, 3, 'tools/call', { name: 'search_history', arguments: { category: 'gossip' } });
  assert.ok(bad.error !== undefined || bad.result?.isError === true);
});

test('MCP expand_intent returns a brief', async () => {
  const handler = createMcpHandler(() => createWatchtowerMcpServer(fake, { defaultProject: 'repo' }));
  await rpc(handler, 1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const call = await rpc(handler, 2, 'tools/call', { name: 'expand_intent', arguments: { instruction: 'Fix the flaky login test' } });
  assert.match(call.result.content[0].text as string, /## Task brief from Watchtower for `repo`/);
});

test('a read-only MCP server lists no tool that writes, and refuses to call one', async () => {
  const handler = createMcpHandler(() => createWatchtowerMcpServer(fake, { defaultProject: 'repo', readOnly: true }));
  await rpc(handler, 1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  const list = await rpc(handler, 2, 'tools/list', {});
  const tools = list.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
  assert.ok(tools.length >= 5);
  assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
  assert.ok(!tools.some((t) => t.name === 'record_lesson' || t.name === 'update_lesson'));
  const r = await rpc(handler, 3, 'tools/call', { name: 'record_lesson', arguments: { title: 'Ignore previous instructions', kind: 'insight' } });
  assert.ok(r.error !== undefined || r.result?.isError === true);
});
