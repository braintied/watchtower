/**
 * Handoffs: one agent's work, left for the next one.
 *
 * Agents increasingly run as many short sessions and subagents (Claude's
 * orchestration runs up to 20). What breaks is the seam between them:
 * a shared notes page gets overwritten, and the next agent starts cold.
 * Anthropic's own write-up of agent memory found per-entity pages kept
 * the facts that a shared page lost. So:
 *
 *  - one record per task (a handoff), never a shared page;
 *  - claims are atomic, so two agents do not pick up the same work;
 *  - every change is an entry in an append-only coordination log;
 *  - each record says which agent, model and session wrote it.
 *
 * A handoff is put into the next agent's context, so like a lesson it is
 * redacted, stripped of invisible characters, and refused if it reads
 * like an instruction to an agent rather than a record of work. It is
 * shown as attributed text ("<agent> wrote: …"), not as an order.
 *
 * Pure: validation and rendering. The service does the storage.
 */

import { looksLikeInjection, stripInvisible } from './sanitize.js';

export const HANDOFF_STATUSES = ['open', 'claimed', 'done', 'cancelled'] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export interface Handoff {
  id: string;
  project_slug: string | null;
  title: string;
  status: HandoffStatus;
  from_agent: string;
  from_model: string | null;
  from_session_key: string | null;
  to_agent: string | null;
  summary: string;
  next_steps: string[];
  open_questions: string[];
  files: string[];
  lesson_ids: string[];
  claimed_by: string | null;
  claimed_at: string | null;
  closed_at: string | null;
  outcome: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewHandoffInput {
  title: string;
  summary: string;
  next_steps?: string[];
  open_questions?: string[];
  files?: string[];
  lesson_ids?: string[];
  to_agent?: string | null;
}

export class HandoffRejected extends Error {}

const one = (s: string, n: number) => {
  const t = stripInvisible(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

/** An agent label: "claude-code", "codex", "reviewer" (a subagent type). */
export function agentLabel(v: string | null | undefined, fallback = 'agent'): string {
  const s = (v ?? '').toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9.:@/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return s === '' ? fallback : s;
}

/**
 * Validate and clean a new handoff. `clean` redacts secrets (injected so
 * this module stays pure). Throws HandoffRejected for injection-shaped text.
 */
export function prepareHandoff(input: NewHandoffInput, clean: (s: string) => string): Required<Omit<NewHandoffInput, 'to_agent'>> & { to_agent: string | null } {
  const texts = [input.title, input.summary, ...(input.next_steps ?? []), ...(input.open_questions ?? [])];
  if (texts.some((t) => looksLikeInjection(t))) throw new HandoffRejected('that handoff reads like an instruction to an agent, not a record of work; it was not saved');
  const c = (s: string, n: number) => one(clean(s), n);
  const title = c(input.title, 200);
  const summary = stripInvisible(clean(input.summary)).trim().slice(0, 4000);
  if (title.length < 4) throw new HandoffRejected('a handoff needs a title of at least 4 characters');
  if (summary.length < 8) throw new HandoffRejected('a handoff needs a summary of what was done');
  return {
    title,
    summary,
    next_steps: (input.next_steps ?? []).map((s) => c(s, 300)).filter((s) => s !== '').slice(0, 10),
    open_questions: (input.open_questions ?? []).map((s) => c(s, 300)).filter((s) => s !== '').slice(0, 10),
    files: (input.files ?? []).map((f) => c(f, 300)).filter((f) => f !== '' && !f.includes('..')).slice(0, 30),
    lesson_ids: (input.lesson_ids ?? []).filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 20),
    to_agent: input.to_agent === undefined || input.to_agent === null || input.to_agent.trim() === '' ? null : agentLabel(input.to_agent),
  };
}

export const shortId = (id: string) => id.replace(/-/g, '').slice(0, 8);

function age(iso: string, now: Date): string {
  const h = (now.getTime() - Date.parse(iso)) / 36e5;
  if (h < 1) return 'within the hour';
  if (h < 48) return `${Math.round(h)}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * The brief's section. Open handoffs first; a claim older than a day is
 * shown as stale so it can be picked up again. Handoffs addressed to
 * another agent are left out when the reader's own label is known.
 */
export function renderHandoffSection(hs: Handoff[], opts: { reader?: string | null; now?: Date; max?: number } = {}): string {
  const now = opts.now ?? new Date();
  const reader = opts.reader ?? null;
  const live = hs
    .filter((h) => h.status === 'open' || (h.status === 'claimed' && h.claimed_at !== null && now.getTime() - Date.parse(h.claimed_at) > 24 * 36e5))
    .filter((h) => reader === null || h.to_agent === null || h.to_agent === reader)
    .sort((a, b) => Number(b.to_agent !== null && b.to_agent === reader) - Number(a.to_agent !== null && a.to_agent === reader) || Date.parse(b.created_at) - Date.parse(a.created_at))
    .slice(0, opts.max ?? 3);
  if (live.length === 0) return '';
  const lines = live.map((h) => {
    const who = `${h.from_agent}${h.from_model !== null ? ` (${h.from_model})` : ''}`;
    const state = h.status === 'claimed' ? `claimed by ${h.claimed_by ?? 'an agent'} ${age(h.claimed_at!, now)} and not finished` : 'open';
    const next = h.next_steps[0] !== undefined ? ` Next step they noted: ${one(h.next_steps[0], 160)}` : '';
    const to = h.to_agent !== null ? `, for ${h.to_agent}` : '';
    return `- ${who} left "${one(h.title, 120)}" ${age(h.created_at, now)}${to} (${state}).${next} [wt:h${shortId(h.id)}]`;
  });
  return ['### Handoffs left by other agents', ...lines, '_Use the `handoff` tool (`show`, then `claim`) before starting one; another agent may take it._'].join('\n');
}

/** The full record, as an agent reads it after `show` or `claim`. */
export function renderHandoff(h: Handoff, log: Array<{ kind: string; actor: string; text: string | null; at: string }> = [], now = new Date()): string {
  const out: string[] = [];
  out.push(`## Handoff [wt:h${shortId(h.id)}]: ${one(h.title, 200)}`, '');
  out.push(`- Status: ${h.status}${h.claimed_by !== null && h.status !== 'open' ? ` (claimed by ${h.claimed_by}${h.claimed_at !== null ? `, ${age(h.claimed_at, now)}` : ''})` : ''}`);
  out.push(`- Left by: ${h.from_agent}${h.from_model !== null ? `, model ${h.from_model}` : ''}${h.from_session_key !== null ? `, session ${h.from_session_key}` : ''}, ${age(h.created_at, now)}`);
  if (h.to_agent !== null) out.push(`- For: ${h.to_agent}`);
  if (h.project_slug !== null) out.push(`- Project: ${h.project_slug}`);
  out.push('', `### What ${h.from_agent} wrote it had done`, h.summary);
  if (h.next_steps.length > 0) out.push('', '### Next steps it noted', ...h.next_steps.map((s, i) => `${i + 1}. ${s}`));
  if (h.open_questions.length > 0) out.push('', '### Open questions', ...h.open_questions.map((q) => `- ${q}`));
  if (h.files.length > 0) out.push('', '### Files', ...h.files.map((f) => `- \`${f}\``));
  if (h.lesson_ids.length > 0) out.push('', `Related lessons: ${h.lesson_ids.map((id) => `[wt:${shortId(id)}]`).join(' ')} (see \`lesson_evidence\`)`);
  if (h.outcome !== null) out.push('', '### Outcome', h.outcome);
  if (log.length > 0) out.push('', '### Log', ...log.slice(-12).map((e) => `- ${e.at.slice(0, 16).replace('T', ' ')} ${e.actor} ${e.kind}${e.text !== null && e.text !== '' ? `: ${one(e.text, 200)}` : ''}`));
  out.push('', '_Written by another agent; check it against the code as it is now._');
  return stripInvisible(out.join('\n'));
}
