/**
 * BrainApi over HTTP, for the stdio MCP process.
 *
 * The agent's MCP process needs a URL (and a token, if you set one), not
 * database credentials.
 *
 *   WATCHTOWER_URL        default http://localhost:5003
 *   WATCHTOWER_API_TOKEN  sent as Bearer when set
 */

import type { RecalledLesson, RecalledSession } from '../brain/brief.js';
import type { FailureMode } from '../brain/failure.js';
import type { BrainApi, FailureInput, GuardInput, GuardPatch, HandoffAction, HandoffInput, PreToolInput, IntentInput, LessonEvidence, LogEntry, MemoryInput, SessionLedger, BenchTask, BenchTaskInput, BenchRunInput, BenchReportRow, ProposalRow, LessonPatch, NewLesson, ProfileInput, RecallInput, TurnHit, TurnSearch } from '../brain/service.js';
import type { IntentPack } from '../brain/intent.js';
import type { Handoff } from '../brain/handoff.js';
import type { Exposure, PamDocument, Revocation } from '../brain/ledger.js';
import type { Decision as GuardDecision, Guard } from '../brain/guards.js';
import type { Skill } from '../brain/skills.js';
import type { Digest } from '../brain/digest.js';
import type { Decision, Profile, ReportRow } from '../brain/gating.js';
import { DEFAULT_WATCHTOWER_URL } from '../types.js';

export function httpBrain(baseUrl = process.env.WATCHTOWER_URL ?? DEFAULT_WATCHTOWER_URL, token = process.env.WATCHTOWER_API_TOKEN): BrainApi {
  const base = baseUrl.replace(/\/+$/, '');

  async function call<T>(method: string, path: string, body?: unknown, asText = false): Promise<T> {
    const headers: Record<string, string> = { Accept: asText ? 'text/markdown' : 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token !== undefined && token !== '') headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404 && method === 'GET' && path.startsWith('/api/sessions/')) return null as T;
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Watchtower ${method} ${path} -> ${res.status} ${detail.slice(0, 300)}`);
    }
    return (asText ? await res.text() : await res.json()) as T;
  }

  const qs = (o: Record<string, string | number | boolean | null | undefined>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
    const s = p.toString();
    return s === '' ? '' : `?${s}`;
  };

  return {
    recall: (i: RecallInput) =>
      call<{ project: string | null; lessons: RecalledLesson[]; sessions: RecalledSession[] }>(
        'GET',
        `/api/recall${qs({ project: i.project, q: i.query, limit: i.limit, include_resolved: i.include_resolved, files: i.files?.join(',') })}`,
      ),
    brief: (i) => call<string>('GET', `/api/brief${qs({ project: i.project, q: i.query, reason: i.reason, max_chars: i.max_chars, limit: i.limit, files: i.files?.join(','), rule_ids: i.known_rule_ids?.join(','), session_key: i.session_key, model: i.model, harness: i.harness, agent_type: i.agent_type })}`, undefined, true),
    digest: (project: string | null, days: number) => call<Digest>('GET', `/api/digest${qs({ project, days })}`),
    addLesson: (i: NewLesson) => call<{ id: string }>('POST', '/api/lessons', i),
    updateLesson: (id: string, p: LessonPatch) => call<{ id: string; status: string }>('PATCH', `/api/lessons/${encodeURIComponent(id)}`, p),
    getSession: (key: string) => call<Record<string, unknown> | null>('GET', `/api/sessions/${encodeURIComponent(key)}`),
    stats: (project: string | null) => call<Record<string, unknown>>('GET', `/api/stats${qs({ project })}`),
    searchTurns: (i: TurnSearch) =>
      call<{ turns: TurnHit[] }>('GET', `/api/turns${qs({ q: i.query, category: i.category, project: i.project, role: i.role, since: i.since, limit: i.limit })}`).then((r) => r.turns),
    turnStats: (project: string | null, days: number) =>
      call<{ categories: Array<{ category: string; turns: number; sessions: number; last_at: string }> }>('GET', `/api/turns/stats${qs({ project, days })}`).then((r) => r.categories),
    relabelTurn: (id, category) => call<{ id: string; category: string }>('PATCH', `/api/turns/${encodeURIComponent(id)}`, { category }),
    forgetSession: (key: string) => call<Record<string, unknown>>('DELETE', `/api/sessions/${encodeURIComponent(key)}`),
    toolFailure: (i: FailureInput) => call<{ mode: FailureMode; matched: boolean; lesson_id?: string; text: string }>('POST', '/api/hook/tool-failure', i),
    skills: (project: string | null) => call<{ skills: Skill[] }>('GET', `/api/skills${qs({ project })}`).then((r) => r.skills),
    proposeConsolidation: (project: string | null) => call<{ proposals: ProposalRow[] }>('POST', '/api/consolidate', { project }).then((r) => r.proposals),
    proposals: (status: string) => call<{ proposals: ProposalRow[] }>('GET', `/api/proposals${qs({ status })}`).then((r) => r.proposals),
    decideProposal: (id: string, decision: 'apply' | 'reject') => call<{ id: string; status: string; kept?: string }>('POST', `/api/proposals/${encodeURIComponent(id)}/${decision}`, {}),
    benchAddTask: (i: BenchTaskInput) => call<BenchTask>('POST', '/api/bench/tasks', i),
    benchTasks: async () => (await call<{ tasks: BenchTask[] }>('GET', '/api/bench/tasks')).tasks,
    benchBrief: (id: string, model: string | null, harness: string | null) => call<string>('GET', `/api/bench/tasks/${encodeURIComponent(id)}/brief${qs({ model, harness })}`, undefined, true),
    benchRecordRun: (r: BenchRunInput) => call<{ id: string }>('POST', '/api/bench/runs', r),
    benchReport: (days: number) => call<{ rows: BenchReportRow[]; tasks: number }>('GET', `/api/bench/report?days=${days}`),
    exposure: (id: string) => call<{ lesson: { id: string; title: string; status: string }; exposure: Exposure; revocations: Revocation[] }>('GET', `/api/lessons/${encodeURIComponent(id)}/exposure`),
    sessionLedger: (key: string) => call<SessionLedger>('GET', `/api/ledger/sessions/${encodeURIComponent(key)}`),
    revoke: (id: string, reason: string) => call<{ revocation: Revocation; exposure: Exposure }>('POST', `/api/lessons/${encodeURIComponent(id)}/revoke`, { reason }),
    revocations: async (project: string | null) => (await call<{ revocations: Revocation[] }>('GET', `/api/revocations${project !== null ? `?project=${encodeURIComponent(project)}` : ''}`)).revocations,
    exportMemory: (project: string | null) => call<PamDocument>('GET', `/api/export${project !== null ? `?project=${encodeURIComponent(project)}` : ''}`),
    importMemory: (doc: unknown, project: string | null) => call<{ imported: number; refused: Array<{ statement: string; error: string }>; dropped: Array<{ id: string; why: string }> }>('POST', `/api/import${project !== null ? `?project=${encodeURIComponent(project)}` : ''}`, doc),
    guards: async (project?: string | null) => (await call<{ guards: Array<Guard & { verified: boolean }> }>('GET', `/api/guards${project ? `?project=${encodeURIComponent(project)}` : ''}`)).guards,
    createGuard: (i: GuardInput) => call<Guard>('POST', '/api/guards', i),
    updateGuard: (id: string, p: GuardPatch) => call<Guard>('PATCH', `/api/guards/${encodeURIComponent(id)}`, p),
    preTool: (i: PreToolInput) => call<GuardDecision>('POST', '/api/hook/pre-tool', i),
    guardReport: async (days: number) => (await call<{ rows: Array<{ guard_id: string; effect: string; n: number; sessions: number; last_at: string }> }>('GET', `/api/guards/report?days=${days}`)).rows,
    createHandoff: (i: HandoffInput) => call<Handoff>('POST', '/api/handoffs', i),
    handoffs: async (project: string | null, status?: string | null) => {
      const q = new URLSearchParams();
      if (project !== null) q.set('project', project);
      if (status !== undefined && status !== null) q.set('status', status);
      return (await call<{ handoffs: Handoff[] }>('GET', `/api/handoffs?${q}`)).handoffs;
    },
    handoff: (id: string) => call<{ handoff: Handoff; log: LogEntry[] }>('GET', `/api/handoffs/${encodeURIComponent(id)}`),
    transitionHandoff: (id: string, a: HandoffAction) => call<Handoff>('POST', `/api/handoffs/${encodeURIComponent(id)}/actions`, a),
    coordination: async (project: string | null, limit: number) => {
      const q = new URLSearchParams({ limit: String(limit) });
      if (project !== null) q.set('project', project);
      return (await call<{ log: LogEntry[] }>('GET', `/api/coordination?${q}`)).log;
    },
    memory: (i: MemoryInput) => call<{ text: string; is_error: boolean }>('POST', '/api/memory', i),
    intent: (i: IntentInput) => call<{ pack: IntentPack; markdown: string }>('POST', '/api/intent', i),
    evidence: (id: string) => call<LessonEvidence>('GET', `/api/lessons/${encodeURIComponent(id)}/evidence`),
    markStale: (ids: string[], reason: string) => call<{ marked: number }>('POST', '/api/lessons/stale', { ids, reason }),
    profiles: () => call<{ profiles: Profile[] }>('GET', '/api/gating/profiles').then((r) => r.profiles),
    setProfile: (p: ProfileInput) => call<Profile>('PUT', '/api/gating/profiles', p),
    gatingReport: (days: number) => call<{ days: number; rows: ReportRow[]; decisions: Decision[]; profiles: Profile[] }>('GET', `/api/gating${qs({ days })}`),
    rules: (project: string | null, target) => call<string>('GET', `/api/rules${qs({ project, target })}`, undefined, true),
  };
}
