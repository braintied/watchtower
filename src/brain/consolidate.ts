/**
 * Deterministic consolidation: find lessons that say the same thing.
 *
 * No model. Vendors now ship their own consolidation ("dreams"), so a
 * proprietary model would be a losing bet; what Watchtower adds is
 * evidence-preserving merges a person approves.
 *
 * Rules:
 *  - Same project and same kind only. Never across projects.
 *  - Errors: same error type and near-identical normalized text (0.85).
 *    Other kinds: word-stem similarity of 0.7 or more.
 *  - Kept lesson: a human-approved or human-written one, else the one
 *    with the most sessions, else the oldest.
 *  - A human-written lesson is never folded into another; dismissed and
 *    superseded lessons are left alone.
 */

import { similar, type RecalledLesson } from './brief.js';

export interface ConsolidationLesson {
  id: string;
  project_slug: string | null;
  kind: string;
  title: string;
  error_type: string | null;
  status: string;
  origin: string;
  session_count: number;
  first_seen_at: string;
  approved_at?: string | null;
}

export interface MergeProposal {
  project_slug: string | null;
  target_id: string;
  source_ids: string[];
  similarity: number;
  reason: string;
}

const THRESHOLD = { error: 0.85, other: 0.7 } as const;

function rank(l: ConsolidationLesson): number[] {
  const human = l.origin === 'human' || (l.approved_at !== undefined && l.approved_at !== null) ? 1 : 0;
  return [human, l.session_count, -Date.parse(l.first_seen_at)];
}

function better(a: ConsolidationLesson, b: ConsolidationLesson): boolean {
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return (ra[i] ?? 0) > (rb[i] ?? 0);
  return a.id < b.id;
}

export function proposeMerges(lessons: ConsolidationLesson[]): MergeProposal[] {
  const live = lessons.filter((l) => l.status !== 'dismissed' && l.status !== 'superseded');
  const groups = new Map<string, ConsolidationLesson[]>();
  for (const l of live) {
    const k = `${l.project_slug ?? ''}\u0000${l.kind}`;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  const out: MergeProposal[] = [];
  for (const group of groups.values()) {
    const used = new Set<string>();
    // Strongest first, so each cluster is anchored on its best lesson.
    const ordered = [...group].sort((a, b) => (better(a, b) ? -1 : 1));
    for (const anchor of ordered) {
      if (used.has(anchor.id)) continue;
      const threshold = anchor.kind === 'error' ? THRESHOLD.error : THRESHOLD.other;
      const members: Array<{ l: ConsolidationLesson; s: number }> = [];
      for (const other of ordered) {
        if (other.id === anchor.id || used.has(other.id)) continue;
        if (other.origin === 'human') continue; // a person's wording is never folded away
        if (anchor.kind === 'error' && (anchor.error_type ?? '') !== (other.error_type ?? '')) continue;
        const s = similar(anchor.title, other.title);
        if (s >= threshold) members.push({ l: other, s });
      }
      if (members.length === 0) continue;
      used.add(anchor.id);
      for (const m of members) used.add(m.l.id);
      const minSim = Math.min(...members.map((m) => m.s));
      out.push({
        project_slug: anchor.project_slug,
        target_id: anchor.id,
        source_ids: members.map((m) => m.l.id).sort(),
        similarity: Math.round(minSim * 100) / 100,
        reason: `${members.length + 1} ${anchor.kind} lessons say the same thing (similarity ${minSim.toFixed(2)}+); keep the one with ${anchor.session_count} session(s)`,
      });
    }
  }
  return out;
}

/** For callers holding recalled lessons. */
export function fromRecalled(l: RecalledLesson): ConsolidationLesson {
  return { id: l.id, project_slug: l.project_slug, kind: l.kind, title: l.title, error_type: l.error_type, status: l.status, origin: l.origin, session_count: l.session_count, first_seen_at: l.first_seen_at, approved_at: l.approved_at ?? null };
}
