/**
 * Deterministic lesson extraction.
 *
 * Reads a transcript and returns what a future session should know:
 *
 *   error       an error came back (from a tool, or pasted by the human)
 *   dead_end    the agent said an approach did not work
 *   fix         the agent named a root cause or a fix
 *   correction  the human told the agent to stop or never do something
 *
 * No model is called. The heuristics are tuned for precision over
 * recall: a brief full of noise trains people to ignore it. The
 * optional analyzer (src/inngest/session-analyzer.ts) can add
 * model-written lessons on top when a provider is configured.
 */

import { errorType, fingerprintError, fingerprintText, normalizeErrorMessage } from './fingerprint.js';
import { sentences, type Turn } from './transcript.js';

export type LessonKind = 'error' | 'dead_end' | 'fix' | 'correction';
export type LessonStatus = 'open' | 'resolved';

export interface LessonCandidate {
  kind: LessonKind;
  fingerprint: string;
  /** Normalized, short. What the brief prints. */
  title: string;
  error_type: string | null;
  /** A real (redacted) excerpt from this session. */
  example: string;
  /** What was tried right before the error, when it could be seen. */
  attempted: string | null;
  /** What made it go away, when the session showed that. */
  resolution: string | null;
  status: LessonStatus;
  /** 0..1, how sure the heuristic is. */
  confidence: number;
  /** Turn index of the last time this was seen in the session. */
  turn_index: number;
  tool: string | null;
}

const MAX_EXAMPLE = 500;
const MAX_ATTEMPT = 300;
const MAX_RESOLUTION = 400;
const MAX_LESSONS_PER_SESSION = 40;

// A line that is an error, not prose about errors.
const RE_ERROR_LINE = new RegExp(
  [
    String.raw`^\s*(?:Uncaught\s+)?(?:[A-Z][\w$]*)?(?:Error|Exception)\b[:\s]`,
    String.raw`^\s*error(?:\[E\d+\]|\s+TS\d+)?:`,
    String.raw`^\s*.*\berror\s+TS\d+:`,
    String.raw`^\s*npm ERR!`,
    String.raw`^\s*(?:fatal|panic|FATAL|PANIC):`,
    String.raw`^\s*Traceback \(most recent call last\)`,
    String.raw`^\s*(?:FAIL|FAILED)\b`,
    String.raw`^\s*✗|^\s*×|^\s*✕`,
    String.raw`^\s*E\s{2,}\S`,
    String.raw`^\s*\S+:\d+:\d+:\s*error\b`,
    String.raw`\bcommand not found\b`,
    String.raw`\bNo such file or directory\b`,
    String.raw`\bPermission denied\b`,
    String.raw`\bECONNREFUSED\b|\bETIMEDOUT\b|\bENOENT\b|\bEADDRINUSE\b|\bEACCES\b`,
    String.raw`\bSegmentation fault\b`,
    String.raw`\bExit code [1-9]\d*\b`,
  ].join('|'),
);

// Lines that look like errors but are noise for a brief.
const RE_ERROR_NOISE = /^\s*(?:at\s|\^|~+$|\d+\s*\||-{3,}|={3,})|^\s*Exit code \d+\s*$/;

const RE_DEAD_END = new RegExp(
  [
    String.raw`\b(?:didn't|did not|doesn't|does not|won't|will not|isn't going to)\s+(?:work|help|fix|solve|resolve)\b`,
    String.raw`\b(?:that|this|the)\s+(?:approach|attempt|fix|change|idea)\s+(?:failed|didn't work|did not work|made it worse|broke)\b`,
    String.raw`\b(?:still|again)\s+(?:fail(?:s|ing)?|broken|erroring|the same error)\b`,
    String.raw`\breverting\b|\brevert(?:ed)? (?:the|this|my|that) change\b`,
    String.raw`\bdead end\b|\bruled out\b`,
    String.raw`\b(?:is|was) not the (?:issue|cause|problem)\b`,
    // "Retrying with a longer timeout failed", "Tried pinning zod, made no difference"
    String.raw`^(?:\w+ing|tried|i tried)\b[^.]{0,80}?\b(?:failed|did(?:n't| not) (?:work|help)|made no difference|had no effect)\b`,
    String.raw`\bmade no difference\b|\bhad no effect\b|\bno luck\b`,
  ].join('|'),
  'i',
);

const RE_FIX = new RegExp(
  [
    String.raw`\bthe (?:root )?cause (?:was|is)\b`,
    String.raw`\bthe (?:real )?(?:issue|problem|bug) (?:was|is) (?:that|the|a|an)\b`,
    String.raw`\bthe fix (?:was|is)\b`,
    String.raw`\b(?:fixed|resolved) (?:it |this |the \w+ )?by\b`,
    String.raw`\bthe solution (?:was|is)\b`,
  ].join('|'),
  'i',
);

const RE_SUCCESS = /\b(?:now (?:pass(?:es|ing)?|works?|builds?|succeeds?)|all (?:\d+ )?tests? pass|tests? (?:are )?(?:now )?passing|works now|build (?:is )?(?:green|passing|succeeds)|fixed\b|resolved\b)/i;

const RE_CORRECTION = /^(?:no[,.!\s]|nope\b|don't\b|do not\b|stop\b|never\b|always\b|please (?:don't|do not|stop|never)\b|you (?:should(?:n't| not)?|must(?:n't| not)?)\b|that's (?:wrong|not right)|wrong\b|why did you\b)/i;

function clip(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

/** The first line of a block that is an error, skipping stack frames. */
function firstErrorLine(text: string, strict: boolean): string | null {
  const lines = text.split('\n');
  for (const line of lines) {
    if (line.trim().length < 6) continue;
    if (RE_ERROR_NOISE.test(line)) continue;
    if (RE_ERROR_LINE.test(line)) {
      // Python: the useful line is the last one of the traceback.
      if (/Traceback \(most recent call last\)/.test(line)) {
        const tail = lines.filter((l) => /^\w*(?:Error|Exception)\b/.test(l.trim())).pop();
        if (tail !== undefined) return tail.trim();
      }
      return line.trim();
    }
  }
  if (strict) return null;
  const first = lines.find((l) => l.trim().length >= 6 && !RE_ERROR_NOISE.test(l));
  return first === undefined ? null : first.trim();
}

function lastSentence(text: string): string | null {
  const s = sentences(text);
  return s.length > 0 ? (s[s.length - 1] ?? null) : null;
}

/** What was tried right before turn `i`: the failing command, else the agent's stated plan. */
function attemptBefore(turns: Turn[], i: number): string | null {
  for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
    const t = turns[j];
    if (t === undefined) continue;
    if (t.role === 'tool') return clip(`${t.tool ?? 'tool'}: ${t.text}`, MAX_ATTEMPT);
    if (t.role === 'assistant') {
      const s = lastSentence(t.text);
      return s === null ? null : clip(s, MAX_ATTEMPT);
    }
    if (t.role === 'user') return null;
  }
  return null;
}

interface ErrorHit {
  fingerprint: string;
  normalized: string;
  type: string | null;
  example: string;
  tool: string | null;
  first: number;
  last: number;
  attempted: string | null;
  count: number;
}

/**
 * Extract lesson candidates from one session's turns.
 *
 * `project` scopes fingerprints. Every returned candidate is unique by
 * fingerprint within the session.
 */
export function extractLessons(turns: Turn[], project: string | null): LessonCandidate[] {
  const errors = new Map<string, ErrorHit>();
  const out = new Map<string, LessonCandidate>();

  // Pass 1: errors.
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t === undefined) continue;
    let line: string | null = null;
    if (t.role === 'tool_error') line = firstErrorLine(t.text, false);
    else if (t.role === 'user') line = firstErrorLine(t.text, true);
    if (line === null) continue;
    const normalized = normalizeErrorMessage(line);
    if (normalized.length < 8) continue;
    const type = errorType(line);
    const fp = fingerprintError(project, normalized, type);
    const prev = errors.get(fp);
    if (prev !== undefined) {
      prev.last = i;
      prev.count++;
      continue;
    }
    errors.set(fp, {
      fingerprint: fp,
      normalized,
      type,
      example: clip(t.text, MAX_EXAMPLE),
      tool: t.tool,
      first: i,
      last: i,
      attempted: attemptBefore(turns, i),
      count: 1,
    });
  }

  // Pass 2: prose. Dead ends, fixes, corrections. A fix or success after
  // an error's last appearance resolves the most recent open error.
  const fixesAfter: Array<{ at: number; text: string }> = [];
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    if (t === undefined) continue;
    if (t.role === 'assistant') {
      for (const s of sentences(t.text)) {
        if (RE_FIX.test(s)) {
          fixesAfter.push({ at: i, text: s });
          const fp = fingerprintText(project, 'fix', s);
          if (!out.has(fp)) {
            out.set(fp, {
              kind: 'fix',
              fingerprint: fp,
              title: clip(s, 200),
              error_type: null,
              example: clip(s, MAX_EXAMPLE),
              attempted: null,
              resolution: clip(s, MAX_RESOLUTION),
              status: 'resolved',
              confidence: 0.6,
              turn_index: i,
              tool: null,
            });
          }
        } else if (RE_DEAD_END.test(s)) {
          const fp = fingerprintText(project, 'dead_end', s);
          if (!out.has(fp)) {
            out.set(fp, {
              kind: 'dead_end',
              fingerprint: fp,
              title: clip(s, 200),
              error_type: null,
              example: clip(s, MAX_EXAMPLE),
              attempted: attemptBefore(turns, i),
              resolution: null,
              status: 'open',
              confidence: 0.5,
              turn_index: i,
              tool: null,
            });
          }
        } else if (RE_SUCCESS.test(s)) {
          fixesAfter.push({ at: i, text: s });
        }
      }
    } else if (t.role === 'user') {
      const first = t.text.trim().split('\n')[0] ?? '';
      if (first.length >= 8 && first.length <= 400 && RE_CORRECTION.test(first) && firstErrorLine(t.text, true) === null) {
        const fp = fingerprintText(project, 'correction', first);
        if (!out.has(fp)) {
          out.set(fp, {
            kind: 'correction',
            fingerprint: fp,
            title: clip(first, 200),
            error_type: null,
            example: clip(first, MAX_EXAMPLE),
            attempted: attemptBefore(turns, i),
            resolution: null,
            status: 'open',
            confidence: 0.7,
            turn_index: i,
            tool: null,
          });
        }
      }
    }
  }

  for (const e of errors.values()) {
    // Resolved when the agent reported a fix or a success after the
    // error's last appearance and the error never came back.
    const fix = fixesAfter.find((f) => f.at > e.last);
    const resolution = fix === undefined ? null : clip(fix.text, MAX_RESOLUTION);
    out.set(e.fingerprint, {
      kind: 'error',
      fingerprint: e.fingerprint,
      title: e.normalized,
      error_type: e.type,
      example: e.example,
      attempted: e.attempted,
      resolution,
      status: resolution === null ? 'open' : 'resolved',
      // An error seen more than once in one session is a real obstacle.
      confidence: Math.min(0.95, 0.6 + 0.1 * (e.count - 1)),
      turn_index: e.last,
      tool: e.tool,
    });
  }

  return Array.from(out.values())
    .sort((a, b) => b.confidence - a.confidence || b.turn_index - a.turn_index)
    .slice(0, MAX_LESSONS_PER_SESSION);
}
