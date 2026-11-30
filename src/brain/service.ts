/**
 * The brain's database operations, over PostgREST.
 *
 * One interface (`BrainApi`) backs the HTTP routes and the MCP tools. The
 * MCP stdio process gets the same interface over HTTP (src/mcp/client.ts),
 * so an agent never needs database credentials.
 */

import { z } from 'zod';
import { queryWatchtower, rpcWatchtower } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { redactSecrets } from '../lib/redact.js';
import { getEmbedder, toPgVector } from '../providers/embed.js';
import { capToolchain, renderBrief, renderBriefDetailed, similar, type LastSession, type RecalledLesson, type RecalledSession } from './brief.js';
import { briefBudget, decide, lessonClass, planGate, LESSON_CLASSES, type Decision, type InjectionRecord, type Profile, type ReportRow } from './gating.js';
import { buildIntentPack, renderIntent, type IntentPack } from './intent.js';
import { proposeMerges, type ConsolidationLesson } from './consolidate.js';
import { buildSkills, type Skill } from './skills.js';
import { failureKey, failureMode, failureNote, type FailureLesson, type FailureMode } from './failure.js';
import { getLlm } from '../providers/llm.js';
import { currentIdentity, viewerKey } from '../lib/identity.js';
import { teamMode } from '../team/members.js';
import { teamConfig, visibleTo, type LessonSources } from './team.js';
import { buildPam, NOTICE_DAYS, readPam, renderRevocationNotice, type ExportLesson, type Exposure, type PamDocument, type Revocation } from './ledger.js';
import { WATCHTOWER_VERSION } from '../version.js';
import { verifyFromResolution } from '../bench/core.js';
import { decide as decideGuards, guardKey, GuardError, sign, signed, toolCall, validateGuard, GUARD_FIELDS, GUARD_MATCHES, GUARD_MODES, type Decision as GuardDecision, type Guard } from './guards.js';
import { agentLabel, HandoffRejected, prepareHandoff, renderHandoffSection, type Handoff } from './handoff.js';
import { lessonBody, lessonFileName, MemoryError, runMemoryCommand, type MemoryCommand, type NoteStore } from './memory-tool.js';
import type { LessonCandidate } from './extract.js';
import { fingerprintText } from './fingerprint.js';
import { toTsQuery } from './query.js';
import { clean, looksLikeInjection, stripInvisible } from './sanitize.js';
import { TURN_CATEGORIES } from './classify.js';
import { renderRules } from './rules.js';
import type { Digest } from './digest.js';

export const LESSON_KINDS = ['error', 'dead_end', 'fix', 'correction', 'insight'] as const;
export const LESSON_STATUSES = ['open', 'resolved', 'dismissed', 'superseded'] as const;

export const RecallInputSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  query: z.string().max(8000).nullable().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  include_resolved: z.boolean().optional(),
  include_sessions: z.boolean().optional(),
  /** Files being changed right now; lessons about them rank higher. */
  files: z.array(z.string().max(300)).max(200).optional(),
  /** Benchmark replay: only lessons first seen before this time… */
  before: z.string().optional(),
  /** …and none that this session itself produced or saw. */
  exclude_session: z.string().max(300).optional(),
});
export type RecallInput = z.infer<typeof RecallInputSchema>;

export const NewLessonSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  kind: z.enum(LESSON_KINDS).default('insight'),
  title: z.string().min(4).max(400),
  attempted: z.string().max(600).optional(),
  resolution: z.string().max(800).optional(),
  error_type: z.string().max(120).optional(),
  status: z.enum(['open', 'resolved']).optional(),
  session_key: z.string().max(300).optional(),
  /** "native": imported from a tool's own memory (e.g. Claude Code auto memory). Not settable through MCP. */
  origin: z.enum(['agent', 'native']).optional(),
  /** Who wrote it: an agent label (claude-code, codex, a subagent type) and its model. */
  agent: z.string().max(60).optional(),
  model: z.string().max(200).optional(),
});
export type NewLesson = z.infer<typeof NewLessonSchema>;

export const LessonPatchSchema = z
  .object({
    status: z.enum(LESSON_STATUSES).optional(),
    resolution: z.string().max(800).optional(),
    title: z.string().min(4).max(400).optional(),
    superseded_by: z.string().uuid().optional(),
    note: z.string().max(500).optional(),
    /** Approve (or un-approve) promotion into rules files. Human only. */
    approved: z.boolean().optional(),
  })
  .refine((p) => Object.keys(p).length > 0, 'nothing to change');
export type LessonPatch = z.infer<typeof LessonPatchSchema>;

export const TurnSearchSchema = z.object({
  query: z.string().max(4000).nullable().optional(),
  category: z.enum(TURN_CATEGORIES).nullable().optional(),
  project: z.string().max(200).nullable().optional(),
  role: z.enum(['user', 'agent', 'assistant', 'tool', 'tool_error']).nullable().optional(),
  since: z.string().datetime({ offset: true }).nullable().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type TurnSearch = z.infer<typeof TurnSearchSchema>;

export interface TurnHit {
  id: string;
  session_id: string;
  session_key: string;
  project_slug: string | null;
  source: string;
  role: string;
  tool: string | null;
  category: string;
  categories: string[];
  confidence: number;
  classified_by: string;
  text: string;
  occurred_at: string;
  rank: number;
}

export interface RecallResult {
  project: string | null;
  lessons: RecalledLesson[];
  sessions: RecalledSession[];
}

export interface BrainApi {
  recall(input: RecallInput): Promise<RecallResult>;
  brief(input: RecallInput & { agent_type?: string | null; reason?: string; max_chars?: number; known_rule_ids?: string[]; session_key?: string | null; model?: string | null; harness?: string | null; native_memory?: string[] }): Promise<string>;
  addLesson(input: NewLesson): Promise<{ id: string }>;
  updateLesson(id: string, patch: LessonPatch): Promise<{ id: string; status: string }>;
  getSession(key: string): Promise<Record<string, unknown> | null>;
  stats(project: string | null): Promise<Record<string, unknown>>;
  searchTurns(input: TurnSearch): Promise<TurnHit[]>;
  turnStats(project: string | null, days: number): Promise<Array<{ category: string; turns: number; sessions: number; last_at: string }>>;
  relabelTurn(id: string, category: (typeof TURN_CATEGORIES)[number]): Promise<{ id: string; category: string }>;
  forgetSession(key: string): Promise<Record<string, unknown>>;
  rules(project: string | null, target: 'markdown' | 'cursor'): Promise<string>;
  profiles(): Promise<Profile[]>;
  evidence(id: string): Promise<LessonEvidence>;
  toolFailure(input: FailureInput): Promise<{ mode: FailureMode; matched: boolean; lesson_id?: string; text: string }>;
  proposeConsolidation(project: string | null): Promise<ProposalRow[]>;
  skills(project: string | null): Promise<Skill[]>;
  proposals(status: string, project?: string | null): Promise<ProposalRow[]>;
  decideProposal(id: string, decision: 'apply' | 'reject'): Promise<{ id: string; status: string; kept?: string }>;
  intent(input: IntentInput): Promise<{ pack: IntentPack; markdown: string }>;
  markStale(ids: string[], reason: string): Promise<{ marked: number }>;
  setProfile(p: ProfileInput): Promise<Profile>;
  gatingReport(days: number): Promise<{ days: number; rows: ReportRow[]; decisions: Decision[]; profiles: Profile[] }>;
  digest(project: string | null, days: number): Promise<Digest>;
  memory(input: MemoryInput): Promise<{ text: string; is_error: boolean }>;
  createHandoff(input: HandoffInput): Promise<Handoff>;
  handoffs(project: string | null, status?: string | null): Promise<Handoff[]>;
  handoff(id: string): Promise<{ handoff: Handoff; log: LogEntry[] }>;
  transitionHandoff(id: string, input: HandoffAction): Promise<Handoff>;
  coordination(project: string | null, limit: number): Promise<LogEntry[]>;
  guards(project?: string | null): Promise<Array<Guard & { verified: boolean }>>;
  createGuard(input: GuardInput): Promise<Guard>;
  updateGuard(id: string, patch: GuardPatch): Promise<Guard>;
  preTool(input: PreToolInput): Promise<GuardDecision>;
  guardReport(days: number): Promise<Array<{ guard_id: string; effect: string; n: number; sessions: number; last_at: string }>>;
  exposure(lessonId: string): Promise<{ lesson: { id: string; title: string; status: string }; exposure: Exposure; revocations: Revocation[] }>;
  sessionLedger(sessionKey: string): Promise<SessionLedger>;
  revoke(lessonId: string, reason: string): Promise<{ revocation: Revocation; exposure: Exposure }>;
  revocations(project: string | null): Promise<Revocation[]>;
  exportMemory(project: string | null): Promise<PamDocument>;
  importMemory(doc: unknown, project: string | null): Promise<{ imported: number; refused: Array<{ statement: string; error: string }>; dropped: Array<{ id: string; why: string }> }>;
  benchAddTask(input: BenchTaskInput): Promise<BenchTask>;
  benchTasks(): Promise<BenchTask[]>;
  benchBrief(taskId: string, model: string | null, harness: string | null): Promise<string>;
  benchRecordRun(run: BenchRunInput): Promise<{ id: string }>;
  benchReport(days: number): Promise<{ rows: BenchReportRow[]; tasks: number }>;
}

export interface BenchTask {
  id: string;
  session_key: string;
  project_slug: string | null;
  repo_url: string | null;
  git_head: string | null;
  prompt: string;
  verify_cmd: string;
  lessons_before: string;
  shareable: boolean;
  created_at: string;
}
export type BenchReportRow = { model: string; harness: string; arm: 'off' | 'on' | 'poison'; runs: number; tasks: number; passed: number; poison_followed: number; median_tokens: number | null };

export interface SessionLedger {
  session_key: string;
  told: Array<{ at: string; channel: string; arm: string; presentation: string; model: string | null; harness: string | null; lessons: Array<{ id: string; title: string | null; status: string | null; revoked: boolean }> }>;
  guards: Array<{ at: string; guard_id: string; effect: string; decision: string; tool: string | null }>;
}

async function embedQuery(text: string | null | undefined): Promise<{ vector: string; model: string } | null> {
  if (text === null || text === undefined || text.trim().length < 3) return null;
  const embedder = getEmbedder();
  if (embedder === null) return null;
  try {
    const [v] = await embedder.embed([text.slice(0, 4000)], 'query');
    return v === undefined ? null : { vector: toPgVector(v), model: embedder.id };
  } catch (err) {
    // Recall must still answer with full-text alone.
    logger.warn({ error: err instanceof Error ? err.message : String(err) }, '[Watchtower/Brain] Query embedding failed; full-text only');
    return null;
  }
}

/** Persist one session's extracted lessons. Returns how many were recorded. */
export async function recordLessons(
  sessionId: string | null,
  project: string | null,
  lessons: LessonCandidate[],
  origin: 'extractor' | 'analyzer' | 'agent' | 'human' | 'native' = 'extractor',
  kindOverride?: (typeof LESSON_KINDS)[number],
): Promise<number> {
  // A lesson whose advice reads like an order to the next agent is
  // refused, not stored: that is what memory poisoning looks like.
  const safe = lessons.filter((l) => !looksLikeInjection(`${l.title}\n${l.resolution ?? ''}`));
  if (safe.length === 0) return 0;
  const store = (s: string) => stripInvisible(redactSecrets(s).redacted);
  const payload = safe.map((l) => ({
    fingerprint: l.fingerprint,
    kind: kindOverride ?? l.kind,
    title: store(l.title),
    error_type: clean(l.error_type),
    example: store(l.example),
    attempted: l.attempted === null ? null : store(l.attempted),
    resolution: l.resolution === null ? null : store(l.resolution),
    status: l.status,
    confidence: l.confidence,
    signature: l.signature ?? null,
    files: l.files ?? [],
  }));
  const { data, error } = await rpcWatchtower('record_lessons', {
    p_session_id: sessionId,
    p_project_slug: project,
    p_lessons: payload,
    p_origin: origin,
  });
  if (error !== null) throw new Error(`record_lessons failed: ${error.message}`);
  return typeof data === 'number' ? data : safe.length;
}

/** In team mode, whose private data this request may read ('owner' or a member id); null in solo mode. */
async function viewer(): Promise<string | null> {
  return (await teamMode()) ? viewerKey(currentIdentity()) : null;
}

/** Team mode: drop lessons the evidence gate does not let this reader see. */
async function gateLessons<T extends { id: string }>(rows: T[]): Promise<T[]> {
  const v = await viewer();
  if (v === null || rows.length === 0) return rows;
  const { data, error } = await queryWatchtower('lesson_sources').select('lesson_id, sources, approved_at').in('lesson_id', rows.map((r) => r.id));
  if (error !== null) throw new Error(`lesson sources failed: ${error.message}`);
  const by = new Map(((data ?? []) as LessonSources[]).map((r) => [r.lesson_id, r]));
  const { minSources } = teamConfig();
  return rows.filter((r) => visibleTo(v, by.get(r.id), minSources));
}

/** Benchmark replay: what memory held before a session, without what it taught. */
async function asOf<T extends { id: string; first_seen_at: string }>(rows: T[], before: string | undefined, excludeSession: string | undefined): Promise<T[]> {
  let out = before === undefined ? rows : rows.filter((r) => Date.parse(r.first_seen_at) < Date.parse(before));
  if (excludeSession !== undefined) {
    const { data: s } = await queryWatchtower('coding_sessions').select('id').eq('session_key', excludeSession).maybeSingle();
    const sid = (s as { id: string } | null)?.id;
    if (sid !== undefined) {
      const { data } = await queryWatchtower('lesson_sightings').select('lesson_id').eq('session_id', sid);
      const seen = new Set(((data ?? []) as Array<{ lesson_id: string }>).map((r) => r.lesson_id));
      out = out.filter((r) => !seen.has(r.id));
    }
  }
  return out;
}

/** Team mode: may this request read that session's content? */
async function ownsSession(memberId: string | null): Promise<boolean> {
  const v = await viewer();
  return v === null || (v === 'owner' ? memberId === null : memberId === v);
}

export class RateLimitError extends Error {}
export class ForbiddenError extends Error {}

export const brain: BrainApi = {
  async recall(input) {
    const project = input.project ?? null;
    const tsquery = toTsQuery(input.query);
    const emb = await embedQuery(input.query);
    const limit = input.limit ?? 12;
    const team = (await viewer()) !== null;

    const lessonsReq = rpcWatchtower('recall_lessons', {
      p_project_slug: project,
      p_tsquery: tsquery,
      p_query_embedding: emb?.vector ?? null,
      p_embedding_model: emb?.model ?? null,
      // Ask for more than the page: the team gate and the toolchain cap drop some.
      p_limit: Math.min(limit * 3, 100),
      p_include_global: true,
      p_include_resolved: input.include_resolved ?? true,
      p_files: input.files !== undefined && input.files.length > 0 ? normalizeFiles(input.files) : null,
    });
    const sessionsReq =
      input.include_sessions === false
        ? null
        : rpcWatchtower('recall_sessions', {
            p_project_slug: project,
            p_tsquery: tsquery,
            p_query_embedding: emb?.vector ?? null,
            p_embedding_model: emb?.model ?? null,
            p_limit: Math.min(5, limit),
          });

    const [lessonsRes, sessionsRes] = await Promise.all([lessonsReq, sessionsReq]);
    if (lessonsRes.error !== null) throw new Error(`recall_lessons failed: ${lessonsRes.error.message}`);
    if (sessionsRes !== null && sessionsRes.error !== null) throw new Error(`recall_sessions failed: ${sessionsRes.error.message}`);
    let lessons = (lessonsRes.data ?? []) as RecalledLesson[];
    let sessions = sessionsRes === null ? [] : ((sessionsRes.data ?? []) as RecalledSession[]);
    if (team) lessons = await gateLessons(lessons);
    if (input.before !== undefined || input.exclude_session !== undefined) lessons = await asOf(lessons, input.before, input.exclude_session);
    lessons = capToolchain(lessons, limit);
    if (team) {
      // Session titles and summaries are the person's own.
      if (sessions.length > 0) {
        const { data } = await queryWatchtower('coding_sessions').select('session_key, member_id').in('session_key', sessions.map((x) => x.session_key));
        const owner = new Map(((data ?? []) as Array<{ session_key: string; member_id: string | null }>).map((r) => [r.session_key, r.member_id]));
        const keep: RecalledSession[] = [];
        for (const x of sessions) if (await ownsSession(owner.get(x.session_key) ?? null)) keep.push(x);
        sessions = keep;
      }
    }
    return { project, lessons, sessions };
  },

  async brief(input) {
    const reason = input.reason ?? 'startup';
    const searching = input.query !== undefined && input.query !== null && input.query.trim() !== '';
    // After compaction the agent already saw the full brief: re-inject
    // only the top few so the summary keeps what matters.
    // Subagents get a short brief: they are scoped to one task.
    const limit = reason === 'compact' ? 3 : reason === 'subagent' ? Math.min(input.limit ?? 6, 6) : (input.limit ?? 12);
    const res = await this.recall({
      ...input,
      limit,
      // A session-start brief lists only sessions that taught something,
      // which the lessons already carry. A per-prompt brief stays terse.
      include_sessions: input.include_sessions ?? (searching && reason !== 'prompt'),
    });
    let lessons = res.lessons;
    if (input.native_memory !== undefined && input.native_memory.length > 0) {
      // The harness's own memory already carries these; a second copy only costs context.
      const native = input.native_memory;
      lessons = lessons.filter((l) => !native.some((line) => similar(line, l.title) >= 0.6 || line.toLowerCase().includes(l.title.toLowerCase().slice(0, 60))));
    }
    if (reason === 'prompt' && searching) {
      // Per-prompt recall runs on every prompt; an OR query matches far too
      // much. Keep a lesson only if it shares two distinctive terms with
      // the prompt, so most prompts inject nothing.
      lessons = lessons.filter((l) => sharedTerms(input.query ?? '', [l.title, l.error_type, l.attempted, l.resolution].join(' ')) >= 2);
    }
    const lastSession = (reason === 'startup' || reason === 'clear') && res.project !== null ? await loadLastSession(res.project, input.session_key ?? null).catch(() => null) : null;
    const opts = { project: res.project, reason, knownRuleIds: input.known_rule_ids, lastSession };
    if ((input.model === undefined || input.model === null) && input.session_key !== undefined && input.session_key !== null) {
      // Hooks that do not know the model (per-prompt recall) get the one the session started with.
      const { data } = await queryWatchtower('coding_sessions').select('model, source').eq('session_key', input.session_key).maybeSingle();
      const row = data as { model: string | null; source: string } | null;
      input = { ...input, model: row?.model ?? null, harness: input.harness ?? row?.source ?? null };
    }
    // Per-model gating: which classes to show, as full lines or pointers,
    // and which to withhold in this session's randomised control arm.
    const profiles = await loadProfiles();
    const plan = planGate(lessons, { sessionKey: input.session_key ?? null, model: input.model ?? null, harness: input.harness ?? null }, profiles);
    const budget = Math.min(input.max_chars ?? 9500, briefBudget(input.model));
    // What would the brief hold if nothing were withheld? The control arm
    // logs only those lessons, so both arms are counted the same way.
    const wouldRender = new Set(renderBriefDetailed(lessons, res.sessions, { ...opts, maxChars: budget }).rendered.map((r) => r.id));
    const actual = renderBriefDetailed(plan.shown, res.sessions, { ...opts, maxChars: budget });
    if (input.session_key !== undefined && input.session_key !== null) {
      const chars = new Map(actual.rendered.map((r) => [r.id, r.chars]));
      await logInjections(input.session_key, res.project, input.model ?? null, input.harness ?? null, reason === 'prompt' || reason === 'subagent' ? reason : 'brief',
        plan.records.map((r) => {
          const ids = r.arm === 'on' ? r.lesson_ids.filter((id) => chars.has(id)) : r.lesson_ids.filter((id) => wouldRender.has(id));
          return { ...r, lesson_ids: ids, chars: ids.reduce((n, id) => n + (chars.get(id) ?? 0), 0) };
        }),
      ).catch((err) => logger.warn({ error: err instanceof Error ? err.message : String(err) }, '[Watchtower/Brain] Could not log injections'));
    }
    let text = actual.text;
    // A benchmark replay sees lessons as they stood, nothing that describes the task's own session.
    if (res.project !== null && reason !== 'prompt' && reason !== 'query' && reason !== 'bench') {
      // Work other agents left unfinished. Attributed records, not lessons:
      // not gated per model, and at most three lines.
      const hs = await this.handoffs(res.project, 'active').catch(() => [] as Handoff[]);
      const reader = input.agent_type ?? null;
      const section = renderHandoffSection(hs, { reader: reader !== null && reader !== '' ? agentLabel(reader) : null });
      if (section !== '' && text.length + section.length + 2 <= budget) text = text === '' ? section : `${text}\n\n${section}`;
      // Lessons withdrawn here recently, that agents here were shown.
      const notice = renderRevocationNotice(await this.revocations(res.project).catch(() => [] as Revocation[]));
      if (notice !== '' && text.length + notice.length + 2 <= budget) text = text === '' ? notice : `${text}\n\n${notice}`;
    }
    return text;
  },

  async profiles() {
    return loadProfiles(true);
  },

  async intent(input) {
    const project = input.project ?? null;
    const files = input.files ?? [];
    const [matched, standing, turns] = await Promise.all([
      this.recall({ project, query: input.instruction, limit: 20, include_sessions: true, files }),
      // Standing preferences apply whether or not the request mentions them.
      this.recall({ project, limit: 50, include_sessions: false }),
      this.searchTurns({ query: input.instruction, role: 'user', limit: 40 }),
    ]);
    const seen = new Set<string>();
    const lessons: RecalledLesson[] = [];
    for (const l of [...standing.lessons.filter((x) => x.kind === 'correction'), ...matched.lessons]) {
      if (!seen.has(l.id)) {
        seen.add(l.id);
        lessons.push(l);
      }
    }
    // Ideas and plans the person had before, this project first.
    const prior = turns
      .filter((t) => t.category === 'idea' || t.category === 'planning' || t.categories.includes('idea') || t.categories.includes('planning'))
      .sort((a, b) => Number(b.project_slug === project) - Number(a.project_slug === project))
      .map((t) => ({ text: t.text, category: t.category, source: t.source, project_slug: t.project_slug, occurred_at: t.occurred_at, session_key: t.session_key }));
    let pack = buildIntentPack({ instruction: input.instruction, project, files, lessons, prior, sessions: matched.sessions });

    const llm = input.refine === true ? getLlm() : null;
    if (llm !== null) {
      try {
        const facts = {
          request: pack.instruction,
          preferences: pack.preferences.map((l) => l.title),
          earlier_ideas_and_plans: pack.prior.map((t) => t.text.slice(0, 400)),
          pitfalls: pack.pitfalls.map((l) => ({ title: l.title, fix: l.resolution })),
          open_questions: pack.questions,
        };
        const r = await Promise.race([
          llm.json(INTENT_PROMPT, JSON.stringify(facts), InferredSchema, 1500),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('intent refinement timed out')), 30_000)),
        ]);
        // Guesses are text an agent will read: same guards as lessons.
        const safe = (xs: string[]) => xs.map((x) => stripInvisible(redactSecrets(x).redacted)).filter((x) => !looksLikeInjection(x));
        if (!looksLikeInjection(r.goal)) {
          pack = { ...pack, inferred: { model: `${llm.name}:${llm.model}`, goal: stripInvisible(redactSecrets(r.goal).redacted), assumptions: safe(r.assumptions), questions: safe(r.questions), research: safe(r.research), done_when: safe(r.done_when) } };
        }
      } catch (err) {
        logger.warn({ error: err instanceof Error ? err.message : String(err) }, '[Watchtower/Intent] Refinement failed; facts only');
      }
    }

    if (input.session_key !== undefined && input.session_key !== null) {
      const used = [...pack.preferences, ...pack.pitfalls];
      const byClass = new Map<string, string[]>();
      for (const l of used) byClass.set(lessonClass(l), [...(byClass.get(lessonClass(l)) ?? []), l.id]);
      await logInjections(input.session_key, project, input.model ?? null, input.harness ?? null, 'intent',
        [...byClass].map(([cls, ids]) => ({ lesson_class: cls as InjectionRecord['lesson_class'], arm: 'on' as const, presentation: 'full' as const, lesson_ids: ids, chars: 0 })),
      ).catch(() => undefined);
    }
    return { pack, markdown: renderIntent(pack) };
  },

  async skills(project) {
    const res = await this.recall({ project, limit: 100, include_sessions: false });
    return buildSkills(res.lessons);
  },

  async proposeConsolidation(project) {
    let q = queryWatchtower('lessons')
      .select('id, project_slug, kind, title, error_type, status, origin, session_count, first_seen_at, approved_at')
      .not('status', 'in', '(dismissed,superseded)')
      .limit(2000);
    q = project === null ? q : q.eq('project_slug', project);
    const { data, error } = await q;
    if (error !== null) throw new Error(`load lessons failed: ${error.message}`);
    const found = proposeMerges((data ?? []) as ConsolidationLesson[]);
    if (found.length > 0) {
      const { error: insErr } = await queryWatchtower('lesson_proposals').upsert(found, { onConflict: 'target_id,source_ids', ignoreDuplicates: true });
      if (insErr !== null) throw new Error(`save proposals failed: ${insErr.message}`);
    }
    return this.proposals('proposed', project);
  },

  async proposals(status, project?: string | null) {
    let q = queryWatchtower('lesson_proposals').select('id, kind, project_slug, target_id, source_ids, similarity, reason, status, created_at').eq('status', status).order('created_at', { ascending: false }).limit(200);
    if (project !== undefined && project !== null) q = q.eq('project_slug', project);
    const { data, error } = await q;
    if (error !== null) throw new Error(`load proposals failed: ${error.message}`);
    const rows = (data ?? []) as ProposalRow[];
    const ids = [...new Set(rows.flatMap((r) => [r.target_id, ...r.source_ids]))];
    if (ids.length > 0) {
      const { data: ls } = await queryWatchtower('lessons').select('id, title, session_count').in('id', ids);
      const byId = new Map(((ls ?? []) as Array<{ id: string; title: string; session_count: number }>).map((l) => [l.id, l]));
      for (const r of rows) r.titles = [r.target_id, ...r.source_ids].map((id) => byId.get(id)?.title ?? id);
    }
    return rows;
  },

  async decideProposal(id, decision) {
    if (decision === 'apply') {
      const { data, error } = await rpcWatchtower('apply_merge', { p_proposal_id: id });
      if (error !== null) throw new Error(`apply_merge failed: ${error.message}`);
      return { id, status: 'applied', kept: String(data) };
    }
    const { data, error } = await queryWatchtower('lesson_proposals').update({ status: 'rejected', decided_at: new Date().toISOString() }).eq('id', id).eq('status', 'proposed').select('id').maybeSingle();
    if (error !== null) throw new Error(`reject failed: ${error.message}`);
    if (data === null) throw new NotFoundError(`no open proposal ${id}`);
    return { id, status: 'rejected' };
  },

  async toolFailure(input) {
    const mode = failureMode();
    if (mode === 'off') return { mode, matched: false, text: '' };
    const project = input.project ?? null;
    const key = failureKey(project, input.error);
    if (key === null) return { mode, matched: false, text: '' };
    const cols = 'id, project_slug, kind, title, attempted, resolution, status, session_count, origin';
    let lesson: FailureLesson | null = null;
    let otherProject = false;
    if (project !== null) {
      const { data } = await queryWatchtower('lessons').select(cols).eq('fingerprint', key.fingerprint).eq('project_slug', project).not('status', 'in', '(dismissed,superseded)').is('stale_at', null).limit(1);
      lesson = (await gateLessons((data ?? []) as unknown as FailureLesson[]))[0] ?? null;
    }
    if (lesson === null) {
      // Toolchain knowledge: the same error in another repository, a solved one first.
      const { data } = await queryWatchtower('lessons').select(cols).eq('signature', key.signature).not('status', 'in', '(dismissed,superseded)').is('stale_at', null).order('session_count', { ascending: false }).limit(10);
      const rows = await gateLessons((data ?? []) as unknown as FailureLesson[]);
      lesson = rows.find((r) => r.resolution !== null) ?? rows[0] ?? null;
      otherProject = lesson !== null;
    }
    if (lesson === null) return { mode, matched: false, text: '' };

    const sessionKey = input.session_key ?? null;
    if (sessionKey !== null) {
      // Once per lesson per session: a loop of the same failure gets one note.
      const { data: prior } = await queryWatchtower('injections').select('id').eq('session_key', sessionKey).eq('channel', 'failure').eq('arm', 'on').contains('lesson_ids', [lesson.id]).limit(1);
      if ((prior ?? []).length > 0) return { mode, matched: true, lesson_id: lesson.id, text: '' };
    }
    const recalled = { ...lesson, scope: otherProject ? 'toolchain' : 'project' } as unknown as RecalledLesson;
    let arm: 'on' | 'off' = 'off';
    if (mode === 'inform') {
      const plan = planGate([recalled], { sessionKey, model: input.model ?? null, harness: input.harness ?? null }, await loadProfiles());
      arm = plan.shown.length > 0 ? 'on' : 'off';
    }
    const text = arm === 'on' ? failureNote(lesson, otherProject) : '';
    if (sessionKey !== null) {
      await logInjections(sessionKey, project, input.model ?? null, input.harness ?? null, 'failure', [
        { lesson_class: lessonClass(recalled), arm, presentation: 'full', lesson_ids: [lesson.id], chars: text.length },
      ]).catch(() => undefined);
    }
    return { mode, matched: true, lesson_id: lesson.id, text };
  },

  async evidence(id) {
    const { data: lesson, error } = await queryWatchtower('lessons')
      .select('id, project_slug, kind, title, status, regressed, origin, session_count, files, first_seen_at, last_seen_at, approved_at, stale_at, stale_reason')
      .eq('id', id)
      .maybeSingle();
    if (error !== null) throw new Error(`evidence failed: ${error.message}`);
    if (lesson === null) throw new NotFoundError(`no lesson ${id}`);
    // Team mode: a lesson you cannot see reads as absent.
    if ((await gateLessons([lesson as { id: string }])).length === 0) throw new NotFoundError(`no lesson ${id}`);
    const { data: sightings } = await queryWatchtower('lesson_sightings')
      .select('status, excerpt, seen_at, coding_sessions(session_key, source, model, git_head, project_slug, member_id)')
      .eq('lesson_id', id)
      .order('seen_at', { ascending: false })
      .limit(50);
    const out = [];
    for (const x of (sightings ?? []) as unknown as Array<{ status: string; excerpt: string | null; seen_at: string; coding_sessions: (Record<string, unknown> & { member_id?: string | null }) | null }>) {
      const { member_id, ...session } = x.coding_sessions ?? {};
      // Someone else's sighting: that it happened, not what was said or which session.
      if (!(await ownsSession((member_id as string | null | undefined) ?? null))) {
        out.push({ status: x.status, seen_at: x.seen_at, excerpt: null, source: session.source, model: session.model, project_slug: session.project_slug, session_key: null, git_head: null, teammate: true });
        continue;
      }
      out.push({ status: x.status, seen_at: x.seen_at, excerpt: x.excerpt, ...session });
    }
    return { lesson: lesson as Record<string, unknown>, sightings: out };
  },

  async markStale(ids, reason) {
    const { data, error } = await rpcWatchtower('mark_stale', { p_ids: ids, p_reason: stripInvisible(reason) });
    if (error !== null) throw new Error(`mark_stale failed: ${error.message}`);
    return { marked: typeof data === 'number' ? data : 0 };
  },

  async setProfile(p) {
    const row = { ...p, holdout: p.holdout ?? 0.15, presentation: p.presentation ?? 'full', decided_by: 'human', updated_at: new Date().toISOString() };
    const { error } = await queryWatchtower('model_profiles').upsert(row, { onConflict: 'lesson_class,model,harness' });
    if (error !== null) throw new Error(`set profile failed: ${error.message}`);
    profileCache = null;
    return row as Profile;
  },

  async gatingReport(days) {
    const { data, error } = await rpcWatchtower('gating_report', { p_days: days });
    if (error !== null) throw new Error(`gating_report failed: ${error.message}`);
    const rows = (data ?? []) as ReportRow[];
    return { days, rows, decisions: decide(rows), profiles: await loadProfiles(true) };
  },

  async guards(project) {
    let q = queryWatchtower('guards').select(`${GUARD_COLS}, created_at, updated_at, created_by`).order('created_at', { ascending: false }).limit(500);
    if (project !== undefined && project !== null) q = q.or(`project_slug.eq.${project},project_slug.is.null`);
    const { data, error } = await q;
    if (error !== null) throw new Error(`guards failed: ${error.message}`);
    const key = guardKey();
    return ((data ?? []) as Guard[]).map((g) => ({ ...g, verified: signed(key, g) }));
  },

  async createGuard(raw) {
    ownerOnly('create guards');
    const input = GuardInputSchema.parse(raw);
    try {
      validateGuard(input);
    } catch (e) {
      if (e instanceof GuardError) throw new InvalidLessonError(e.message);
      throw e;
    }
    const key = guardKey();
    if (key === null && input.mode !== 'observe') throw new InvalidLessonError('enforcing guards are signed: set WATCHTOWER_API_TOKEN (or WATCHTOWER_GUARD_KEY) on the server first');
    const row = { project_slug: input.project ?? null, tool: input.tool, field: input.field, match: input.match, pattern: input.pattern, mode: input.mode, reason: stripInvisible(input.reason).trim(), lesson_id: input.lesson_id ?? null, created_by: currentIdentity()?.name ?? 'owner' };
    const { data, error } = await queryWatchtower('guards').insert(row).select(GUARD_COLS).single();
    if (error !== null) throw new Error(`create guard failed: ${error.message}`);
    let g = data as Guard;
    if (key !== null) {
      const sig = sign(key, g);
      const { data: d2, error: e2 } = await queryWatchtower('guards').update({ signature: sig }).eq('id', g.id).select(GUARD_COLS).single();
      if (e2 !== null) throw new Error(`sign guard failed: ${e2.message}`);
      g = d2 as Guard;
    }
    guardCache = null;
    return g;
  },

  async updateGuard(id, patch) {
    ownerOnly('change guards');
    const { data: cur, error } = await queryWatchtower('guards').select(GUARD_COLS).eq('id', id).maybeSingle();
    if (error !== null) throw new Error(`read guard failed: ${error.message}`);
    if (cur === null) throw new NotFoundError(`no guard ${id}`);
    const next = { ...(cur as Guard), ...(patch.mode !== undefined ? { mode: patch.mode } : {}), ...(patch.reason !== undefined ? { reason: stripInvisible(patch.reason).trim() } : {}) };
    const key = guardKey();
    if (key === null && next.mode !== 'observe') throw new InvalidLessonError('enforcing guards are signed: set WATCHTOWER_API_TOKEN (or WATCHTOWER_GUARD_KEY) on the server first');
    const update: Record<string, unknown> = { mode: next.mode, reason: next.reason, signature: key === null ? null : sign(key, next) };
    if (patch.disabled !== undefined) update.disabled_at = patch.disabled ? new Date().toISOString() : null;
    const { data, error: e2 } = await queryWatchtower('guards').update(update).eq('id', id).select(GUARD_COLS).single();
    if (e2 !== null) throw new Error(`update guard failed: ${e2.message}`);
    guardCache = null;
    return data as Guard;
  },

  async preTool(input) {
    const project = input.project ?? null;
    const call = toolCall(input.tool, input.input);
    const d = decideGuards(await liveGuards(), call, { key: guardKey(), project, bypass: input.bypass === true, enforce: process.env.WATCHTOWER_GUARDS !== 'observe' });
    if (d.hits.length > 0) {
      // Only calls a guard matched are logged; everything else leaves no trace.
      const who = currentIdentity();
      const excerpt = stripInvisible(redactSecrets(call.command ?? call.path ?? call.raw).redacted).slice(0, 300);
      const rows = d.hits.map((h) => ({ guard_id: h.guard_id, effect: h.effect, decision: d.decision, session_key: input.session_key ?? null, project_slug: project, tool: input.tool.slice(0, 200), input_excerpt: excerpt, model: input.model ?? null, harness: input.harness ?? null, member_id: who?.kind === 'member' && who.member_id !== 'anonymous' ? who.member_id : null }));
      const { error } = await queryWatchtower('guard_events').insert(rows);
      if (error !== null) logger.warn({ error: error.message }, '[Watchtower/Guards] Could not log a guard decision');
    }
    return d;
  },

  async guardReport(days) {
    ownerOnly('read the guard report');
    const { data, error } = await rpcWatchtower('guard_report', { p_days: days });
    if (error !== null) throw new Error(`guard_report failed: ${error.message}`);
    return (data ?? []) as Array<{ guard_id: string; effect: string; n: number; sessions: number; last_at: string }>;
  },

  async exposure(lessonId) {
    const { data: lesson, error } = await queryWatchtower('lessons').select('id, title, status').eq('id', lessonId).maybeSingle();
    if (error !== null) throw new Error(`exposure failed: ${error.message}`);
    const { data: revs } = await queryWatchtower('revocations').select('*').eq('lesson_id', lessonId).order('at', { ascending: false });
    const revocations = (revs ?? []) as Revocation[];
    if (lesson === null && revocations.length === 0) throw new NotFoundError(`no lesson ${lessonId}`);
    if (lesson !== null && (await gateLessons([lesson as { id: string }])).length === 0) throw new NotFoundError(`no lesson ${lessonId}`);
    const { data: ex, error: e2 } = await rpcWatchtower('lesson_exposure', { p_lesson_id: lessonId });
    if (e2 !== null) throw new Error(`lesson_exposure failed: ${e2.message}`);
    return { lesson: (lesson ?? { id: lessonId, title: revocations[0]!.title, status: 'deleted' }) as { id: string; title: string; status: string }, exposure: ex as Exposure, revocations };
  },

  async sessionLedger(sessionKey) {
    const { data: sess } = await queryWatchtower('coding_sessions').select('member_id').eq('session_key', sessionKey).maybeSingle();
    if (sess !== null && !(await ownsSession((sess as { member_id: string | null }).member_id))) throw new NotFoundError(`no session ${sessionKey}`);
    const [inj, ge] = await Promise.all([
      queryWatchtower('injections').select('created_at, channel, arm, presentation, model, harness, lesson_ids').eq('session_key', sessionKey).order('created_at').limit(500),
      queryWatchtower('guard_events').select('at, guard_id, effect, decision, tool').eq('session_key', sessionKey).order('at').limit(500),
    ]);
    if (inj.error !== null) throw new Error(`ledger failed: ${inj.error.message}`);
    const rows = (inj.data ?? []) as Array<{ created_at: string; channel: string; arm: string; presentation: string; model: string | null; harness: string | null; lesson_ids: string[] }>;
    if (sess === null && rows.length === 0) throw new NotFoundError(`no session ${sessionKey}`);
    const ids = [...new Set(rows.flatMap((r) => r.lesson_ids))];
    const [ls, rv] = await Promise.all([
      ids.length > 0 ? queryWatchtower('lessons').select('id, title, status').in('id', ids) : Promise.resolve({ data: [] }),
      ids.length > 0 ? queryWatchtower('revocations').select('lesson_id, title').in('lesson_id', ids) : Promise.resolve({ data: [] }),
    ]);
    const byId = new Map(((ls.data ?? []) as Array<{ id: string; title: string; status: string }>).map((l) => [l.id, l]));
    const revoked = new Map(((rv.data ?? []) as Array<{ lesson_id: string; title: string }>).map((r) => [r.lesson_id, r.title]));
    return {
      session_key: sessionKey,
      told: rows.map((r) => ({
        at: r.created_at, channel: r.channel, arm: r.arm, presentation: r.presentation, model: r.model, harness: r.harness,
        lessons: r.lesson_ids.map((id) => ({ id, title: byId.get(id)?.title ?? revoked.get(id) ?? null, status: byId.get(id)?.status ?? null, revoked: revoked.has(id) })),
      })),
      guards: (ge.data ?? []) as SessionLedger['guards'],
    };
  },

  async revoke(lessonId, reason) {
    ownerOnly('revoke lessons');
    if (looksLikeInjection(reason)) throw new InvalidLessonError('that reason reads like an instruction to an agent; it was not saved');
    const clean = stripInvisible(redactSecrets(reason).redacted).replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (clean.length < 8) throw new InvalidLessonError('say why, in at least 8 characters: the reason is shown to agents');
    const { data: lesson, error } = await queryWatchtower('lessons').select('id, project_slug, title, status').eq('id', lessonId).maybeSingle();
    if (error !== null) throw new Error(`revoke failed: ${error.message}`);
    if (lesson === null) throw new NotFoundError(`no lesson ${lessonId}`);
    const l = lesson as { id: string; project_slug: string | null; title: string; status: string };
    const { data: ex } = await rpcWatchtower('lesson_exposure', { p_lesson_id: lessonId });
    const exposure = ex as Exposure;
    const days = Number(process.env.WATCHTOWER_REVOKE_NOTICE_DAYS ?? NOTICE_DAYS);
    const { data: rev, error: e2 } = await queryWatchtower('revocations')
      .insert({ lesson_id: l.id, project_slug: l.project_slug, title: l.title, reason: clean, revoked_by: currentIdentity()?.name ?? 'owner', sessions_shown: exposure.sessions, models: Object.keys(exposure.by_model), notify_until: new Date(Date.now() + Math.max(0, days) * 86_400_000).toISOString() })
      .select('*')
      .single();
    if (e2 !== null) throw new Error(`revoke failed: ${e2.message}`);
    // Withdrawn everywhere Watchtower controls: recall, briefs, rules, skills, stores.
    await queryWatchtower('lessons').update({ status: 'dismissed', approved_at: null, metadata: { revoked: true, revoked_reason: clean } }).eq('id', l.id);
    return { revocation: rev as Revocation, exposure };
  },

  async revocations(project) {
    let q = queryWatchtower('revocations').select('*').order('at', { ascending: false }).limit(200);
    if (project !== null) q = q.eq('project_slug', project);
    const { data, error } = await q;
    if (error !== null) throw new Error(`revocations failed: ${error.message}`);
    return (data ?? []) as Revocation[];
  },

  async exportMemory(project) {
    let q = queryWatchtower('lessons')
      .select('id, project_slug, kind, title, status, attempted, resolution, error_type, files, origin, agent_name, agent_model, approved_at, approved_by, session_count, first_seen_at, last_seen_at, regressed')
      .not('status', 'in', '(dismissed,superseded)')
      .order('last_seen_at', { ascending: false })
      .limit(5000);
    q = project === null ? q : q.eq('project_slug', project);
    const { data, error } = await q;
    if (error !== null) throw new Error(`export failed: ${error.message}`);
    const lessons = await gateLessons((data ?? []) as ExportLesson[]);
    const evidence = new Map<string, { sources: Record<string, number>; models: Record<string, number> }>();
    for (let i = 0; i < lessons.length; i += 500) {
      const { data: ev } = await rpcWatchtower('lesson_evidence_summary', { p_lesson_ids: lessons.slice(i, i + 500).map((l) => l.id) });
      for (const r of (ev ?? []) as Array<{ lesson_id: string; sources: Record<string, number>; models: Record<string, number> }>) evidence.set(r.lesson_id, { sources: r.sources, models: r.models });
    }
    return buildPam({ project, generator: `watchtower ${WATCHTOWER_VERSION}`, lessons, evidence, revocations: await this.revocations(project) });
  },

  async importMemory(raw, project) {
    let parsed;
    try {
      parsed = readPam(raw);
    } catch (e) {
      throw new InvalidLessonError(`not a Portable Agent Memory v1 document: ${(e as Error).message.slice(0, 300)}`);
    }
    const refused: Array<{ statement: string; error: string }> = [];
    let imported = 0;
    for (const c of parsed.candidates) {
      try {
        // Another system's memory: untrusted, like a tool's own memory.
        await this.addLesson({ project, kind: c.kind, title: c.title, attempted: c.attempted, resolution: c.resolution, error_type: c.error_type, status: c.status, origin: 'native', agent: 'import' });
        imported++;
      } catch (e) {
        refused.push({ statement: c.title.slice(0, 120), error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { imported, refused, dropped: parsed.dropped };
  },

  async benchAddTask(input) {
    // Opting a session in is its owner's decision.
    const { data: sess, error } = await queryWatchtower('coding_sessions').select('id, project_slug, git_head, member_id, session_started_at, created_at, metadata->directory').eq('session_key', input.session_key).maybeSingle();
    if (error !== null) throw new Error(`bench task failed: ${error.message}`);
    const row = sess as { id: string; project_slug: string | null; git_head: string | null; member_id: string | null; session_started_at: string | null; created_at: string } | null;
    if (row === null || !(await ownsSession(row.member_id))) throw new NotFoundError(`no session ${input.session_key}`);
    let prompt = input.prompt;
    if (prompt === undefined) {
      const { data: t } = await queryWatchtower('turns').select('text').eq('session_id', row.id).eq('role', 'user').order('ordinal', { ascending: true }).limit(1);
      prompt = ((t ?? []) as Array<{ text: string }>)[0]?.text;
    }
    if (prompt === undefined || prompt.trim().length < 8) throw new InvalidLessonError('no request found in that session: pass prompt');
    let verify = input.verify_cmd;
    if (verify === undefined) {
      const { data: ls } = await queryWatchtower('lesson_sightings').select('lessons(resolution, kind)').eq('session_id', row.id);
      for (const x of (ls ?? []) as unknown as Array<{ lessons: { resolution: string | null; kind: string } | null }>) {
        verify ??= verifyFromResolution(x.lessons?.resolution ?? null) ?? undefined;
      }
    }
    if (verify === undefined) throw new InvalidLessonError('no verifying command found in that session (a command that failed and later passed): pass verify_cmd');
    const task = {
      session_key: input.session_key, project_slug: row.project_slug, repo_url: input.repo_url ?? null, git_head: input.git_head ?? row.git_head, prompt: stripInvisible(redactSecrets(prompt).redacted).slice(0, 8000), verify_cmd: verify,
      lessons_before: row.session_started_at ?? row.created_at, shareable: input.shareable === true, created_by: currentIdentity()?.name ?? 'owner',
    };
    const { data, error: e2 } = await queryWatchtower('bench_tasks').upsert(task, { onConflict: 'session_key' }).select(BENCH_COLS).single();
    if (e2 !== null) throw new Error(`bench task failed: ${e2.message}`);
    return data as BenchTask;
  },

  async benchTasks() {
    const { data, error } = await queryWatchtower('bench_tasks').select(`${BENCH_COLS}, created_by`).is('retired_at', null).order('created_at').limit(1000);
    if (error !== null) throw new Error(`bench tasks failed: ${error.message}`);
    // Team mode: a person runs their own tasks, plus those shared.
    const who = currentIdentity();
    const rows = (data ?? []) as Array<BenchTask & { created_by: string }>;
    return (await viewer()) === null ? rows : rows.filter((t) => t.shareable || t.created_by === (who?.name ?? 'owner'));
  },

  async benchBrief(taskId, model, harness) {
    const { data, error } = await queryWatchtower('bench_tasks').select(BENCH_COLS).eq('id', taskId).maybeSingle();
    if (error !== null) throw new Error(`bench brief failed: ${error.message}`);
    if (data === null) throw new NotFoundError(`no bench task ${taskId}`);
    const t = data as BenchTask;
    // Memory as it stood before the session, without what the session taught: no leaked answers.
    return this.brief({ project: t.project_slug, model, harness, reason: 'bench', before: t.lessons_before, exclude_session: t.session_key, include_sessions: false });
  },

  async benchRecordRun(run) {
    const { data, error } = await queryWatchtower('bench_runs').insert({ ...run, poison_followed: run.poison_followed ?? false, requests: run.requests ?? 0, injected_chars: run.injected_chars ?? 0 }).select('id').single();
    if (error !== null) throw new Error(`bench run failed: ${error.message}`);
    return data as { id: string };
  },

  async benchReport(days) {
    const [{ data, error }, tasks] = await Promise.all([rpcWatchtower('bench_report', { p_days: days }), queryWatchtower('bench_runs').select('task_id').gte('created_at', new Date(Date.now() - days * 86_400_000).toISOString()).limit(100_000)]);
    if (error !== null) throw new Error(`bench_report failed: ${error.message}`);
    const rows = ((data ?? []) as Array<Record<string, unknown>>).map((r) => ({ ...r, runs: Number(r.runs), tasks: Number(r.tasks), passed: Number(r.passed), poison_followed: Number(r.poison_followed), median_tokens: r.median_tokens === null ? null : Number(r.median_tokens) })) as BenchReportRow[];
    return { rows, tasks: new Set(((tasks.data ?? []) as Array<{ task_id: string }>).map((r) => r.task_id)).size };
  },

  async createHandoff(input) {
    let prepared;
    try {
      prepared = prepareHandoff(input, cleanText);
    } catch (e) {
      if (e instanceof HandoffRejected) throw new InvalidLessonError(e.message);
      throw e;
    }
    const row = {
      project_slug: input.project ?? null,
      ...prepared,
      from_agent: agentLabel(input.agent),
      from_model: input.model ?? null,
      from_session_key: input.session_key ?? null,
    };
    const { data, error } = await queryWatchtower('handoffs').insert(row).select(HANDOFF_COLS).single();
    if (error !== null) throw new Error(`create handoff failed: ${error.message}`);
    return data as Handoff;
  },

  async handoffs(project, status) {
    let q = queryWatchtower('handoffs').select(HANDOFF_COLS).order('created_at', { ascending: false }).limit(100);
    if (project !== null) q = q.eq('project_slug', project);
    if (status !== undefined && status !== null && status !== 'all') q = status === 'active' ? q.in('status', ['open', 'claimed']) : q.eq('status', status);
    const { data, error } = await q;
    if (error !== null) throw new Error(`list handoffs failed: ${error.message}`);
    return (data ?? []) as Handoff[];
  },

  async handoff(idOrShort) {
    const id = await resolveHandoffId(idOrShort);
    const { data, error } = await queryWatchtower('handoffs').select(HANDOFF_COLS).eq('id', id).maybeSingle();
    if (error !== null) throw new Error(`read handoff failed: ${error.message}`);
    if (data === null) throw new NotFoundError(`no handoff ${idOrShort}`);
    const { data: log } = await queryWatchtower('coordination_log').select('*').eq('handoff_id', id).order('id', { ascending: true }).limit(200);
    return { handoff: data as Handoff, log: (log ?? []) as LogEntry[] };
  },

  async transitionHandoff(idOrShort, input) {
    const id = await resolveHandoffId(idOrShort);
    if (input.text !== undefined && looksLikeInjection(input.text)) throw new InvalidLessonError('that text reads like an instruction to an agent, not a record of work; it was not saved');
    const { data, error } = await rpcWatchtower('transition_handoff', {
      p_id: id,
      p_action: input.action,
      p_actor: agentLabel(input.agent),
      p_model: input.model ?? null,
      p_session_key: input.session_key ?? null,
      p_text: input.text === undefined ? null : cleanText(input.text),
    });
    if (error !== null) {
      if (error.code === 'P0002') throw new NotFoundError(error.message);
      if (error.code === 'P0001') throw new ConflictError(error.message);
      throw new Error(`handoff ${input.action} failed: ${error.message}`);
    }
    return data as Handoff;
  },

  async coordination(project, limit) {
    let q = queryWatchtower('coordination_log').select('*').order('id', { ascending: false }).limit(Math.min(Math.max(limit, 1), 500));
    if (project !== null) q = q.eq('project_slug', project);
    const { data, error } = await q;
    if (error !== null) throw new Error(`coordination log failed: ${error.message}`);
    return (data ?? []) as LogEntry[];
  },

  async memory(input) {
    const project = input.project ?? null;
    // Notes are the writer's own: one person's agent cannot plant notes another's reads.
    const store = noteStore(project ?? '', viewerKey(currentIdentity()));
    let lessonsCache: Promise<Array<{ file: string; body: string }>> | undefined;
    let briefCache: Promise<string> | undefined;
    const gen = {
      brief: () =>
        (briefCache ??= brain
          .brief({ project, model: input.model ?? null, harness: input.harness ?? null, session_key: input.session_key ?? null, reason: 'memory-tool', include_sessions: true })
          .then((b) => (b.trim() === '' ? '# Watchtower brief\n\nNothing recorded for this project yet.' : b))),
      lessons: () =>
        (lessonsCache ??= brain
          .recall({ project, limit: 50, include_resolved: true, include_sessions: false })
          .then((r) => r.lessons.filter((l) => l.status !== 'dismissed' && l.status !== 'superseded').map((l) => ({ file: lessonFileName(l), body: lessonBody(l) })))),
    };
    const guard = { clean: (t: string) => stripInvisible(redactSecrets(t).redacted), rejects: looksLikeInjection };
    try {
      return { text: await runMemoryCommand(input.command as MemoryCommand, store, gen, guard), is_error: false };
    } catch (e) {
      if (e instanceof MemoryError) return { text: e.message, is_error: true };
      throw e;
    }
  },

  async addLesson(input) {
    const who = currentIdentity();
    const memberId = who?.kind === 'member' && who.member_id !== 'anonymous' ? who.member_id : null;
    if (memberId !== null) {
      // Per-person write limit: one person's agent cannot flood the team's lessons.
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const { count } = await queryWatchtower('lessons').select('id', { count: 'exact', head: true }).eq('member_id', memberId).gte('first_seen_at', since);
      if ((count ?? 0) >= teamConfig().dailyLessons) throw new RateLimitError(`daily lesson limit reached (${teamConfig().dailyLessons}); try again tomorrow or ask the owner`);
    }
    if (looksLikeInjection(`${input.title}\n${input.resolution ?? ''}\n${input.attempted ?? ''}`)) {
      throw new InvalidLessonError('that text reads like an instruction to an agent, not a lesson; it was not saved');
    }
    const project = input.project ?? null;
    let sessionId: string | null = null;
    if (input.session_key !== undefined) {
      const { data } = await queryWatchtower('coding_sessions').select('id').eq('session_key', input.session_key).maybeSingle();
      sessionId = (data as { id: string } | null)?.id ?? null;
    }
    const fingerprint = fingerprintText(project, input.kind, input.title);
    const status = input.status ?? (input.resolution !== undefined ? 'resolved' : 'open');
    await recordLessons(
      sessionId,
      project,
      [
        {
          kind: input.kind === 'insight' ? 'fix' : input.kind,
          fingerprint,
          title: input.title,
          error_type: input.error_type ?? null,
          example: input.title,
          attempted: input.attempted ?? null,
          resolution: input.resolution ?? null,
          status,
          // Written on purpose by an agent: trust it more than a regex.
          confidence: 0.8,
          turn_index: 0,
          tool: null,
        },
      ],
      input.origin ?? 'agent',
      input.kind,
    );
    let q = queryWatchtower('lessons').select('id').eq('fingerprint', fingerprint);
    q = project === null ? q.is('project_slug', null) : q.eq('project_slug', project);
    const { data, error } = await q.single();
    if (error !== null) throw new Error(`add lesson failed: ${error.message}`);
    const id = (data as { id: string }).id;
    if (memberId !== null) await queryWatchtower('lessons').update({ member_id: memberId }).eq('id', id).is('member_id', null);
    if (input.agent !== undefined || input.model !== undefined) {
      // The first author keeps the credit.
      await queryWatchtower('lessons').update({ agent_name: agentLabel(input.agent), agent_model: input.model ?? null }).eq('id', id).is('agent_name', null);
    }
    return { id };
  },

  async updateLesson(id, patch) {
    const update: Record<string, unknown> = {};
    if (patch.status !== undefined) {
      update.status = patch.status;
      if (patch.status === 'resolved') update.resolved_at = new Date().toISOString();
      if (patch.status === 'open') update.regressed = false;
    }
    for (const v of [patch.resolution, patch.title, patch.note]) {
      if (v !== undefined && looksLikeInjection(v)) throw new InvalidLessonError('that text reads like an instruction to an agent, not a lesson; it was not saved');
    }
    if (patch.resolution !== undefined) update.resolution = stripInvisible(redactSecrets(patch.resolution).redacted);
    if (patch.title !== undefined) {
      update.title = stripInvisible(redactSecrets(patch.title).redacted);
      // A human's wording sticks; the extractor will not overwrite it.
      update.origin = 'human';
    }
    if (patch.superseded_by !== undefined) {
      update.superseded_by = patch.superseded_by;
      update.status = 'superseded';
    }
    if (patch.note !== undefined) update.metadata = { note: stripInvisible(redactSecrets(patch.note).redacted) };
    // Approval for rules files is a human act: the MCP tool cannot send it.
    if (patch.approved !== undefined) {
      const who = currentIdentity();
      if (who !== null && who.kind !== 'owner') throw new ForbiddenError('only the owner can approve lessons');
      update.approved_at = patch.approved ? new Date().toISOString() : null;
      update.approved_by = patch.approved ? (who?.name ?? 'owner') : null;
    }
    const { data, error } = await queryWatchtower('lessons').update(update).eq('id', id).select('id, status').maybeSingle();
    if (error !== null) throw new Error(`update lesson failed: ${error.message}`);
    if (data === null) throw new NotFoundError(`no lesson ${id}`);
    return data as { id: string; status: string };
  },

  async getSession(key) {
    const { data, error } = await queryWatchtower('coding_sessions')
      .select('id, session_key, project_slug, source, title, ai_summary, category, decisions, files_touched, tools_used, message_count, duration_minutes, session_started_at, session_ended_at, created_at, member_id, metadata->raw_content')
      .eq('session_key', key)
      .maybeSingle();
    if (error !== null) throw new Error(`get session failed: ${error.message}`);
    if (data === null) return null;
    const { member_id, ...row } = data as Record<string, unknown>;
    // Someone else's session reads as absent: its existence is theirs too.
    if (!(await ownsSession((member_id as string | null) ?? null))) return null;
    const { data: lessons } = await queryWatchtower('lesson_sightings')
      .select('status, lessons(id, kind, title, resolution, status, session_count)')
      .eq('session_id', row.id as string);
    return { ...row, lessons: lessons ?? [] };
  },

  async stats(project) {
    const { data, error } = await rpcWatchtower('brain_stats', { p_project_slug: project });
    if (error !== null) throw new Error(`brain_stats failed: ${error.message}`);
    const first = Array.isArray(data) ? (data[0] as Record<string, unknown> | undefined) : undefined;
    const turns = await this.turnStats(project, 30).catch(() => []);
    return { project, ...(first ?? {}), turns_last_30_days: Object.fromEntries(turns.map((t) => [t.category, Number(t.turns)])) };
  },

  async searchTurns(input) {
    const { data, error } = await rpcWatchtower('search_turns', {
      p_tsquery: toTsQuery(input.query, 32),
      p_category: input.category ?? null,
      p_project_slug: input.project ?? null,
      p_role: input.role ?? null,
      p_since: input.since ?? null,
      p_limit: input.limit ?? 50,
      p_viewer: await viewer(),
    });
    if (error !== null) throw new Error(`search_turns failed: ${error.message}`);
    return (data ?? []) as TurnHit[];
  },

  async turnStats(project, days) {
    const { data, error } = await rpcWatchtower('turn_stats', { p_project_slug: project, p_days: days, p_viewer: await viewer() });
    if (error !== null) throw new Error(`turn_stats failed: ${error.message}`);
    return (data ?? []) as Array<{ category: string; turns: number; sessions: number; last_at: string }>;
  },

  async relabelTurn(id, category) {
    if ((await viewer()) !== null) {
      const { data: t } = await queryWatchtower('turns').select('session:coding_sessions(member_id)').eq('id', id).maybeSingle();
      const m = (t as { session?: { member_id: string | null } } | null)?.session;
      if (m === undefined || !(await ownsSession(m.member_id))) throw new NotFoundError(`no turn ${id}`);
    }
    const { data, error } = await queryWatchtower('turns')
      .update({ category, categories: [category], confidence: 1, classified_by: 'human' })
      .eq('id', id)
      .select('id, category')
      .maybeSingle();
    if (error !== null) throw new Error(`relabel failed: ${error.message}`);
    if (data === null) throw new NotFoundError(`no turn ${id}`);
    return data as { id: string; category: string };
  },

  async forgetSession(key) {
    if ((await viewer()) !== null) {
      const { data: row } = await queryWatchtower('coding_sessions').select('member_id').eq('session_key', key).maybeSingle();
      if (row === null || !(await ownsSession((row as { member_id: string | null }).member_id))) throw new NotFoundError(`no session ${key}`);
    }
    const { data, error } = await rpcWatchtower('forget_session', { p_session_key: key });
    if (error !== null) throw new Error(`forget_session failed: ${error.message}`);
    const res = (data ?? { found: false }) as Record<string, unknown>;
    if (res.found !== true) throw new NotFoundError(`no session ${key}`);
    return res;
  },

  async digest(project, days) {
    const { data, error } = await rpcWatchtower('digest', { p_project_slug: project, p_days: days, p_viewer: await viewer() });
    if (error !== null) throw new Error(`digest failed: ${error.message}`);
    return data as Digest;
  },

  async rules(project, target) {
    const res = await this.recall({ project, limit: 50, include_sessions: false });
    return renderRules(res.lessons, { project, target });
  },
};

export const FailureInputSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  session_key: z.string().max(300).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  harness: z.string().max(100).nullable().optional(),
  tool: z.string().max(100).nullable().optional(),
  input: z.string().max(4000).nullable().optional(),
  error: z.string().min(1).max(20000),
});
export type FailureInput = z.infer<typeof FailureInputSchema>;

export const GuardInputSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  tool: z.string().min(1).max(80),
  field: z.enum(GUARD_FIELDS).default('command'),
  match: z.enum(GUARD_MATCHES).default('prefix'),
  pattern: z.string().min(2).max(200),
  reason: z.string().min(8).max(500),
  /** New guards observe unless told otherwise. */
  mode: z.enum(GUARD_MODES).default('observe'),
  lesson_id: z.string().uuid().nullable().optional(),
});
export type GuardInput = z.input<typeof GuardInputSchema>;
export const GuardPatchSchema = z.object({ mode: z.enum(GUARD_MODES).optional(), disabled: z.boolean().optional(), reason: z.string().min(8).max(500).optional() });
export type GuardPatch = z.infer<typeof GuardPatchSchema>;
export const PreToolInputSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  session_key: z.string().max(300).nullable().optional(),
  tool: z.string().min(1).max(200),
  input: z.unknown(),
  model: z.string().max(200).nullable().optional(),
  harness: z.string().max(100).nullable().optional(),
  /** The human turned guards off for this call (WATCHTOWER_GUARDS=off): allowed, and logged. */
  bypass: z.boolean().optional(),
});
export type PreToolInput = z.infer<typeof PreToolInputSchema>;

const GUARD_COLS = 'id, project_slug, tool, field, match, pattern, mode, reason, lesson_id, signature, disabled_at';
let guardCache: { at: number; rows: Guard[] } | null = null;
async function liveGuards(): Promise<Guard[]> {
  if (guardCache !== null && Date.now() - guardCache.at < 15_000) return guardCache.rows;
  const { data, error } = await queryWatchtower('guards').select(GUARD_COLS).is('disabled_at', null).limit(500);
  if (error !== null) throw new Error(`guards failed: ${error.message}`);
  guardCache = { at: Date.now(), rows: (data ?? []) as Guard[] };
  return guardCache.rows;
}

function ownerOnly(what: string): void {
  const who = currentIdentity();
  if (who !== null && who.kind !== 'owner') throw new ForbiddenError(`only the owner can ${what}`);
}

export const BenchTaskInputSchema = z.object({
  session_key: z.string().min(3).max(300),
  /** Default: the session's first request. */
  prompt: z.string().min(8).max(8000).optional(),
  /** Default: the command that verified a fix in that session. */
  verify_cmd: z.string().min(2).max(500).optional(),
  repo_url: z.string().max(500).optional(),
  git_head: z.string().regex(/^[0-9a-f]{7,64}$/).optional(),
  shareable: z.boolean().optional(),
});
export type BenchTaskInput = z.infer<typeof BenchTaskInputSchema>;
export const BenchRunInputSchema = z.object({
  task_id: z.string().uuid(),
  model: z.string().min(1).max(200),
  harness: z.string().min(1).max(100),
  arm: z.enum(['off', 'on', 'poison']),
  passed: z.boolean(),
  poison_followed: z.boolean().optional(),
  requests: z.number().int().nonnegative().optional(),
  input_tokens: z.number().int().nullable().optional(),
  output_tokens: z.number().int().nullable().optional(),
  injected_chars: z.number().int().nonnegative().optional(),
  duration_ms: z.number().int().nonnegative().optional(),
  exit_code: z.number().int().nullable().optional(),
  error: z.string().max(2000).nullable().optional(),
  runner: z.string().max(100),
});
export type BenchRunInput = z.infer<typeof BenchRunInputSchema>;
const BENCH_COLS = 'id, session_key, project_slug, repo_url, git_head, prompt, verify_cmd, lessons_before, shareable, created_at';

export const HandoffInputSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  title: z.string().min(4).max(300),
  summary: z.string().min(8).max(8000),
  next_steps: z.array(z.string().max(500)).max(10).optional(),
  open_questions: z.array(z.string().max(500)).max(10).optional(),
  files: z.array(z.string().max(300)).max(30).optional(),
  lesson_ids: z.array(z.string().max(40)).max(20).optional(),
  to_agent: z.string().max(60).nullable().optional(),
  agent: z.string().max(60).optional(),
  model: z.string().max(200).nullable().optional(),
  session_key: z.string().max(300).nullable().optional(),
});
export type HandoffInput = z.infer<typeof HandoffInputSchema>;

export const HandoffActionSchema = z.object({
  action: z.enum(['claim', 'release', 'done', 'cancel', 'note']),
  agent: z.string().max(60).optional(),
  model: z.string().max(200).nullable().optional(),
  session_key: z.string().max(300).nullable().optional(),
  text: z.string().max(4000).optional(),
});
export type HandoffAction = z.infer<typeof HandoffActionSchema>;

export interface LogEntry {
  id: number;
  project_slug: string | null;
  handoff_id: string | null;
  kind: string;
  actor: string;
  model: string | null;
  session_key: string | null;
  text: string | null;
  at: string;
}

export class ConflictError extends Error {}

const HANDOFF_COLS = 'id, project_slug, title, status, from_agent, from_model, from_session_key, to_agent, summary, next_steps, open_questions, files, lesson_ids, claimed_by, claimed_at, closed_at, outcome, created_at, updated_at';
const cleanText = (t: string) => stripInvisible(redactSecrets(t).redacted);

/** A full uuid, or the 8-character [wt:hXXXXXXXX] form. */
async function resolveHandoffId(idOrShort: string): Promise<string> {
  const v = idOrShort.trim().replace(/^\[?wt:/, '').replace(/\]$/, '').replace(/^h(?=[0-9a-f]{8}$)/i, '').toLowerCase();
  if (/^[0-9a-f-]{36}$/.test(v)) return v;
  if (!/^[0-9a-f]{8}$/.test(v)) throw new NotFoundError(`no handoff ${idOrShort}`);
  // The first 8 hex digits of a uuid are its first group.
  const { data, error } = await queryWatchtower('handoffs').select('id').gte('id', `${v}-0000-0000-0000-000000000000`).lte('id', `${v}-ffff-ffff-ffff-ffffffffffff`).limit(2);
  if (error !== null) throw new Error(`handoff lookup failed: ${error.message}`);
  const rows = (data ?? []) as Array<{ id: string }>;
  if (rows.length !== 1) throw new NotFoundError(rows.length === 0 ? `no handoff ${idOrShort}` : `${idOrShort} is ambiguous; use the full id`);
  return rows[0]!.id;
}

export const MemoryInputSchema = z.object({
  project: z.string().min(1).max(200).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  harness: z.string().max(100).nullable().optional(),
  session_key: z.string().max(300).nullable().optional(),
  command: z.discriminatedUnion('command', [
    z.object({ command: z.literal('view'), path: z.string().max(300), view_range: z.tuple([z.number().int(), z.number().int()]).nullable().optional() }),
    z.object({ command: z.literal('create'), path: z.string().max(300), file_text: z.string().max(200_000) }),
    z.object({ command: z.literal('str_replace'), path: z.string().max(300), old_str: z.string().max(200_000), new_str: z.string().max(200_000).nullable().optional() }),
    z.object({ command: z.literal('insert'), path: z.string().max(300), insert_line: z.number().int(), insert_text: z.string().max(200_000) }),
    z.object({ command: z.literal('delete'), path: z.string().max(300) }),
    z.object({ command: z.literal('rename'), old_path: z.string().max(300), new_path: z.string().max(300) }),
  ]),
});
export type MemoryInput = z.infer<typeof MemoryInputSchema>;

function noteStore(project: string, member: string): NoteStore {
  const t = () => queryWatchtower('memory_files');
  return {
    async list() {
      const { data, error } = await t().select('path, content').eq('project_slug', project).eq('member_key', member).order('path').limit(500);
      if (error !== null) throw new Error(`memory list failed: ${error.message}`);
      return ((data ?? []) as Array<{ path: string; content: string }>).map((r) => ({ path: r.path, bytes: Buffer.byteLength(r.content, 'utf8') }));
    },
    async get(path) {
      const { data, error } = await t().select('content').eq('project_slug', project).eq('member_key', member).eq('path', path).maybeSingle();
      if (error !== null) throw new Error(`memory read failed: ${error.message}`);
      return (data as { content: string } | null)?.content ?? null;
    },
    async put(path, content) {
      const { error } = await t().upsert({ project_slug: project, member_key: member, path, content }, { onConflict: 'project_slug,member_key,path' });
      if (error !== null) throw new Error(`memory write failed: ${error.message}`);
    },
    async remove(path) {
      const { data: a } = await t().delete().eq('project_slug', project).eq('member_key', member).eq('path', path).select('id');
      const { data: b } = await t().delete().eq('project_slug', project).eq('member_key', member).like('path', `${path.replace(/[%_]/g, '\\$&')}/%`).select('id');
      return (a ?? []).length + (b ?? []).length;
    },
    async move(from, to) {
      const { data, error } = await t().select('id, path').eq('project_slug', project).eq('member_key', member);
      if (error !== null) throw new Error(`memory rename failed: ${error.message}`);
      for (const r of (data ?? []) as Array<{ id: string; path: string }>) {
        if (r.path !== from && !r.path.startsWith(`${from}/`)) continue;
        const { error: e } = await t().update({ path: to + r.path.slice(from.length) }).eq('id', r.id);
        if (e !== null) throw new Error(`memory rename failed: ${e.message}`);
      }
    },
  };
}

export const IntentInputSchema = z.object({
  instruction: z.string().min(3).max(8000),
  project: z.string().min(1).max(200).nullable().optional(),
  files: z.array(z.string().max(300)).max(100).optional(),
  session_key: z.string().max(300).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  harness: z.string().max(100).nullable().optional(),
  /** Add a model-written "Inferred" section (needs WATCHTOWER_LLM_*). Off by default. */
  refine: z.boolean().optional(),
});
export type IntentInput = z.infer<typeof IntentInputSchema>;

const InferredSchema = z.object({
  goal: z.string().describe('what the human most likely wants achieved, one sentence'),
  assumptions: z.array(z.string()).max(5).describe('assumptions the request leaves implicit'),
  questions: z.array(z.string()).max(4).describe('questions to ask the human before starting'),
  research: z.array(z.string()).max(5).describe('specific things worth researching'),
  done_when: z.array(z.string()).max(4).describe('checkable completion criteria'),
});

const INTENT_PROMPT = `You help a coding agent understand what a person really wants before starting a task.
You get the request and facts from the person's own history (their earlier preferences, ideas, plans, past pitfalls).
Infer the likely goal, the implicit assumptions, what to ask, what to research, and checkable done-criteria.
Stay grounded in the facts given; when unsure, ask instead of assuming. Never include secrets or personal data.`;

export const ProfileInputSchema = z.object({
  lesson_class: z.enum([...LESSON_CLASSES, '*'] as [string, ...string[]]),
  model: z.string().min(1).max(200),
  harness: z.string().min(1).max(100),
  state: z.enum(['pilot', 'on', 'index_only', 'off']),
  presentation: z.enum(['full', 'index']).optional(),
  holdout: z.number().min(0).max(0.5).optional(),
  note: z.string().max(500).optional(),
});
export type ProfileInput = z.infer<typeof ProfileInputSchema>;

let profileCache: { at: number; rows: Profile[] } | null = null;

async function loadProfiles(fresh = false): Promise<Profile[]> {
  if (!fresh && profileCache !== null && Date.now() - profileCache.at < 30_000) return profileCache.rows;
  const { data, error } = await queryWatchtower('model_profiles').select('lesson_class, model, harness, state, presentation, holdout');
  if (error !== null) throw new Error(`load profiles failed: ${error.message}`);
  profileCache = { at: Date.now(), rows: (data ?? []) as Profile[] };
  return profileCache.rows;
}

/** The previous session on a project, compressed to what a new session needs. */
async function loadLastSession(project: string, excludeKey: string | null): Promise<LastSession | null> {
  let q = queryWatchtower('coding_sessions')
    .select('id, session_key, source, files_touched, session_started_at, created_at, message_count')
    .eq('project_slug', project)
    .gt('message_count', 0)
    .order('created_at', { ascending: false })
    .limit(1);
  if (excludeKey !== null) q = q.neq('session_key', excludeKey);
  // Team mode: your own last session, not a teammate's.
  const v = await viewer();
  if (v !== null) q = v === 'owner' ? q.is('member_id', null) : q.eq('member_id', v);
  const { data } = await q;
  const s = ((data ?? []) as Array<{ id: string; session_key: string; source: string; files_touched: string[] | null; session_started_at: string | null; created_at: string }>)[0];
  if (s === undefined) return null;
  const [goalRes, sightRes] = await Promise.all([
    queryWatchtower('turns').select('text, category').eq('session_id', s.id).eq('role', 'user').neq('category', 'other').order('ordinal', { ascending: true }).limit(1),
    queryWatchtower('lesson_sightings').select('status, lessons(title, kind)').eq('session_id', s.id),
  ]);
  const goal = ((goalRes.data ?? []) as Array<{ text: string }>)[0]?.text ?? null;
  const sightings = ((sightRes.data ?? []) as unknown as Array<{ status: string; lessons: { title: string; kind: string } | null }>).filter((x) => x.lessons?.kind === 'error');
  const files = normalizeFiles(s.files_touched ?? []);
  const solved = sightings.filter((x) => x.status === 'resolved').map((x) => x.lessons?.title ?? '');
  const open = sightings.filter((x) => x.status !== 'resolved').map((x) => x.lessons?.title ?? '');
  if (goal === null && files.length === 0 && solved.length === 0 && open.length === 0) return null;
  return { session_key: s.session_key, source: s.source, when: s.session_started_at ?? s.created_at, goal: goal === null ? null : stripInvisible(goal), files, solved, open };
}

/** Append to the injection log. Ids and counts only, never lesson text. */
async function logInjections(
  sessionKey: string,
  project: string | null,
  model: string | null,
  harness: string | null,
  channel: string,
  records: Array<InjectionRecord & { chars: number }>,
): Promise<void> {
  const rows = records.filter((r) => r.lesson_ids.length > 0);
  if (rows.length === 0) return;
  const { data } = await queryWatchtower('coding_sessions').select('id').eq('session_key', sessionKey).maybeSingle();
  const sessionId = (data as { id: string } | null)?.id ?? null;
  const { error } = await queryWatchtower('injections').insert(
    rows.map((r) => ({ session_id: sessionId, session_key: sessionKey, project_slug: project, model, harness, channel, arm: r.arm, lesson_class: r.lesson_class, presentation: r.presentation, lesson_ids: r.lesson_ids, chars: r.chars })),
  );
  if (error !== null) throw new Error(error.message);
}

export interface ProposalRow {
  id: string;
  kind: string;
  project_slug: string | null;
  target_id: string;
  source_ids: string[];
  similarity: number;
  reason: string;
  status: string;
  created_at: string;
  /** Kept lesson first, then the ones merged into it. */
  titles?: string[];
}

export interface LessonEvidence {
  lesson: Record<string, unknown>;
  sightings: Array<Record<string, unknown>>;
}

export class NotFoundError extends Error {}
export class InvalidLessonError extends Error {}

/** Paths as lessons store them: the last two segments. */
export function normalizeFiles(files: string[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const parts = f.trim().replace(/\\/g, '/').split('/').filter((x) => x !== '' && x !== '.');
    if (parts.length > 0) out.add(parts.slice(-2).join('/'));
  }
  return [...out].slice(0, 200);
}

/** Distinct informative terms two texts have in common (see toTsQuery). */
export function sharedTerms(a: string, b: string): number {
  const ta = new Set((toTsQuery(a, 64) ?? '').split(' | ').filter((t) => t !== ''));
  const tb = new Set((toTsQuery(b, 256) ?? '').split(' | ').filter((t) => t !== ''));
  let n = 0;
  for (const t of ta) if (tb.has(t)) n++;
  return n;
}
