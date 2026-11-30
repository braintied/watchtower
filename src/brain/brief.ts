/**
 * Render recalled lessons as the context block an agent reads.
 *
 * Claude Code caps a hook's additionalContext at 10,000 characters and
 * replaces anything longer with a file path and a short preview, so the
 * brief is budgeted server-side (default 6,000) and drops whole lines,
 * lowest-ranked first, rather than cutting one in half.
 */

import { stripInvisible } from './sanitize.js';

export interface RecalledLesson {
  id: string;
  project_slug: string | null;
  kind: string;
  title: string;
  error_type: string | null;
  attempted: string | null;
  resolution: string | null;
  status: string;
  regressed: boolean;
  confidence: number;
  session_count: number;
  first_seen_at: string;
  last_seen_at: string;
  origin: string;
  score: number;
  files?: string[];
  /** project | global | toolchain (an error signature seen in 3+ other projects) */
  scope?: string;
  project_count?: number | null;
  /** The lesson is about a file being changed right now. */
  file_match?: boolean;
  /** A human approved this lesson for rules files. */
  approved_at?: string | null;
}

export interface RecalledSession {
  id: string;
  session_key: string;
  project_slug: string | null;
  source: string;
  title: string | null;
  ai_summary: string | null;
  category: string | null;
  message_count: number | null;
  session_started_at: string | null;
  created_at: string;
  score: number;
}

export const DEFAULT_BRIEF_CHARS = 6000;
export const MAX_BRIEF_CHARS = 9500;

export function ago(iso: string | null, now: Date = new Date()): string {
  if (iso === null) return 'unknown';
  const ms = now.getTime() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return 'unknown';
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 60) return `${d}d ago`;
  return `${Math.round(d / 30)}mo ago`;
}

function oneLine(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

function seen(l: RecalledLesson, now: Date): string {
  const n = l.session_count;
  const last = ago(l.last_seen_at, now);
  if (n === 0) return `recorded ${last}`;
  return `${n} session${n === 1 ? '' : 's'}, last ${last}`;
}

function key(s: string | null): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Drop a standalone "fix" lesson when an error lesson already carries the
 * same sentence as its resolution: the brief would say it twice.
 */
export function dedupeLessons(lessons: RecalledLesson[]): RecalledLesson[] {
  const resolutions = new Set(lessons.filter((l) => l.kind === 'error' && l.resolution !== null).map((l) => key(l.resolution)));
  const kept: RecalledLesson[] = [];
  for (const l of lessons) {
    if (l.kind === 'fix' && resolutions.has(key(l.title))) continue;
    // Near-duplicates ("Raising the timeout did not work" / "raising the
    // timeout does not work either"): keep the first, which ranks higher.
    if (kept.some((k) => k.kind === l.kind && similar(k.title, l.title) >= 0.7)) continue;
    kept.push(l);
  }
  return kept;
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'is', 'it', 'this', 'that', 'was', 'not', 'did', 'does', 'do', 'for', 'with', 'either', 'again', 'still']);
function stems(s: string): Set<string> {
  return new Set(
    key(s)
      .split(' ')
      .filter((w) => w.length > 1 && !STOP.has(w))
      .map((w) => w.replace(/(?:ing|ed|es|s)$/, '')),
  );
}

/** Jaccard similarity of two titles' word stems, 0..1. */
export function similar(a: string, b: string): number {
  const x = stems(a);
  const y = stems(b);
  if (x.size === 0 || y.size === 0) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** One markdown bullet per lesson. Exported for the MCP tools. */
export function formatLesson(l: RecalledLesson, now: Date = new Date()): string {
  return formatLessonCore(l, now) + appliesWhen(l) + lessonContext(l);
}

/**
 * When a lesson is relevant, so the agent can skip it otherwise. Reusing
 * history that does not apply is the main way memory hurts (MemDev-Bench,
 * arXiv 2610.27524). Derived from evidence, not written by a model.
 */
export function appliesWhen(l: Pick<RecalledLesson, 'files' | 'attempted' | 'kind' | 'file_match'>): string {
  if (l.kind === 'correction') return '';
  const files = (l.files ?? []).slice(0, 2);
  if (files.length > 0 && l.file_match !== true) return ` Applies when working on ${files.join(', ')}.`;
  const cmd = l.attempted !== null && l.attempted !== undefined ? /^(?:[\w.-]+:\s*)?(\S+(?:\s+\S+)?)/.exec(l.attempted.trim())?.[1] : undefined;
  if (cmd !== undefined && cmd.length <= 40 && l.kind === 'error') return ` Applies when running \`${cmd}\`.`;
  return '';
}

function lessonContext(l: RecalledLesson): string {
  const notes: string[] = [];
  if (l.scope === 'toolchain') notes.push(`seen in ${l.project_count ?? 3}+ projects${l.project_slug !== null ? `, e.g. ${l.project_slug}` : ''}`);
  if (l.file_match === true && l.files !== undefined && l.files.length > 0) notes.push(`about ${l.files.slice(0, 2).join(', ')}, which you are changing`);
  return notes.length === 0 ? '' : ` _(${notes.join('; ')})_`;
}

// Lines are attributed facts, not orders. Claude Code's hook docs ask for
// "factual statements rather than imperative system instructions"
// (imperative text can trip prompt-injection defences), and newer models
// over-apply emphatic rules, so there is no MUST, no ALL CAPS.
/** Clip, then end with exactly one period. */
function sentence(s: string, n: number): string {
  return oneLine(s, n).replace(/[.;:,\s]+$/, '');
}

function formatLessonCore(l: RecalledLesson, now: Date): string {
  const title = oneLine(l.title, 220);
  const tried = l.attempted !== null ? ` Tried without success: ${sentence(l.attempted, 160)}.` : '';
  const fixed = l.resolution !== null ? ` What worked: ${sentence(l.resolution, 220)}.` : '';
  switch (l.kind) {
    case 'error':
      if (l.regressed) {
        return `- \`${title}\` came back after an earlier fix (${seen(l, now)}).${l.resolution !== null ? ` The earlier fix: ${sentence(l.resolution, 220)}.` : ''}${tried}`;
      }
      if (l.status === 'resolved') {
        return `- \`${title}\` was solved (${seen(l, now)}).${fixed}${tried}`;
      }
      return `- \`${title}\` is unsolved (${seen(l, now)}).${tried}`;
    case 'dead_end':
      return `- An approach that did not work: ${title} (${seen(l, now)}).${tried}`;
    case 'fix':
      return `- A cause or fix found earlier: ${title} (${seen(l, now)}).`;
    case 'correction':
      return `- The human asked for this: "${title}" (${seen(l, now)}).`;
    default:
      return `- ${title} (${seen(l, now)}).${fixed}`;
  }
}

export interface BriefOptions {
  project: string | null;
  maxChars?: number;
  /** "startup" | "resume" | "clear" | "compact" | "prompt" | "query" */
  reason?: string;
  now?: Date;
  /**
   * Rule ids (`[wt:xxxxxxxx]`) already in the repo's rules files. Those
   * lessons are loaded by the agent already; repeating them in the brief
   * would give it a second copy.
   */
  knownRuleIds?: string[];
  /** A few hundred characters on the previous session here (REM-style). */
  lastSession?: LastSession | null;
}

export interface LastSession {
  session_key: string;
  source: string;
  when: string;
  goal: string | null;
  files: string[];
  solved: string[];
  open: string[];
}

export function formatLastSession(ls: LastSession, now: Date = new Date()): string[] {
  const lines: string[] = [];
  lines.push(`- ${ls.source}, ${ago(ls.when, now)}${ls.goal !== null ? `: ${oneLine(ls.goal, 140)}` : ''}`);
  if (ls.files.length > 0) lines.push(`- Files: ${ls.files.slice(0, 4).join(', ')}`);
  if (ls.solved.length > 0) lines.push(`- Solved then: ${ls.solved.slice(0, 2).map((t) => `\`${oneLine(t, 80)}\``).join(', ')}`);
  if (ls.open.length > 0) lines.push(`- Still open then: ${ls.open.slice(0, 2).map((t) => `\`${oneLine(t, 80)}\``).join(', ')}`);
  return lines;
}

/**
 * The brief. Empty string when there is nothing worth saying, so the
 * hook prints nothing and costs the agent no context.
 */
export interface BriefRender {
  text: string;
  /** Ids of the lessons that made it into the text, with how much room each took. */
  rendered: Array<{ id: string; chars: number }>;
}

/** One-line pointer: the lesson exists; detail is a recall away. */
export function formatPointer(l: RecalledLesson): string {
  const kind = l.kind === 'correction' ? 'the human asked' : l.kind === 'dead_end' ? 'did not work' : l.kind === 'error' ? (l.status === 'resolved' ? 'solved error' : 'error') : 'note';
  return `- ${oneLine(l.title, 140)} (${kind}, ${l.session_count} session${l.session_count === 1 ? '' : 's'}) [wt:${l.id.replace(/-/g, '').slice(0, 8)}]`;
}

/**
 * The brief. Empty text when there is nothing worth saying, so the hook
 * prints nothing and costs the agent no context.
 */
export function renderBriefDetailed(allLessons: Array<RecalledLesson & { presentation?: 'full' | 'index' }>, sessions: RecalledSession[], opts: BriefOptions): BriefRender {
  const now = opts.now ?? new Date();
  const known = new Set(opts.knownRuleIds ?? []);
  const lessons = known.size === 0 ? allLessons : allLessons.filter((l) => !known.has(l.id.replace(/-/g, '').slice(0, 8)));
  const budget = Math.min(opts.maxChars ?? DEFAULT_BRIEF_CHARS, MAX_BRIEF_CHARS);
  if (lessons.length === 0 && sessions.length === 0 && (opts.lastSession === undefined || opts.lastSession === null)) return { text: '', rendered: [] };

  const scope = opts.project !== null ? `\`${opts.project}\`` : 'this machine';
  const header =
    opts.reason === 'prompt' || opts.reason === 'query'
      ? `## Watchtower: past sessions on ${scope} relevant to this request`
      : `## Watchtower: what past sessions on ${scope} learned`;
  const anyIndex = lessons.some((l) => l.presentation === 'index');
  const footer =
    '_From Watchtower (your own session history). Weigh it against the code as it is now; it can be stale. ' +
    (anyIndex ? 'Lines ending in [wt:…] are pointers: the `watchtower` recall tool returns the detail. ' : '') +
    'The `watchtower` MCP tools can search further or mark a lesson wrong._';

  const unique = dedupeLessons(lessons) as Array<RecalledLesson & { presentation?: 'full' | 'index' }>;
  const line = (l: RecalledLesson & { presentation?: 'full' | 'index' }) => (l.presentation === 'index' ? formatPointer(l) : formatLesson(l, now));
  const corrections = unique.filter((l) => l.kind === 'correction');
  const problems = unique.filter((l) => l.kind !== 'correction');

  const sections: Array<{ heading: string; lines: Array<{ text: string; id: string | null }> }> = [];
  if (opts.lastSession !== undefined && opts.lastSession !== null) {
    sections.push({ heading: '### Last session on this project', lines: formatLastSession(opts.lastSession, now).map((text) => ({ text, id: null })) });
  }
  if (corrections.length > 0) sections.push({ heading: '### Instructions from the human', lines: corrections.map((l) => ({ text: line(l), id: l.id })) });
  if (problems.length > 0) sections.push({ heading: '### Errors and attempts', lines: problems.map((l) => ({ text: line(l), id: l.id })) });
  if (sessions.length > 0) {
    sections.push({
      heading: '### Recent related sessions',
      lines: sessions.map((s) => {
        const title = s.title !== null && s.title !== '' ? oneLine(s.title, 120) : s.session_key;
        const summary = s.ai_summary !== null && s.ai_summary !== '' ? `: ${oneLine(s.ai_summary, 200)}` : '';
        return { text: `- ${title} (${s.source}, ${ago(s.session_started_at ?? s.created_at, now)})${summary}`, id: null };
      }),
    });
  }

  // Fill within budget, keeping each section's heading only if a line fits.
  let used = header.length + footer.length + 4;
  const out: string[] = [header];
  const rendered: Array<{ id: string; chars: number }> = [];
  for (const section of sections) {
    const kept: string[] = [];
    let cost = section.heading.length + 2;
    for (const l of section.lines) {
      if (used + cost + l.text.length + 1 > budget) break;
      kept.push(l.text);
      cost += l.text.length + 1;
      if (l.id !== null) rendered.push({ id: l.id, chars: l.text.length });
    }
    if (kept.length > 0) {
      out.push('', section.heading, ...kept);
      used += cost;
    }
  }
  if (out.length === 1) return { text: '', rendered: [] };
  out.push('', footer);
  return { text: stripInvisible(out.join('\n')), rendered };
}

export function renderBrief(allLessons: Array<RecalledLesson & { presentation?: 'full' | 'index' }>, sessions: RecalledSession[], opts: BriefOptions): string {
  return renderBriefDetailed(allLessons, sessions, opts).text;
}

/**
 * Toolchain lessons (the same error in 3+ other projects) are useful, but
 * they accumulate across every project and would crowd out this
 * project's own lessons. They get at most a quarter of the page.
 */
export function capToolchain<T extends { scope?: string }>(rows: T[], limit: number): T[] {
  const cap = Math.max(2, Math.ceil(limit / 4));
  const out: T[] = [];
  let tool = 0;
  for (const r of rows) {
    if (out.length >= limit) break;
    if (r.scope === 'toolchain') {
      if (tool >= cap) continue;
      tool++;
    }
    out.push(r);
  }
  return out;
}
