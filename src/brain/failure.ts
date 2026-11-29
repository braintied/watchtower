/**
 * Failure-triggered recall: the moment a tool call fails, has this error
 * been seen before, and what worked?
 *
 * The fingerprint is computed exactly as the extractor computes it, so a
 * live failure matches the lesson its earlier occurrences produced. Same
 * project first; then the error's project-independent signature, which
 * finds toolchain knowledge from other repositories.
 *
 * Modes (WATCHTOWER_FAILURE_RECALL):
 *   observe (default)  match and log "would have shown" as the withheld
 *                      arm; print nothing. No study measures cross-session
 *                      "you tried this before" warnings, so Watchtower
 *                      learns how often it would fire before it speaks.
 *   inform             print a factual note (once per lesson per session),
 *                      subject to per-model gating like the brief.
 *   off                do nothing.
 */

import { errorType, fingerprintError, normalizeErrorMessage } from './fingerprint.js';
import { firstErrorLine } from './extract.js';

export type FailureMode = 'observe' | 'inform' | 'off';

export function failureMode(e: NodeJS.ProcessEnv = process.env): FailureMode {
  const v = (e.WATCHTOWER_FAILURE_RECALL ?? 'observe').toLowerCase();
  return v === 'inform' || v === 'off' ? v : 'observe';
}

export interface FailureKey {
  normalized: string;
  type: string | null;
  fingerprint: string;
  signature: string;
}

/** The lesson keys for a failure's text, or null when it is not an error we can recognise. */
export function failureKey(project: string | null, errorText: string): FailureKey | null {
  const line = firstErrorLine(errorText, false);
  if (line === null) return null;
  const normalized = normalizeErrorMessage(line);
  if (normalized.length < 8) return null;
  const type = errorType(line);
  return { normalized, type, fingerprint: fingerprintError(project, normalized, type), signature: fingerprintError(null, normalized, type) };
}

export interface FailureLesson {
  id: string;
  project_slug: string | null;
  title: string;
  attempted: string | null;
  resolution: string | null;
  status: string;
  session_count: number;
  kind: string;
}

const one = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

/** A factual note, phrased as history rather than an order. */
export function failureNote(l: FailureLesson, otherProject: boolean): string {
  const where = otherProject && l.project_slug !== null ? ` in ${l.project_slug}` : '';
  const seen = `${l.session_count} past session${l.session_count === 1 ? '' : 's'}${where}`;
  const fix = l.resolution !== null ? ` What worked then: ${one(l.resolution, 240)}.` : ' It was not solved then.';
  const tried = l.attempted !== null ? ` Tried without success: ${one(l.attempted, 160)}.` : '';
  return `Watchtower: this error was seen in ${seen}.${fix}${tried} [wt:${l.id.replace(/-/g, '').slice(0, 8)}] (history; check it against the current code)`;
}
