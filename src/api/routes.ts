/**
 * The brain's HTTP API.
 *
 *   GET   /api/recall?project=&q=&limit=&format=json|markdown
 *   GET   /api/brief?project=&reason=&max_chars=     markdown, for hooks
 *   GET   /api/lessons?project=&q=&limit=            alias of recall, lessons only
 *   POST  /api/lessons                               record a lesson by hand
 *   PATCH /api/lessons/:id                           resolve, dismiss, supersede, reword
 *   GET   /api/sessions/:key                         one session and its lessons
 *   GET   /api/stats?project=
 */

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { renderHandoff } from '../brain/handoff.js';
import { requireOwner } from './auth.js';
import { renderReport, summarize } from '../bench/core.js';
import { brain, BenchRunInputSchema, BenchTaskInputSchema, GuardInputSchema, GuardPatchSchema, PreToolInputSchema, ConflictError, ForbiddenError, RateLimitError, HandoffActionSchema, HandoffInputSchema, FailureInputSchema, IntentInputSchema, MemoryInputSchema, InvalidLessonError, LessonPatchSchema, NewLessonSchema, NotFoundError, ProfileInputSchema, TurnSearchSchema } from '../brain/service.js';
import { TURN_CATEGORIES } from '../brain/classify.js';
import { renderBrief } from '../brain/brief.js';
import { renderDigest } from '../brain/digest.js';
import { logger } from '../lib/logger.js';

function param(c: Context, name: string): string | null {
  const v = c.req.query(name);
  return v === undefined || v.trim() === '' ? null : v.trim();
}

function filesParam(c: Context): string[] | undefined {
  const v = param(c, 'files');
  return v === null ? undefined : v.split(',').map((f) => f.trim()).filter((f) => f !== '').slice(0, 200);
}

function intParam(c: Context, name: string, min: number, max: number): number | undefined {
  const v = param(c, name);
  if (v === null) return undefined;
  const n = Number.parseInt(v, 10);
  return Number.isNaN(n) ? undefined : Math.min(max, Math.max(min, n));
}

function fail(c: Context, err: unknown): Response {
  if (err instanceof NotFoundError) return c.json({ error: err.message }, 404);
  if (err instanceof InvalidLessonError) return c.json({ error: err.message }, 422);
  if (err instanceof ConflictError) return c.json({ error: err.message }, 409);
  if (err instanceof ForbiddenError) return c.json({ error: err.message }, 403);
  if (err instanceof RateLimitError) return c.json({ error: err.message }, 429);
  const message = err instanceof Error ? err.message : String(err);
  logger.error({ path: c.req.path, error: message }, '[Watchtower/API] Request failed');
  return c.json({ error: 'Request failed', detail: message }, 500);
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

export function brainRoutes(): Hono {
  const api = new Hono();

  api.get('/recall', async (c) => {
    try {
      const project = param(c, 'project');
      const query = param(c, 'q');
      const res = await brain.recall({
        project,
        query,
        limit: intParam(c, 'limit', 1, 50),
        include_resolved: param(c, 'include_resolved') !== 'false',
        files: filesParam(c),
      });
      if (param(c, 'format') === 'markdown') {
        const md = renderBrief(res.lessons, res.sessions, {
          project,
          reason: query === null ? 'startup' : 'query',
          maxChars: intParam(c, 'max_chars', 200, 9500),
        });
        return c.text(md, 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      }
      return c.json(res);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/brief', async (c) => {
    try {
      const md = await brain.brief({
        project: param(c, 'project'),
        query: param(c, 'q'),
        reason: param(c, 'reason') ?? 'startup',
        max_chars: intParam(c, 'max_chars', 200, 9500),
        limit: intParam(c, 'limit', 1, 50),
        files: filesParam(c),
        known_rule_ids: param(c, 'rule_ids')?.split(',').filter((x) => /^[0-9a-f]{8}$/.test(x)),
        session_key: param(c, 'session_key'),
        model: param(c, 'model'),
        harness: param(c, 'harness'),
        agent_type: param(c, 'agent_type'),
      });
      return c.text(md, 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/lessons', async (c) => {
    try {
      const res = await brain.recall({
        project: param(c, 'project'),
        query: param(c, 'q'),
        limit: intParam(c, 'limit', 1, 50) ?? 25,
        include_resolved: param(c, 'include_resolved') !== 'false',
        include_sessions: false,
      });
      return c.json({ project: res.project, lessons: res.lessons });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/lessons', async (c) => {
    const parsed = NewLessonSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.addLesson(parsed.data), 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  // Consolidation is proposed by anyone with the token and decided by a person.
  // There is no MCP tool for it.
  api.post('/hook/tool-failure', async (c) => {
    const parsed = FailureInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.toolFailure(parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/skills', async (c) => {
    try {
      return c.json({ skills: await brain.skills(param(c, 'project')) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/consolidate', requireOwner, async (c) => {
    const body = (await readJson(c)) as { project?: string | null } | undefined;
    try {
      return c.json({ proposals: await brain.proposeConsolidation(body?.project ?? null) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/proposals', requireOwner, async (c) => {
    const status = param(c, 'status') ?? 'proposed';
    if (!['proposed', 'applied', 'rejected'].includes(status)) return c.json({ error: 'status must be proposed, applied or rejected' }, 400);
    try {
      return c.json({ proposals: await brain.proposals(status) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/proposals/:id/:decision', requireOwner, async (c) => {
    const id = c.req.param('id');
    const decision = c.req.param('decision');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    if (decision !== 'apply' && decision !== 'reject') return c.json({ error: 'apply or reject' }, 400);
    try {
      return c.json(await brain.decideProposal(id, decision));
    } catch (err) {
      return fail(c, err);
    }
  });

  // Anthropic's memory tool, backed by Watchtower. Writes carry the same
  // redaction and injection check as lessons, and browser origins are
  // refused by rejectCrossOrigin like every other write.
  // Handoffs between agents: one record per task, atomic claims, and an
  // append-only coordination log. Text is redacted and injection-checked.
  // Guards (enforcement). The hook endpoint is hot and must be fast; it
  // fails open on the client, so an error here never blocks a tool call.
  api.post('/hook/pre-tool', async (c) => {
    const parsed = PreToolInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.preTool(parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/guards', async (c) => {
    try {
      return c.json({ guards: await brain.guards(param(c, 'project')) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/guards', requireOwner, async (c) => {
    const parsed = GuardInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.createGuard(parsed.data), 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.patch('/guards/:id', requireOwner, async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    const parsed = GuardPatchSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.updateGuard(id, parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/guards/report', requireOwner, async (c) => {
    try {
      return c.json({ rows: await brain.guardReport(intParam(c, 'days', 1, 365) ?? 30) });
    } catch (err) {
      return fail(c, err);
    }
  });

  // The ledger: what each agent was told, and revocation.
  api.get('/lessons/:id/exposure', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    try {
      return c.json(await brain.exposure(id));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/lessons/:id/revoke', requireOwner, async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    const body = (await readJson(c)) as { reason?: unknown } | undefined;
    if (typeof body?.reason !== 'string') return c.json({ error: 'reason is required' }, 400);
    try {
      return c.json(await brain.revoke(id, body.reason));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/revocations', async (c) => {
    try {
      return c.json({ revocations: await brain.revocations(param(c, 'project')) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/ledger/sessions/:key', async (c) => {
    try {
      return c.json(await brain.sessionLedger(decodeURIComponent(c.req.param('key'))));
    } catch (err) {
      return fail(c, err);
    }
  });

  // Portable Agent Memory v1 (docs/memory-format.md).
  api.get('/export', async (c) => {
    try {
      return c.json(await brain.exportMemory(param(c, 'project')), 200, { 'Content-Disposition': 'attachment; filename="watchtower-memory.json"' });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/import', async (c) => {
    try {
      return c.json(await brain.importMemory(await readJson(c), param(c, 'project')));
    } catch (err) {
      return fail(c, err);
    }
  });

  // The memory benchmark.
  api.post('/bench/tasks', async (c) => {
    const parsed = BenchTaskInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.benchAddTask(parsed.data), 201);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/bench/tasks', async (c) => {
    try {
      return c.json({ tasks: await brain.benchTasks() });
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/bench/tasks/:id/brief', async (c) => {
    try {
      return c.text(await brain.benchBrief(c.req.param('id'), param(c, 'model'), param(c, 'harness')), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/bench/runs', async (c) => {
    const parsed = BenchRunInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.benchRecordRun(parsed.data), 201);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/bench/report', async (c) => {
    try {
      const r = await brain.benchReport(intParam(c, 'days', 1, 3650) ?? 90);
      if (param(c, 'format') === 'markdown') return c.text(renderReport(summarize(r.rows), { days: intParam(c, 'days', 1, 3650) ?? 90, tasks: r.tasks, generated: new Date() }), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      return c.json({ ...r, summary: summarize(r.rows) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/handoffs', async (c) => {
    const parsed = HandoffInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.createHandoff(parsed.data), 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/handoffs', async (c) => {
    try {
      return c.json({ handoffs: await brain.handoffs(param(c, 'project'), param(c, 'status') ?? 'active') });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/handoffs/:id', async (c) => {
    try {
      const r = await brain.handoff(c.req.param('id'));
      if (param(c, 'format') === 'markdown') return c.text(renderHandoff(r.handoff, r.log), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      return c.json(r);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/handoffs/:id/actions', async (c) => {
    const parsed = HandoffActionSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.transitionHandoff(c.req.param('id'), parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/coordination', async (c) => {
    try {
      return c.json({ log: await brain.coordination(param(c, 'project'), intParam(c, 'limit', 1, 500) ?? 100) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/memory', async (c) => {
    const parsed = MemoryInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.memory(parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/intent', async (c) => {
    const parsed = IntentInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      const r = await brain.intent(parsed.data);
      if (param(c, 'format') === 'markdown') return c.text(r.markdown, 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      return c.json(r);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/lessons/:id/evidence', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    try {
      return c.json(await brain.evidence(id));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.post('/lessons/stale', requireOwner, async (c) => {
    const parsed = z.object({ ids: z.array(z.uuid()).min(1).max(500), reason: z.string().min(3).max(300) }).safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.markStale(parsed.data.ids, parsed.data.reason));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.patch('/lessons/:id', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    const parsed = LessonPatchSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.updateLesson(id, parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/sessions/:key', async (c) => {
    try {
      const row = await brain.getSession(decodeURIComponent(c.req.param('key')));
      return row === null ? c.json({ error: 'not found' }, 404) : c.json(row);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/turns', async (c) => {
    const since = param(c, 'since');
    const parsed = TurnSearchSchema.safeParse({
      query: param(c, 'q'),
      category: param(c, 'category'),
      project: param(c, 'project'),
      role: param(c, 'role'),
      since: since !== null && !Number.isNaN(Date.parse(since)) ? new Date(since).toISOString() : null,
      limit: intParam(c, 'limit', 1, 500),
    });
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json({ turns: await brain.searchTurns(parsed.data) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/turns/stats', async (c) => {
    try {
      return c.json({ categories: await brain.turnStats(param(c, 'project'), intParam(c, 'days', 1, 3650) ?? 30) });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.patch('/turns/:id', async (c) => {
    const id = c.req.param('id');
    if (!z.uuid().safeParse(id).success) return c.json({ error: 'id must be a uuid' }, 400);
    const parsed = z.object({ category: z.enum(TURN_CATEGORIES) }).safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.relabelTurn(id, parsed.data.category));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.delete('/sessions/:key', async (c) => {
    try {
      return c.json(await brain.forgetSession(decodeURIComponent(c.req.param('key'))));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/rules', async (c) => {
    try {
      const target = param(c, 'target') === 'cursor' ? 'cursor' : 'markdown';
      return c.text(await brain.rules(param(c, 'project'), target), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/gating', requireOwner, async (c) => {
    try {
      return c.json(await brain.gatingReport(intParam(c, 'days', 1, 3650) ?? 90));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/gating/profiles', async (c) => {
    try {
      return c.json({ profiles: await brain.profiles() });
    } catch (err) {
      return fail(c, err);
    }
  });

  // Setting a profile changes what every agent is shown: a human decision.
  // There is deliberately no MCP tool for it.
  api.put('/gating/profiles', requireOwner, async (c) => {
    const parsed = ProfileInputSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: 'Validation failed', issues: z.treeifyError(parsed.error) }, 400);
    try {
      return c.json(await brain.setProfile(parsed.data));
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/digest', async (c) => {
    try {
      const d = await brain.digest(param(c, 'project'), intParam(c, 'days', 1, 365) ?? 7);
      if (param(c, 'format') === 'markdown') return c.text(renderDigest(d), 200, { 'Content-Type': 'text/markdown; charset=utf-8' });
      return c.json(d);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/stats', async (c) => {
    try {
      return c.json(await brain.stats(param(c, 'project')));
    } catch (err) {
      return fail(c, err);
    }
  });

  return api;
}
