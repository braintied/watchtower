/**
 * Watchtower: Session Analyzer (optional, model-agnostic)
 *
 * Triggered by: watchtower/coding-session.received
 *
 * Capture and the deterministic brain never need this. It adds, when a
 * provider is configured (src/providers/):
 *
 *   with an LLM       title, summary, category, decisions, and better
 *                     lessons: it rewrites the extractor's raw findings
 *                     into reusable sentences and adds what regexes miss
 *   with an embedder  chunk and session embeddings, and lesson embeddings
 *                     so recall is semantic, not only full-text
 *
 * Claude Code fires Stop at the end of every turn, so the function is
 * debounced per session and skips a transcript it already analyzed.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Inngest } from 'inngest';
import { fingerprintText } from '../brain/fingerprint.js';
import { recordLessons } from '../brain/service.js';
import { queryWatchtower } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { redactSecrets } from '../lib/redact.js';
import { getEmbedder, toPgVector, type EmbedProvider } from '../providers/embed.js';
import { getLlm } from '../providers/llm.js';
import { TURN_CATEGORIES } from '../brain/classify.js';

interface SessionRow {
  id: string;
  session_key: string;
  project_slug: string | null;
  files_touched: string[] | null;
  tools_used: string[] | null;
  content_hash: string | null;
  analyzed_hash: string | null;
  metadata: { raw_content?: string; [key: string]: unknown } | null;
}

interface LessonRow {
  id: string;
  fingerprint: string;
  kind: string;
  title: string;
  attempted: string | null;
  resolution: string | null;
  status: string;
}

const CHARS_PER_CHUNK = 2000;
const CHARS_OVERLAP = 200;
const MAX_CHUNKS = 40;

export function chunkContent(content: string): string[] {
  if (content.length <= CHARS_PER_CHUNK) return [content];
  const chunks: string[] = [];
  let offset = 0;
  while (offset < content.length && chunks.length < MAX_CHUNKS) {
    const end = Math.min(offset + CHARS_PER_CHUNK, content.length);
    chunks.push(content.slice(offset, end));
    if (end >= content.length) break;
    offset = end - CHARS_OVERLAP;
  }
  return chunks;
}

export const AnalysisSchema = z.object({
  title: z.string().describe('5-10 words, the primary task accomplished'),
  summary: z.string().describe('2-3 sentences: what was built, fixed, or explored; key files and decisions'),
  category: z.enum(['feature', 'bugfix', 'refactor', 'debug', 'docs', 'config', 'exploration']),
  decisions: z
    .array(z.object({ decision: z.string(), reasoning: z.string(), context: z.string() }))
    .max(5)
    .describe('Key technical decisions; empty if none'),
  refined: z
    .array(
      z.object({
        id: z.string().describe('id of a candidate lesson from the list'),
        keep: z.boolean().describe('false if the candidate is noise a future session does not need'),
        title: z.string().describe('one specific, reusable sentence'),
        resolution: z.string().nullable().describe('what worked, if the transcript shows it'),
      }),
    )
    .describe('One entry per candidate lesson'),
  new_lessons: z
    .array(
      z.object({
        kind: z.enum(['dead_end', 'fix', 'correction', 'insight']),
        title: z.string().describe('one specific, reusable sentence a future agent on this repo should know'),
        attempted: z.string().nullable(),
        resolution: z.string().nullable(),
      }),
    )
    .max(5)
    .describe('Lessons the candidates missed; empty if none'),
});

export const TurnLabelsSchema = z.object({
  labels: z.array(
    z.object({
      id: z.string(),
      category: z.enum(TURN_CATEGORIES).describe('the main subject'),
      categories: z.array(z.enum(TURN_CATEGORIES)).max(3).describe('every subject that clearly applies, including the main one'),
    }),
  ),
});

const TURN_PROMPT = `Label each message a person sent to an AI assistant by subject:
personal (their life outside work: family, health, feelings, leisure),
business (customers, money, the company, market, hiring, legal),
code (the software: files, errors, tests, builds, APIs, tools),
planning (what to do and when: steps, priorities, deadlines),
idea (what could be: proposals, "what if", things to explore),
other (acknowledgements, too short to tell).
Never use "agent" (that is for the assistant's own actions). Return one label per id.`;

const SYSTEM_PROMPT = `You analyze transcripts of AI coding-agent sessions for Watchtower, a memory that stops future sessions repeating failed approaches.

Return the requested JSON. For lessons:
- A lesson is something a future agent working on the same repository should know BEFORE it starts: an approach that fails and why, the real cause of an error, a fix that worked, a constraint or preference the human stated.
- Be specific: name the file, command, setting or API. "Raising the Playwright timeout does not fix the auth.spec.ts flake; the form waits on the feature-flag fetch" is a lesson. "Debugging can be hard" is not.
- Mark a candidate keep=false when it is incidental noise (a transient typo, a one-off missing file the agent created a moment later).
- Never include secrets, tokens, or personal data.`;

async function embedLessons(embedder: EmbedProvider, project: string | null): Promise<number> {
  let q = queryWatchtower('lessons')
    .select('id, title, attempted, resolution, error_type, embedding_model')
    .not('status', 'in', '(dismissed,superseded)')
    .or(`embedding_model.is.null,embedding_model.neq.${embedder.id}`)
    .order('last_seen_at', { ascending: false })
    .limit(64);
  q = project === null ? q.is('project_slug', null) : q.eq('project_slug', project);
  const { data, error } = await q;
  if (error !== null) throw new Error(`load lessons to embed: ${error.message}`);
  const rows = (data ?? []) as Array<{ id: string; title: string; attempted: string | null; resolution: string | null; error_type: string | null }>;
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(
    rows.map((r) => [r.error_type, r.title, r.attempted, r.resolution].filter((x) => x !== null && x !== '').join('\n')),
    'document',
  );
  let n = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const v = vectors[i];
    if (row === undefined || v === undefined) continue;
    const { error: upErr } = await queryWatchtower('lessons').update({ embedding: toPgVector(v), embedding_model: embedder.id }).eq('id', row.id);
    if (upErr === null) n++;
  }
  return n;
}

type Duration = `${number}${'s' | 'm' | 'h'}`;
function debouncePeriod(): Duration {
  const v = process.env.WATCHTOWER_ANALYZE_DEBOUNCE;
  return v !== undefined && /^\d+[smh]$/.test(v) ? (v as Duration) : '2m';
}

export function createSessionAnalyzer(client: Inngest) {
  return client.createFunction(
    {
      id: 'watchtower/session-analyzer',
      name: 'Watchtower: Session Analyzer',
      triggers: [{ event: 'watchtower/coding-session.received' }],
      // Wait for a quiet period: a Stop per turn must not mean an
      // analysis per turn. Runs at most 15 minutes after the first event.
      // WATCHTOWER_ANALYZE_DEBOUNCE shortens it for tests ("5s").
      debounce: { key: 'event.data.session_id', period: debouncePeriod(), timeout: '15m' },
      concurrency: [{ limit: 2 }],
      retries: 2,
    },
    async ({ event, step }) => {
      const sessionId = String((event.data as { session_id?: unknown }).session_id ?? '');
      const llm = getLlm();
      const embedder = getEmbedder();
      if (llm === null && embedder === null) {
        return { status: 'skip', reason: 'no model provider configured (capture and the deterministic brain do not need one)' };
      }

      const session = await step.run('fetch-session', async () => {
        const { data, error } = await queryWatchtower('coding_sessions')
          .select('id, session_key, project_slug, files_touched, tools_used, content_hash, analyzed_hash, metadata')
          .eq('id', sessionId)
          .single();
        if (error !== null) throw new Error(`Failed to fetch session: ${error.message}`);
        return data as SessionRow;
      });

      if (session.content_hash !== null && session.content_hash === session.analyzed_hash) {
        return { status: 'skip', reason: 'transcript unchanged since last analysis', session_id: sessionId };
      }
      const raw = session.metadata?.raw_content;
      if (typeof raw !== 'string' || raw.length === 0) {
        return { status: 'skip', reason: 'no content', session_id: sessionId };
      }
      const content = redactSecrets(raw).redacted;
      const project = session.project_slug;

      const chunksCreated = await step.run('embed-chunks', async () => {
        if (embedder === null) return 0;
        const chunks = chunkContent(content);
        const vectors = await embedder.embed(chunks, 'document');
        const rows = chunks.map((chunk, i) => ({
          session_id: session.id,
          chunk_index: i,
          content: chunk,
          content_hash: createHash('sha256').update(chunk).digest('hex'),
          embedding: toPgVector(vectors[i] ?? []),
          embedding_model: embedder.id,
        }));
        // Re-analysis of a longer transcript replaces the chunks, it does
        // not collide with them (the old insert failed on the unique key).
        const { error } = await queryWatchtower('session_chunks').upsert(rows, { onConflict: 'session_id,chunk_index' });
        if (error !== null) throw new Error(`upsert chunks: ${error.message}`);
        await queryWatchtower('session_chunks').delete().eq('session_id', session.id).gte('chunk_index', chunks.length);
        return rows.length;
      });

      const analysis = await step.run('analyze', async () => {
        if (llm === null) return null;
        const { data } = await queryWatchtower('lesson_sightings')
          .select('lessons(id, fingerprint, kind, title, attempted, resolution, status)')
          .eq('session_id', session.id);
        const candidates = ((data ?? []) as unknown as Array<{ lessons: LessonRow | null }>)
          .map((r) => r.lessons)
          .filter((l): l is LessonRow => l !== null);
        const files = (session.files_touched ?? []).slice(0, 30).join('\n');
        const prompt = [
          `Repository: ${project ?? 'unknown'}`,
          files !== '' ? `Files touched:\n${files}` : '',
          `Candidate lessons found by pattern matching (refine each by id):\n${JSON.stringify(
            candidates.map((c) => ({ id: c.id, kind: c.kind, title: c.title, attempted: c.attempted, resolution: c.resolution })),
          )}`,
          `Transcript (roles in brackets; tool_error lines are errors that came back):\n${content.slice(0, 60_000)}`,
        ]
          .filter((s) => s !== '')
          .join('\n\n');
        const result = await llm.json(SYSTEM_PROMPT, prompt, AnalysisSchema, 4096);
        return { result, candidates };
      });

      const lessonsWritten = await step.run('write-lessons', async () => {
        if (analysis === null) return 0;
        const { result, candidates } = analysis;
        const byId = new Map(candidates.map((c) => [c.id, c]));
        let n = 0;
        for (const r of result.refined) {
          const c = byId.get(r.id);
          if (c === undefined) continue;
          const update: Record<string, unknown> = r.keep
            ? {
                title: redactSecrets(r.title).redacted,
                // Marks the wording as refined so the extractor keeps it.
                origin: 'analyzer',
                ...(r.resolution !== null ? { resolution: redactSecrets(r.resolution).redacted } : {}),
              }
            : { status: 'dismissed', metadata: { dismissed_by: 'analyzer' } };
          // Never touch a lesson a human already edited or dismissed.
          const { error } = await queryWatchtower('lessons').update(update).eq('id', c.id).neq('origin', 'human').neq('status', 'dismissed');
          if (error === null) n++;
        }
        const fresh = result.new_lessons.map((l) => ({
          kind: l.kind === 'insight' ? ('fix' as const) : l.kind,
          fingerprint: fingerprintText(project, l.kind, l.title),
          title: l.title,
          error_type: null,
          example: l.title,
          attempted: l.attempted,
          resolution: l.resolution,
          status: l.resolution !== null ? ('resolved' as const) : ('open' as const),
          confidence: 0.75,
          turn_index: 0,
          tool: null,
        }));
        n += await recordLessons(session.id, project, fresh, 'analyzer');
        return n;
      });

      const relabelled = await step.run('label-turns', async () => {
        if (llm === null) return 0;
        // Only what the rules were unsure of; a human's label is never touched.
        const { data, error } = await queryWatchtower('turns')
          .select('id, text')
          .eq('session_id', session.id)
          .eq('role', 'user')
          .eq('classified_by', 'rules')
          .lt('confidence', 0.6)
          .order('ordinal', { ascending: true })
          .limit(60);
        if (error !== null || data === null || data.length === 0) return 0;
        const rows = data as Array<{ id: string; text: string }>;
        const result = await llm.json(TURN_PROMPT, JSON.stringify(rows.map((r) => ({ id: r.id, text: r.text.slice(0, 800) }))), TurnLabelsSchema, 2048);
        const ids = new Set(rows.map((r) => r.id));
        let n = 0;
        for (const l of result.labels) {
          if (!ids.has(l.id) || l.category === 'agent') continue;
          const categories = Array.from(new Set([l.category, ...l.categories.filter((c) => c !== 'agent')]));
          const { error: upErr } = await queryWatchtower('turns')
            .update({ category: l.category, categories, confidence: 0.85, classified_by: 'analyzer' })
            .eq('id', l.id)
            .eq('classified_by', 'rules');
          if (upErr === null) n++;
        }
        return n;
      });

      const embeddedLessons = await step.run('embed-lessons', async () => (embedder === null ? 0 : embedLessons(embedder, project)));

      await step.run('update-session', async () => {
        const update: Record<string, unknown> = { analyzed_at: new Date().toISOString(), analyzed_hash: session.content_hash };
        if (analysis !== null) {
          const a = analysis.result;
          update.title = redactSecrets(a.title).redacted;
          update.ai_summary = redactSecrets(a.summary).redacted;
          update.category = a.category;
          update.decisions = a.decisions;
        }
        if (embedder !== null) {
          const text = analysis !== null ? `${analysis.result.title}\n${analysis.result.summary}` : content.slice(0, 6000);
          const [v] = await embedder.embed([text], 'document');
          if (v !== undefined) {
            update.embedding = toPgVector(v);
            update.embedding_model = embedder.id;
          }
        }
        const { error } = await queryWatchtower('coding_sessions').update(update).eq('id', session.id);
        if (error !== null) throw new Error(`Failed to update session: ${error.message}`);
      });

      logger.info({ sessionId, chunksCreated, lessonsWritten, embeddedLessons, relabelled }, '[Watchtower/SessionAnalyzer] Session analyzed');
      return { status: 'complete', session_id: sessionId, chunks_created: chunksCreated, lessons_written: lessonsWritten, lessons_embedded: embeddedLessons, turns_relabelled: relabelled };
    },
  );
}
