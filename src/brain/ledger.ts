/**
 * The ledger, revocation notices, and Portable Agent Memory (PAM) v1.
 *
 * As agents gain continual learning (memory that vendors consolidate, or
 * learning in the weights), what an agent was told stops being something
 * a person can see by opening a file. The hedge is a ledger: for every
 * lesson, which sessions, models and harnesses were shown it, on what
 * evidence. When a lesson turns out wrong it is revoked, and the record of
 * how far it reached says who may still carry it. Briefs in the project
 * then carry a factual withdrawal notice for a while.
 *
 * PAM v1 is a vendor-neutral JSON format for moving lessons between memory
 * systems with their provenance and evidence. It is a proposal (see
 * docs/memory-format.md) for the standards work the roadmap points at; it
 * never carries transcripts or turns.
 *
 * Pure: rendering, the schema, building and reading documents.
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { stripInvisible } from './sanitize.js';

export const NOTICE_DAYS = 14;

export interface Revocation {
  id: string;
  lesson_id: string;
  project_slug: string | null;
  title: string;
  reason: string;
  revoked_by: string;
  sessions_shown: number;
  models: string[];
  notify_until: string;
  at: string;
}

export interface Exposure {
  shown: number;
  withheld: number;
  sessions: number;
  first_at: string | null;
  last_at: string | null;
  by_model: Record<string, number>;
  by_channel: Record<string, number>;
  by_harness: Record<string, number>;
}

const one = (s: string, n: number) => {
  const t = stripInvisible(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

export const shortLesson = (id: string) => id.replace(/-/g, '').slice(0, 8);

/** The brief's notice: withdrawn lessons that agents here were shown. */
export function renderRevocationNotice(rs: Revocation[], now = new Date(), max = 3): string {
  const live = rs.filter((r) => r.sessions_shown > 0 && Date.parse(r.notify_until) > now.getTime()).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, max);
  if (live.length === 0) return '';
  return [
    '### Withdrawn lessons',
    ...live.map((r) => `- Watchtower earlier said "${one(r.title, 160)}" [wt:${shortLesson(r.lesson_id)}]. It was withdrawn on ${r.at.slice(0, 10)}: ${one(r.reason, 200).replace(/[.!?…]+$/, '')}. Anything copied from it into notes or rules no longer holds.`),
  ].join('\n');
}

/** A one-paragraph account of a lesson's reach, for the CLI and MCP. */
export function renderExposure(title: string, e: Exposure): string {
  if (e.shown === 0) return `"${one(title, 120)}" has not been shown to any session${e.withheld > 0 ? ` (withheld ${e.withheld} times in the control arm)` : ''}.`;
  const list = (o: Record<string, number>) => Object.entries(o).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
  return `"${one(title, 120)}" was shown in ${e.sessions} session${e.sessions === 1 ? '' : 's'} (${e.shown} times) between ${e.first_at?.slice(0, 10)} and ${e.last_at?.slice(0, 10)}. Models: ${list(e.by_model)}. Harnesses: ${list(e.by_harness)}. Channels: ${list(e.by_channel)}.${e.withheld > 0 ? ` Withheld ${e.withheld} times in the control arm.` : ''}`;
}

// ── Portable Agent Memory v1 ────────────────────────────────────────────

export const PAM_FORMAT = 'portable-agent-memory';
export const PAM_VERSION = '1.0';

const Counts = z.record(z.string().max(100), z.number().int().nonnegative());

export const PamRecord = z.object({
  id: z.string().max(100).describe('Stable id in the exporting system'),
  kind: z.enum(['error', 'dead_end', 'fix', 'correction', 'insight']).describe('error: a failure and its fix; dead_end: an approach that did not work; fix: what worked; correction: what a human asked for; insight: anything else'),
  statement: z.string().min(4).max(400).describe('The lesson, one factual sentence'),
  status: z.enum(['open', 'resolved']),
  tried: z.string().max(600).nullable().optional(),
  resolution: z.string().max(800).nullable().optional(),
  applies_to: z
    .object({ project: z.string().max(200).nullable().optional(), files: z.array(z.string().max(300)).max(20).optional(), error_type: z.string().max(120).nullable().optional() })
    .optional(),
  provenance: z.object({
    origin: z.string().max(40).describe('extractor | analyzer | agent | human | native | imported'),
    agent: z.string().max(60).nullable().optional(),
    model: z.string().max(200).nullable().optional(),
    approved_at: z.string().nullable().optional(),
    approved_by: z.string().max(80).nullable().optional(),
  }),
  evidence: z.object({
    sessions: z.number().int().nonnegative(),
    first_seen: z.string(),
    last_seen: z.string(),
    regressed: z.boolean().optional(),
    sources: Counts.optional().describe('sessions per harness'),
    models: Counts.optional().describe('sessions per model'),
  }),
  content_sha256: z.string().regex(/^[0-9a-f]{64}$/).describe('sha256 of kind, statement, tried and resolution, see canonicalRecord'),
});
export type PamRecord = z.infer<typeof PamRecord>;

export const PamDocument = z.object({
  format: z.literal(PAM_FORMAT),
  version: z.string().regex(/^1\.\d+$/),
  generator: z.string().max(100),
  exported_at: z.string(),
  scope: z.object({ project: z.string().max(200).nullable() }),
  records: z.array(PamRecord).max(5000),
  revocations: z.array(z.object({ id: z.string().max(100), statement: z.string().max(400), reason: z.string().max(1000), at: z.string() })).max(5000).default([]),
});
export type PamDocument = z.infer<typeof PamDocument>;

export function canonicalRecord(r: Pick<PamRecord, 'kind' | 'statement' | 'tried' | 'resolution'>): string {
  return JSON.stringify([r.kind, r.statement, r.tried ?? null, r.resolution ?? null]);
}

export const recordHash = (r: Parameters<typeof canonicalRecord>[0]) => createHash('sha256').update(canonicalRecord(r)).digest('hex');

export interface ExportLesson {
  id: string;
  project_slug: string | null;
  kind: string;
  title: string;
  status: string;
  attempted: string | null;
  resolution: string | null;
  error_type: string | null;
  files?: string[];
  origin: string;
  agent_name?: string | null;
  agent_model?: string | null;
  approved_at?: string | null;
  approved_by?: string | null;
  session_count: number;
  first_seen_at: string;
  last_seen_at: string;
  regressed: boolean;
}

export function buildPam(input: {
  project: string | null;
  generator: string;
  lessons: ExportLesson[];
  evidence: Map<string, { sources: Record<string, number>; models: Record<string, number> }>;
  revocations: Revocation[];
  now?: Date;
}): PamDocument {
  const kinds = new Set(['error', 'dead_end', 'fix', 'correction', 'insight']);
  const records: PamRecord[] = [];
  for (const l of input.lessons) {
    if (l.status === 'dismissed' || l.status === 'superseded' || !kinds.has(l.kind)) continue;
    const base = { kind: l.kind as PamRecord['kind'], statement: one(l.title, 400), tried: l.attempted, resolution: l.resolution };
    if (base.statement.length < 4) continue;
    const ev = input.evidence.get(l.id);
    records.push({
      id: l.id,
      ...base,
      status: l.status === 'resolved' ? 'resolved' : 'open',
      applies_to: { project: l.project_slug, files: (l.files ?? []).slice(0, 20), error_type: l.error_type },
      provenance: { origin: l.origin, agent: l.agent_name ?? null, model: l.agent_model ?? null, approved_at: l.approved_at ?? null, approved_by: l.approved_by ?? null },
      evidence: { sessions: l.session_count, first_seen: l.first_seen_at, last_seen: l.last_seen_at, regressed: l.regressed, ...(ev !== undefined ? { sources: ev.sources, models: ev.models } : {}) },
      content_sha256: recordHash(base),
    });
  }
  return {
    format: PAM_FORMAT,
    version: PAM_VERSION,
    generator: input.generator,
    exported_at: (input.now ?? new Date()).toISOString(),
    scope: { project: input.project },
    records,
    revocations: input.revocations.map((r) => ({ id: r.lesson_id, statement: r.title, reason: r.reason, at: r.at })),
  };
}

export interface ImportCandidate {
  kind: PamRecord['kind'];
  title: string;
  attempted?: string;
  resolution?: string;
  error_type?: string;
  status: 'open' | 'resolved';
}

/**
 * Read a document for import. Records whose hash does not match their
 * content are dropped (altered in transit), as are records the document
 * itself revokes. What remains goes through the normal lesson path.
 */
export function readPam(raw: unknown): { doc: PamDocument; candidates: ImportCandidate[]; dropped: Array<{ id: string; why: string }> } {
  const doc = PamDocument.parse(raw);
  const revoked = new Set(doc.revocations.map((r) => r.id));
  const dropped: Array<{ id: string; why: string }> = [];
  const candidates: ImportCandidate[] = [];
  for (const r of doc.records) {
    if (revoked.has(r.id)) {
      dropped.push({ id: r.id, why: 'revoked in the document' });
      continue;
    }
    if (recordHash(r) !== r.content_sha256) {
      dropped.push({ id: r.id, why: 'content does not match content_sha256' });
      continue;
    }
    candidates.push({
      kind: r.kind,
      title: r.statement,
      ...(r.tried ? { attempted: r.tried } : {}),
      ...(r.resolution ? { resolution: r.resolution } : {}),
      ...(r.applies_to?.error_type ? { error_type: r.applies_to.error_type } : {}),
      status: r.status,
    });
  }
  return { doc, candidates, dropped };
}

/** The JSON Schema of a PAM v1 document, for other implementations. */
export function pamJsonSchema(): unknown {
  return z.toJSONSchema(PamDocument, { target: 'draft-2020-12' });
}
