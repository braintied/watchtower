/**
 * Promote durable lessons into a repo's own instruction files.
 *
 * What the evidence says, and what this file does about it:
 *
 *  - Rules files are context the model weighs, not configuration it
 *    obeys, and LLM-written ones do not reliably help while adding 20%+
 *    cost (AGENTS.md study, arXiv 2602.11988v3). Self-generated skills
 *    score 8-11 points below none (SkillsBench v4). So nothing an agent
 *    wrote reaches a rules file on its own say-so: agent-origin lessons
 *    and human corrections need two sessions of evidence or a human
 *    approval.
 *  - Anthropic's guidance: add a line after the same mistake happens
 *    twice; plain wording, no IMPORTANT / ALL CAPS (newer models
 *    over-apply emphatic rules). Lines here are attributed facts with
 *    their evidence count and an id, not orders.
 *  - Hidden-Unicode rules backdoors (Pillar, 2025): output is stripped of
 *    format characters, and the block carries a content hash so an edit
 *    inside it shows up on the next export.
 *
 * The block is delimited with HTML comments, which Claude Code strips
 * before injecting a file, so the markers cost no context.
 */

import { createHash } from 'node:crypto';
import type { RecalledLesson } from './brief.js';
import { stripInvisible } from './sanitize.js';

export const RULES_BEGIN_PREFIX = '<!-- watchtower:begin';
export const RULES_END = '<!-- watchtower:end -->';
const MAX_RULES = 25;
/** Codex reads 32 KiB across all AGENTS.md levels; stay far below. */
export const MAX_RULES_BYTES = 6000;

function one(s: string, n: number): string {
  const t = stripInvisible(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/** Short stable id that ties a rules line back to its lesson. */
export function ruleId(l: Pick<RecalledLesson, 'id'>): string {
  return l.id.replace(/-/g, '').slice(0, 8);
}

/** Lessons worth a permanent line in a rules file. */
export function promotable(l: RecalledLesson): boolean {
  if (l.status === 'dismissed' || l.status === 'superseded') return false;
  const approved = l.approved_at !== undefined && l.approved_at !== null;
  if (approved || l.origin === 'human') return true;
  // Everything below needs repeated evidence; one write is not enough.
  if (l.kind === 'correction') return l.confidence >= 0.6 && l.session_count >= 2;
  if (l.origin === 'agent') return l.session_count >= 2;
  if (l.kind === 'error') return l.resolution !== null && (l.session_count >= 2 || l.confidence >= 0.75);
  if (l.kind === 'dead_end') return l.session_count >= 2;
  if (l.kind === 'fix' || l.kind === 'insight') return l.session_count >= 2;
  return false;
}

function evidence(l: RecalledLesson): string {
  const n = l.session_count;
  const seen = n <= 0 ? 'recorded once' : `${n} session${n === 1 ? '' : 's'}`;
  return `(${seen}; [wt:${ruleId(l)}])`;
}

/** One factual, attributed line. */
export function ruleLine(l: RecalledLesson): string {
  const title = one(l.title, 240);
  switch (l.kind) {
    case 'correction':
      return `- The human asked for this in past sessions: "${title}" ${evidence(l)}`;
    case 'error': {
      const fix = l.resolution !== null ? ` was fixed by: ${one(l.resolution, 220)}` : ' has no recorded fix';
      const tried = l.attempted !== null ? ` An attempt that did not fix it: ${one(l.attempted, 120)}.` : '';
      const back = l.regressed ? ' It has returned after an earlier fix.' : '';
      return `- \`${one(l.title, 160)}\`${fix}.${tried}${back} ${evidence(l)}`;
    }
    case 'dead_end':
      return `- Tried in past sessions without success: ${title} ${evidence(l)}`;
    default:
      return `- ${title} ${evidence(l)}`;
  }
}

function hashOf(body: string): string {
  return createHash('sha256').update(body).digest('hex').slice(0, 16);
}

export function renderRules(lessons: RecalledLesson[], opts: { project: string | null; target: 'markdown' | 'cursor'; maxBytes?: number }): string {
  const budget = opts.maxBytes ?? MAX_RULES_BYTES;
  const keep = lessons.filter(promotable).slice(0, MAX_RULES);
  const human = keep.filter((l) => l.kind === 'correction').map(ruleLine);
  const learned = keep.filter((l) => l.kind !== 'correction').map(ruleLine);
  const lines: string[] = ['## Learned from past sessions (Watchtower)', ''];
  if (keep.length === 0) {
    lines.push('Nothing has enough evidence for a rule yet.');
  } else {
    lines.push('Facts from this repository\'s session history. Each line cites how often it was seen; check it against the current code.', '');
    // Fill within the byte budget, best-ranked first; never cut a line.
    let used = lines.join('\n').length + 200;
    const fit = (arr: string[]) => arr.filter((line) => {
      if (used + line.length + 1 > budget) return false;
      used += line.length + 1;
      return true;
    });
    const h = fit(human);
    const k = fit(learned);
    if (h.length > 0) lines.push(...h, '');
    if (k.length > 0) lines.push(...k, '');
  }
  const body = stripInvisible(lines.join('\n').trimEnd());
  const block = [`${RULES_BEGIN_PREFIX} sha256=${hashOf(body)} (generated by \`watchtower export-rules\`; edits inside are replaced) -->`, body, RULES_END].join('\n');
  if (opts.target === 'cursor') {
    return ['---', `description: Lessons Watchtower learned from past agent sessions${opts.project !== null ? ` on ${opts.project}` : ''}`, 'alwaysApply: true', '---', '', block, ''].join('\n');
  }
  return `${block}\n`;
}

export class RulesBlockError extends Error {}

export interface MergeResult {
  text: string;
  /** The block found in the file had been edited since it was written. */
  edited: boolean;
}

/** Replace the managed block in a file's text, or append one. */
export function mergeRulesBlock(existing: string, block: string): MergeResult {
  const start = existing.indexOf(RULES_BEGIN_PREFIX);
  const end = existing.indexOf(RULES_END);
  const fresh = block.trimEnd();
  if (start !== -1 && (end === -1 || end < start)) {
    throw new RulesBlockError('found a watchtower:begin marker without a matching watchtower:end; fix the file by hand, then export again');
  }
  if (start !== -1) {
    const old = existing.slice(start, end + RULES_END.length);
    const header = old.split('\n')[0] ?? '';
    const recorded = /sha256=([0-9a-f]{16})/.exec(header)?.[1];
    const inner = old.slice(header.length + 1, old.length - RULES_END.length).trimEnd();
    const edited = recorded !== undefined && hashOf(inner) !== recorded;
    return { text: existing.slice(0, start) + fresh + existing.slice(end + RULES_END.length), edited };
  }
  const sep = existing.length === 0 ? '' : existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return { text: `${existing}${sep}${fresh}\n`, edited: false };
}

/** Rule ids (`[wt:xxxxxxxx]`) present in a file's text. */
export function idsInRules(text: string): string[] {
  return [...new Set([...text.matchAll(/\[wt:([0-9a-f]{8})\]/g)].map((m) => m[1] ?? ''))].filter((x) => x !== '');
}
