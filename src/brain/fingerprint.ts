/**
 * Error normalization and fingerprinting.
 *
 * Two errors that differ only in a path, a line number, a temp dir, a
 * uuid, a port or a timestamp are the same problem. Grouping them is
 * what lets Watchtower say "seen 4 times in 3 sessions" instead of
 * storing four unrelated strings. The approach follows Sentry-style
 * grouping: keep the error type and the message shape, throw away the
 * values that change on every run, hash what is left.
 *
 * Pure functions, no I/O. Safe to run inline in the webhook.
 */

import { createHash } from 'node:crypto';

/** Placeholder tokens. Kept short so they survive into the brief. */
const P = {
  path: '<path>',
  file: '<file>',
  num: '<n>',
  hex: '<hex>',
  uuid: '<uuid>',
  str: '<str>',
  url: '<url>',
  time: '<time>',
  ip: '<ip>',
} as const;

const RE_UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const RE_ISO_TIME = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?\b/g;
const RE_CLOCK = /\b\d{1,2}:\d{2}:\d{2}(\.\d+)?\b/g;
const RE_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s'"`)>\]]+/gi;
const RE_IPV4 = /\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g;
const RE_HEX = /\b0x[0-9a-f]+\b|\b[0-9a-f]{12,}\b/gi;
// Absolute or relative paths with at least one separator. The basename is
// kept because "auth.spec.ts" is signal; the directory is not.
const RE_PATH = /(?:[A-Za-z]:)?(?:~|\.{1,2}|[\w@.+-]+)?(?:[\\/][\w@.+-]+)+[\\/]?/g;
const RE_LINE_COL = /([\w.-]+\.[a-z0-9]{1,6})(?::\d+){1,2}\b/gi;
const RE_PAREN_LINE = /\((?:line\s*)?\d+(?:[,:]\s*\d+)?\)/gi;
const RE_LINE_WORD = /\b(line|col|column|position|offset|port|pid|attempt)\s+\d+/gi;
const RE_QUOTED = /(['"`])(?:(?!\1).){1,200}\1/g;
const RE_NUMBER = /\b\d+(\.\d+)?(ms|s|m|h|kb|mb|gb|b|%)?\b/gi;
const RE_SPACE = /\s+/g;

/** Error-type prefixes we can recognise at the start of a normalized line. */
const RE_ERROR_TYPE = /^((?:[A-Z][\w$]*)?(?:Error|Exception|Warning|Failure|Panic)|error\[E\d+\]|error TS\d+|E\d{3,}|ERR_[A-Z_]+|npm ERR!|fatal|panic|FAIL|Traceback|SyntaxError|Segmentation fault)/;

/**
 * Normalize one error line so that run-specific values are replaced by
 * stable placeholders.
 *
 * `keepQuoted` keeps short quoted identifiers ("Cannot find module 'zod'"
 * is a different problem from "Cannot find module 'hono'"). Long or
 * path-like quoted strings are always collapsed.
 */
export function normalizeErrorMessage(input: string, keepQuoted = true): string {
  let s = input.trim();
  // Collapse ANSI colour codes that test runners love.
  s = s.replace(/\u001b\[[0-9;]*m/g, '');
  s = s.replace(RE_UUID, P.uuid);
  s = s.replace(RE_ISO_TIME, P.time);
  s = s.replace(RE_CLOCK, P.time);
  s = s.replace(RE_URL, P.url);
  s = s.replace(RE_IPV4, P.ip);
  s = s.replace(RE_LINE_COL, '$1');
  s = s.replace(RE_PATH, (m) => {
    const parts = m.split(/[\\/]/).filter((p) => p.length > 0);
    const base = parts[parts.length - 1];
    if (base === undefined) return P.path;
    // The file name is signal; the directory it sits in is not.
    if (/\.[a-z0-9]{1,6}$/i.test(base)) return base;
    // "and/or", "TCP/IP": words with a slash, not paths. Only rooted
    // matches (/, ~, ., C:) without an extension collapse to <path>.
    return /^(?:[A-Za-z]:|~|\.|[\\/])/.test(m) ? P.path : m;
  });
  s = s.replace(RE_QUOTED, (m, q: string) => {
    const inner = m.slice(1, -1);
    if (keepQuoted && inner.length <= 60 && !/[\s\\/]/.test(inner) && !/^\d+$/.test(inner)) {
      return `${q}${inner}${q}`;
    }
    return P.str;
  });
  s = s.replace(RE_HEX, P.hex);
  s = s.replace(RE_PAREN_LINE, '');
  s = s.replace(RE_LINE_WORD, (_m, w: string) => `${w} ${P.num}`);
  s = s.replace(RE_NUMBER, (m) => (m.startsWith('<') ? m : P.num));
  s = s.replace(RE_SPACE, ' ').trim();
  // Keep fingerprints bounded: the first 240 chars carry the identity.
  return s.slice(0, 240);
}

/** Pull a short error type ("TypeError", "error TS2345", "npm ERR!") from a line. */
export function errorType(line: string): string | null {
  const trimmed = line.replace(/^\s*(?:\[[^\]]*\]\s*)?(?:Uncaught\s+)?/, '');
  const m = RE_ERROR_TYPE.exec(trimmed);
  if (m !== null) return m[1] ?? null;
  // Compilers put the location first: "src/a.ts(3,10): error TS2305: …",
  // "a.rs:4:5: error[E0308]: …", "x.py:3: TypeError: …".
  const coded = /\b(error TS\d+|error\[E\d+\]|ERR_[A-Z_]+)/.exec(line);
  if (coded !== null) return coded[1] ?? null;
  const named = /:\s*((?:[A-Z][\w$]*)?(?:Error|Exception))\b/.exec(line);
  return named === null ? null : (named[1] ?? null);
}

/**
 * Stable fingerprint for an error: type plus normalized message, scoped
 * to a project so two repos never share a lesson by accident.
 */
export function fingerprintError(project: string | null, normalized: string, type: string | null): string {
  const h = createHash('sha256');
  h.update(project ?? '');
  h.update('\u0000');
  h.update(type ?? '');
  h.update('\u0000');
  h.update(normalized.toLowerCase());
  return h.digest('hex').slice(0, 32);
}

/** Fingerprint for a free-text lesson (dead end, decision, fix). */
export function fingerprintText(project: string | null, kind: string, text: string): string {
  const normalized = normalizeErrorMessage(text, true)
    .toLowerCase()
    .replace(/[^\w<> ]+/g, ' ')
    .replace(RE_SPACE, ' ')
    .trim();
  const h = createHash('sha256');
  h.update(project ?? '');
  h.update('\u0000');
  h.update(kind);
  h.update('\u0000');
  h.update(normalized);
  return h.digest('hex').slice(0, 32);
}
