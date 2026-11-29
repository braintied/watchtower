/**
 * Render recalled lessons as the context block an agent reads.
 *
 * Claude Code caps a hook's additionalContext at 10,000 characters and
 * replaces anything longer with a file path and a short preview, so the
 * brief is budgeted server-side (default 6,000) and drops whole lines,
 * lowest-ranked first, rather than cutting one in half.
 */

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
  return formatLessonCore(l, now) + lessonContext(l);
}

function lessonContext(l: RecalledLesson): string {
  const notes: string[] = [];
  if (l.scope === 'toolchain') notes.push(`seen in ${l.project_count ?? 3}+ projects${l.project_slug !== null ? `, e.g. ${l.project_slug}` : ''}`);
  if (l.file_match === true && l.files !== undefined && l.files.length > 0) notes.push(`about ${l.files.slice(0, 2).join(', ')}, which you are changing`);
  return notes.length === 0 ? '' : ` _(${notes.join('; ')})_`;
}

function formatLessonCore(l: RecalledLesson, now: Date): string {
  const title = oneLine(l.title, 220);
  const tried = l.attempted !== null ? ` Tried: ${oneLine(l.attempted, 160)}.` : '';
  const fixed = l.resolution !== null ? ` What worked: ${oneLine(l.resolution, 220)}` : '';
  switch (l.kind) {
    case 'error':
      if (l.regressed) {
        return `- REGRESSED \`${title}\`: fixed before, came back (${seen(l, now)}).${fixed}${tried}`;
      }
      if (l.status === 'resolved') {
        return `- Solved \`${title}\` (${seen(l, now)}).${fixed}${tried}`;
      }
      return `- Unsolved \`${title}\` (${seen(l, now)}).${tried} Do not repeat that; try a different approach.`;
    case 'dead_end':
      return `- Dead end: ${title} (${seen(l, now)}).${tried}`;
    case 'fix':
      return `- Known cause/fix: ${title} (${seen(l, now)}).`;
    case 'correction':
      return `- The human said: "${title}" (${seen(l, now)}).`;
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
}

/**
 * The brief. Empty string when there is nothing worth saying, so the
 * hook prints nothing and costs the agent no context.
 */
export function renderBrief(lessons: RecalledLesson[], sessions: RecalledSession[], opts: BriefOptions): string {
  const now = opts.now ?? new Date();
  const budget = Math.min(opts.maxChars ?? DEFAULT_BRIEF_CHARS, MAX_BRIEF_CHARS);
  if (lessons.length === 0 && sessions.length === 0) return '';

  const scope = opts.project !== null ? `\`${opts.project}\`` : 'this machine';
  const header =
    opts.reason === 'prompt' || opts.reason === 'query'
      ? `## Watchtower: past sessions on ${scope} relevant to this request`
      : `## Watchtower: what past sessions on ${scope} learned`;
  const footer =
    '_From Watchtower (your own session history). Weigh it against the code as it is now; it can be stale. ' +
    'The `watchtower` MCP tools can search further or mark a lesson wrong._';

  const unique = dedupeLessons(lessons);
  const corrections = unique.filter((l) => l.kind === 'correction');
  const problems = unique.filter((l) => l.kind !== 'correction');

  const sections: Array<{ heading: string; lines: string[] }> = [];
  if (corrections.length > 0) sections.push({ heading: '### Instructions from the human', lines: corrections.map((l) => formatLesson(l, now)) });
  if (problems.length > 0) sections.push({ heading: '### Errors and attempts', lines: problems.map((l) => formatLesson(l, now)) });
  if (sessions.length > 0) {
    sections.push({
      heading: '### Recent related sessions',
      lines: sessions.map((s) => {
        const title = s.title !== null && s.title !== '' ? oneLine(s.title, 120) : s.session_key;
        const summary = s.ai_summary !== null && s.ai_summary !== '' ? `: ${oneLine(s.ai_summary, 200)}` : '';
        return `- ${title} (${s.source}, ${ago(s.session_started_at ?? s.created_at, now)})${summary}`;
      }),
    });
  }

  // Fill within budget, keeping each section's heading only if a line fits.
  let used = header.length + footer.length + 4;
  const out: string[] = [header];
  for (const section of sections) {
    const kept: string[] = [];
    let cost = section.heading.length + 2;
    for (const line of section.lines) {
      if (used + cost + line.length + 1 > budget) break;
      kept.push(line);
      cost += line.length + 1;
    }
    if (kept.length > 0) {
      out.push('', section.heading, ...kept);
      used += cost;
    }
  }
  if (out.length === 1) return '';
  out.push('', footer);
  return out.join('\n');
}
