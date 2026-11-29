/**
 * Turns: everything the human said, labelled, and what the agent did.
 *
 *   WATCHTOWER_RECORD_TURNS=0          do not store turns at all
 *   WATCHTOWER_RECORD_AGENT_TURNS=0    store only what the human said
 *   WATCHTOWER_TURNS_EXCLUDE=personal  never store turns labelled with any
 *                                      of these categories (comma-separated)
 *
 * Text is redacted before it is stored, like everything else.
 */

import { createHash } from 'node:crypto';
import { rpcWatchtower } from '../lib/db.js';
import { redactSecrets } from '../lib/redact.js';
import { stripInvisible } from './sanitize.js';
import { classifyTurn, TURN_CATEGORIES, type TurnCategory } from './classify.js';
import type { Turn } from './transcript.js';

export interface TurnRow {
  turn_key: string;
  ordinal: number;
  role: string;
  tool: string | null;
  category: TurnCategory;
  categories: TurnCategory[];
  confidence: number;
  text: string;
  occurred_at: string | null;
}

export interface TurnPolicy {
  enabled: boolean;
  agent: boolean;
  exclude: Set<TurnCategory>;
}

export function turnPolicy(e: NodeJS.ProcessEnv = process.env): TurnPolicy {
  const exclude = new Set<TurnCategory>();
  for (const raw of (e.WATCHTOWER_TURNS_EXCLUDE ?? '').split(',')) {
    const c = raw.trim().toLowerCase();
    if ((TURN_CATEGORIES as readonly string[]).includes(c)) exclude.add(c as TurnCategory);
  }
  return { enabled: e.WATCHTOWER_RECORD_TURNS !== '0', agent: e.WATCHTOWER_RECORD_AGENT_TURNS !== '0', exclude };
}

/** Label and key a session's turns. Pure; no I/O. */
export function buildTurnRows(turns: Turn[], ctx: { inRepo?: boolean }, policy: TurnPolicy = turnPolicy()): TurnRow[] {
  if (!policy.enabled) return [];
  const seen = new Map<string, number>();
  const rows: TurnRow[] = [];
  for (const t of turns) {
    const text = t.text.trim();
    if (text === '' || t.role === 'other') continue;
    const isUser = t.role === 'user';
    if (!isUser && !policy.agent) continue;
    const c = classifyTurn(text, { role: t.role, inRepo: ctx.inRepo });
    if (c.categories.some((x) => policy.exclude.has(x))) continue;
    // Same role and text twice in one session ("yes", "continue") are two
    // turns; the occurrence number keeps their keys apart and stable.
    const base = `${t.role}\u0000${t.tool ?? ''}\u0000${text}`;
    const nth = (seen.get(base) ?? 0) + 1;
    seen.set(base, nth);
    rows.push({
      turn_key: createHash('sha256').update(`${base}\u0000${nth}`).digest('hex').slice(0, 32),
      ordinal: t.index,
      role: t.role === 'tool_error' || t.role === 'tool' || t.role === 'assistant' ? t.role : 'user',
      tool: t.tool,
      category: c.category,
      categories: c.categories,
      confidence: c.confidence,
      text: stripInvisible(redactSecrets(text.slice(0, 8000)).redacted),
      occurred_at: t.timestamp !== undefined && !Number.isNaN(Date.parse(t.timestamp)) ? t.timestamp : null,
    });
  }
  return rows;
}

/** Persist turns in batches. Returns rows written. */
export async function recordTurns(sessionId: string, project: string | null, source: string, rows: TurnRow[]): Promise<number> {
  let n = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const { data, error } = await rpcWatchtower('record_turns', {
      p_session_id: sessionId,
      p_project_slug: project,
      p_source: source,
      p_turns: rows.slice(i, i + 500),
    });
    if (error !== null) throw new Error(`record_turns failed: ${error.message}`);
    n += typeof data === 'number' ? data : 0;
  }
  return n;
}
