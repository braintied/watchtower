/**
 * Per-model gating: show memory only where it is measured to help.
 *
 * Why: memory lowered the strongest models' resolution by 2.0-9.1 points
 * while helping weaker ones (REM, arXiv 2610.27377), harmed 4.8-9.9% of
 * tasks (MemDev-Bench, 2610.27524), and fixed memory rules hurt frontier
 * models most (Anthropic, "Components of agent memory", Nov 2026). No
 * study compares model families, so Watchtower measures its own.
 *
 * Unit: (lesson class, model, harness). Each has a profile:
 *   pilot       randomised: shown in the "on" arm, withheld in "off"
 *   on          shown; measured to help
 *   index_only  one-line pointers; detail through the recall tool
 *   off         not injected
 * Unmeasured triples start in pilot, with the evidence-based prior:
 * frontier models get pointers for everything except repo-specific facts
 * and the human's own preferences; other models get full lines.
 *
 * Human preferences (corrections) are never withheld: the human said it.
 *
 * Pure functions; the service does the I/O.
 */

import { createHash } from 'node:crypto';
import type { RecalledLesson } from './brief.js';

export const LESSON_CLASSES = ['preference', 'constraint', 'toolchain_fix', 'generic_error', 'repo_error', 'repo_fact'] as const;
export type LessonClass = (typeof LESSON_CLASSES)[number];
export type GateState = 'pilot' | 'on' | 'index_only' | 'off';
export type Presentation = 'full' | 'index';

export interface Profile {
  lesson_class: string;
  model: string;
  harness: string;
  state: GateState;
  presentation: Presentation;
  holdout: number;
}

/** Deterministic class for a recalled lesson. */
export function lessonClass(l: Pick<RecalledLesson, 'kind' | 'scope' | 'resolution'>): LessonClass {
  if (l.kind === 'correction') return 'preference';
  if (l.kind === 'dead_end') return 'constraint';
  if (l.kind === 'error') {
    if (l.resolution !== null && /^`[^`]+` passed (?:after|on retry)/.test(l.resolution)) return 'toolchain_fix';
    if (l.scope === 'toolchain') return 'generic_error';
    return 'repo_error';
  }
  return 'repo_fact';
}

export type ModelTier = 'frontier' | 'standard' | 'local' | 'unknown';

const DEFAULT_FRONTIER = /(?:opus|fable|mythos|sonnet-5|gpt-5|o[34]-|gemini-[3-9](?:\.\d)?-pro|grok-[4-9])/i;
const DEFAULT_LOCAL = /(?:ollama|llama|qwen|deepseek|kimi|glm|gpt-oss|mistral|phi-|gemma|minimax|:\d+b\b|\d+b-)/i;

/** Rough capability tier from a model id. Override with env regexes. */
export function modelTier(model: string | null | undefined, e: NodeJS.ProcessEnv = process.env): ModelTier {
  if (model === null || model === undefined || model.trim() === '') return 'unknown';
  const frontier = e.WATCHTOWER_FRONTIER_MODELS !== undefined && e.WATCHTOWER_FRONTIER_MODELS !== '' ? new RegExp(e.WATCHTOWER_FRONTIER_MODELS, 'i') : DEFAULT_FRONTIER;
  const local = e.WATCHTOWER_LOCAL_MODELS !== undefined && e.WATCHTOWER_LOCAL_MODELS !== '' ? new RegExp(e.WATCHTOWER_LOCAL_MODELS, 'i') : DEFAULT_LOCAL;
  if (local.test(model)) return 'local';
  if (frontier.test(model)) return 'frontier';
  return 'standard';
}

/** Character budget for the injected brief, by tier. */
export function briefBudget(model: string | null | undefined, e: NodeJS.ProcessEnv = process.env): number {
  const tier = modelTier(model, e);
  const override = Number(e[`WATCHTOWER_BRIEF_CHARS_${tier.toUpperCase()}`]);
  if (Number.isFinite(override) && override >= 200) return Math.min(override, 9500);
  // Local models: smaller context, weaker instruction following (Ollama's
  // own guidance is 64k+ context for agents). Frontier: pointers, mostly.
  return { local: 2000, frontier: 3500, standard: 6000, unknown: 6000 }[tier];
}

export function priorProfile(cls: LessonClass, model: string, harness: string, e: NodeJS.ProcessEnv = process.env): Profile {
  const tier = modelTier(model, e);
  const keepFull = cls === 'repo_error' || cls === 'repo_fact' || cls === 'preference';
  return { lesson_class: cls, model, harness, state: 'pilot', presentation: tier === 'frontier' && !keepFull ? 'index' : 'full', holdout: defaultHoldout(e) };
}

export function defaultHoldout(e: NodeJS.ProcessEnv = process.env): number {
  if (e.WATCHTOWER_GATING === 'off') return 0;
  const n = Number(e.WATCHTOWER_HOLDOUT);
  return Number.isFinite(n) && n >= 0 && n <= 0.5 && e.WATCHTOWER_HOLDOUT !== undefined && e.WATCHTOWER_HOLDOUT !== '' ? n : 0.15;
}

/** Most specific stored profile wins: exact, model + any harness, any model + harness, any + any, then the prior. */
export function resolveProfile(rows: Profile[], cls: LessonClass, model: string, harness: string, e: NodeJS.ProcessEnv = process.env): Profile {
  const order: Array<[string, string]> = [[model, harness], [model, '*'], ['*', harness], ['*', '*']];
  for (const [m, h] of order) {
    const hit = rows.find((r) => r.lesson_class === cls && r.model === m && r.harness === h);
    if (hit !== undefined) return { ...hit, holdout: e.WATCHTOWER_GATING === 'off' ? 0 : hit.holdout };
  }
  return priorProfile(cls, model, harness, e);
}

/** Session-level, deterministic arm: the same session always gets the same arm per class. */
export function arm(sessionKey: string, cls: string, holdout: number): 'on' | 'off' {
  if (holdout <= 0) return 'on';
  const h = createHash('sha256').update(`${sessionKey}\u0000${cls}\u0000arm`).digest();
  return h.readUInt32BE(0) / 0xffffffff < holdout ? 'off' : 'on';
}

export interface InjectionRecord {
  lesson_class: LessonClass;
  arm: 'on' | 'off';
  presentation: Presentation;
  lesson_ids: string[];
}

export interface GatedLesson extends RecalledLesson {
  presentation: Presentation;
}

export interface GatePlan {
  shown: GatedLesson[];
  records: InjectionRecord[];
}

/** Decide, per lesson, show (full or pointer) or withhold; and what to log. */
export function planGate(
  lessons: RecalledLesson[],
  ctx: { sessionKey: string | null; model: string | null; harness: string | null },
  profiles: Profile[],
  e: NodeJS.ProcessEnv = process.env,
): GatePlan {
  const model = ctx.model ?? '?';
  const harness = ctx.harness ?? '?';
  const byClass = new Map<LessonClass, { profile: Profile; arm: 'on' | 'off'; ids: string[] }>();
  const shown: GatedLesson[] = [];
  for (const l of lessons) {
    const cls = lessonClass(l);
    let entry = byClass.get(cls);
    if (entry === undefined) {
      const profile = resolveProfile(profiles, cls, model, harness, e);
      // No session key (a plain API query): nothing to randomise or attribute.
      const a = profile.state === 'pilot' && cls !== 'preference' && ctx.sessionKey !== null ? arm(ctx.sessionKey, cls, profile.holdout) : 'on';
      entry = { profile, arm: a, ids: [] };
      byClass.set(cls, entry);
    }
    const { profile } = entry;
    if (profile.state === 'off' && cls !== 'preference') continue;
    entry.ids.push(l.id);
    if (entry.arm === 'off') continue;
    const presentation: Presentation = profile.state === 'index_only' ? 'index' : profile.presentation;
    shown.push({ ...l, presentation });
  }
  const records: InjectionRecord[] = [];
  for (const [cls, v] of byClass) {
    if (v.ids.length === 0) continue;
    records.push({ lesson_class: cls, arm: v.arm, presentation: v.profile.state === 'index_only' ? 'index' : v.profile.presentation, lesson_ids: v.ids });
  }
  return { shown, records };
}

// ─── decisions ───────────────────────────────────────────────────────────────

export interface ReportRow {
  lesson_class: string;
  model: string;
  harness: string;
  arm: 'on' | 'off';
  sessions: number;
  lessons_exposed: number;
  lessons_recurred: number;
  avg_tool_errors: number | null;
  avg_corrections: number | null;
  avg_messages: number | null;
  avg_chars: number | null;
}

export interface Decision {
  lesson_class: string;
  model: string;
  harness: string;
  on: { exposed: number; recurrence: number | null; sessions: number };
  off: { exposed: number; recurrence: number | null; sessions: number };
  /** Off-arm recurrence minus on-arm recurrence, with a 95% interval. Positive means showing it helped. */
  benefit: { estimate: number; low: number; high: number } | null;
  harm: boolean;
  suggestion: GateState | 'keep';
  reason: string;
}

export const MIN_EXPOSURES = 30;
export const ENOUGH_EXPOSURES = 200;

/**
 * Conservative: "on" only when the interval for benefit excludes zero;
 * pointer-only when showing it costs more corrections, or when there is
 * plenty of data and still no measurable benefit; otherwise keep piloting.
 */
export function decide(rows: ReportRow[]): Decision[] {
  const triples = new Map<string, { on?: ReportRow; off?: ReportRow }>();
  for (const r of rows) {
    const k = `${r.lesson_class}\u0000${r.model}\u0000${r.harness}`;
    const t = triples.get(k) ?? {};
    t[r.arm] = r;
    triples.set(k, t);
  }
  const out: Decision[] = [];
  for (const [k, t] of triples) {
    const [lesson_class, model, harness] = k.split('\u0000') as [string, string, string];
    const on = t.on;
    const off = t.off;
    const rate = (r?: ReportRow) => (r !== undefined && r.lessons_exposed > 0 ? r.lessons_recurred / r.lessons_exposed : null);
    const d: Decision = {
      lesson_class,
      model,
      harness,
      on: { exposed: on?.lessons_exposed ?? 0, recurrence: rate(on), sessions: on?.sessions ?? 0 },
      off: { exposed: off?.lessons_exposed ?? 0, recurrence: rate(off), sessions: off?.sessions ?? 0 },
      benefit: null,
      harm: false,
      suggestion: 'keep',
      reason: '',
    };
    if (on === undefined || off === undefined || d.on.exposed < MIN_EXPOSURES || d.off.exposed < MIN_EXPOSURES) {
      d.reason = `not enough data yet (need ${MIN_EXPOSURES}+ exposures per arm; have ${d.on.exposed} shown, ${d.off.exposed} withheld)`;
      out.push(d);
      continue;
    }
    const p1 = d.off.recurrence ?? 0;
    const p2 = d.on.recurrence ?? 0;
    const se = Math.sqrt((p1 * (1 - p1)) / d.off.exposed + (p2 * (1 - p2)) / d.on.exposed);
    const est = p1 - p2;
    d.benefit = { estimate: est, low: est - 1.96 * se, high: est + 1.96 * se };
    const corrOn = on.avg_corrections ?? 0;
    const corrOff = off.avg_corrections ?? 0;
    d.harm = on.sessions >= MIN_EXPOSURES && off.sessions >= 10 && corrOn > corrOff * 1.5 + 0.05;
    if (d.harm) {
      d.suggestion = 'index_only';
      d.reason = `more human corrections when shown (${corrOn.toFixed(2)} vs ${corrOff.toFixed(2)} per session)`;
    } else if (d.benefit.low > 0) {
      d.suggestion = 'on';
      d.reason = `recurs less when shown: ${(p2 * 100).toFixed(1)}% vs ${(p1 * 100).toFixed(1)}% withheld (benefit ${(est * 100).toFixed(1)} pts, 95% CI ${(d.benefit.low * 100).toFixed(1)} to ${(d.benefit.high * 100).toFixed(1)})`;
    } else if (d.benefit.high < 0) {
      d.suggestion = 'index_only';
      d.reason = `recurs more when shown: ${(p2 * 100).toFixed(1)}% vs ${(p1 * 100).toFixed(1)}% withheld`;
    } else if (d.on.exposed >= ENOUGH_EXPOSURES && d.off.exposed >= ENOUGH_EXPOSURES) {
      d.suggestion = 'index_only';
      d.reason = `no measurable benefit after ${d.on.exposed + d.off.exposed} exposures; pointers cost less context`;
    } else {
      d.reason = `inconclusive so far (benefit ${(est * 100).toFixed(1)} pts, 95% CI ${(d.benefit.low * 100).toFixed(1)} to ${(d.benefit.high * 100).toFixed(1)}); keep piloting`;
    }
    out.push(d);
  }
  return out.sort((a, b) => a.lesson_class.localeCompare(b.lesson_class) || a.model.localeCompare(b.model));
}
