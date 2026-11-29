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
  assert.deepEqual(names, ['get_session', 'recall', 'record_lesson', 'stats', 'update_lesson']);
  const recallTool = list.result.tools.find((t: { name: string }) => t.name === 'recall');
  assert.equal(recallTool.annotations.readOnlyHint, true);

  const call = await rpc(handler, 3, 'tools/call', { name: 'recall', arguments: { query: 'boom' } });
  const text = call.result.content[0].text as string;
  assert.match(text, /Solved `TypeError: boom`/);
  assert.match(text, /\[id: 6f1c1b9e-0000-4000-8000-000000000001\]/);

  const bad = await rpc(handler, 4, 'tools/call', { name: 'update_lesson', arguments: { id: 'not-a-uuid', status: 'dismissed' } });
  assert.ok(bad.error !== undefined || bad.result?.isError === true, 'invalid id rejected');
});
