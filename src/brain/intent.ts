/**
 * Intent: turn a short instruction into a brief an agent can act on.
 *
 * "Make the login flaky test go away" means more than it says. Watchtower
 * holds what the words leave out: what the human has asked for before,
 * ideas and plans they already had on the topic (in any tool), what was
 * tried and failed, what fixed it, how fixes were verified. The pack puts
 * that next to the request, then lists what it still cannot know.
 *
 * Built from evidence, not written by a model: model-written expansions do
 * not reliably help (AGENTS.md study, arXiv 2602.11988v3; SkillsBench v4:
 * self-generated skills 8-11 points below none). An optional model pass
 * adds an "Inferred" section that is labelled as guesses for the human to
 * confirm. The agent does the research and the building; Watchtower
 * supplies the memory, so this works with any model and any harness.
 *
 * Pure: inputs in, pack and markdown out.
 */

import { classifyTurn, type TurnCategory } from './classify.js';
import { appliesWhen, ago, type RecalledLesson, type RecalledSession } from './brief.js';
import { toTsQuery } from './query.js';
import { stripInvisible } from './sanitize.js';

export interface PriorTurn {
  text: string;
  category: string;
  source: string;
  project_slug: string | null;
  occurred_at: string;
  session_key: string;
}

export interface Inferred {
  model: string;
  goal: string;
  assumptions: string[];
  questions: string[];
  research: string[];
  done_when: string[];
}

export interface IntentPack {
  instruction: string;
  project: string | null;
  category: TurnCategory;
  categories: TurnCategory[];
  preferences: RecalledLesson[];
  prior: PriorTurn[];
  sessions: RecalledSession[];
  pitfalls: RecalledLesson[];
  verification: string[];
  research_terms: string[];
  done_when: string[];
  questions: string[];
  inferred: Inferred | null;
}

const one = (s: string, n: number) => {
  const t = stripInvisible(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

/** Commands that verified a past fix: "`npm run build` passed after: …". */
export function verificationCommands(lessons: RecalledLesson[]): string[] {
  const out = new Set<string>();
  for (const l of lessons) {
    const m = l.resolution !== null ? /^`([^`]+)` passed (?:after|on retry)/.exec(l.resolution) : null;
    if (m?.[1] !== undefined) out.add(m[1]);
  }
  return [...out].slice(0, 5);
}

/** What the request says about "done", if anything. */
export function doneWhen(instruction: string): string[] {
  const out: string[] = [];
  for (const m of instruction.matchAll(/\b(?:so that|until|such that|make sure|ensure|it should|should)\b\s+([^.;\n]{6,200})/gi)) {
    if (m[1] !== undefined) out.push(m[1].trim());
  }
  return out.slice(0, 4);
}

/** What the pack cannot answer from history. Asked, not guessed. */
export function openQuestions(instruction: string, pack: Pick<IntentPack, 'project' | 'done_when' | 'pitfalls' | 'prior' | 'preferences'>, files: string[]): string[] {
  const q: string[] = [];
  const words = instruction.trim().split(/\s+/).length;
  if (pack.project === null) q.push('Which repository or project is this for?');
  if (pack.done_when.length === 0) q.push('What does done look like: a passing test, a command, a demo, a document?');
  if (words < 8) q.push('The request is short: what is in scope, and what is explicitly out of scope?');
  if (files.length === 0 && /\b(?:fix|refactor|change|update|rewrite|move|rename)\b/i.test(instruction)) q.push('Which files or components are involved?');
  if (pack.prior.length > 0) q.push('Do the earlier ideas and plans listed above still hold, or has the direction changed?');
  const unsolved = pack.pitfalls.filter((l) => l.kind === 'error' && l.status !== 'resolved');
  if (unsolved.length > 0) q.push(`Is "${one(unsolved[0]!.title, 80)}" (unsolved before) part of this, or to be left alone?`);
  return q.slice(0, 6);
}

/** Assemble the pack from what the service fetched. */
export function buildIntentPack(input: {
  instruction: string;
  project: string | null;
  files: string[];
  lessons: RecalledLesson[];
  prior: PriorTurn[];
  sessions: RecalledSession[];
  inferred?: Inferred | null;
}): IntentPack {
  const instruction = stripInvisible(input.instruction).trim();
  const c = classifyTurn(instruction, { inRepo: input.project !== null });
  const preferences = input.lessons.filter((l) => l.kind === 'correction').slice(0, 6);
  const pitfalls = input.lessons.filter((l) => l.kind !== 'correction').slice(0, 8);
  // Earlier ideas and plans, not this very request echoed back.
  const norm = (s: string) => s.toLowerCase().replace(/\W+/g, ' ').trim();
  const prior = input.prior.filter((p) => norm(p.text) !== norm(instruction)).slice(0, 6);
  const research_terms = (toTsQuery(instruction, 12) ?? '').split(' | ').filter((t) => t !== '');
  const done_when = doneWhen(instruction);
  const base = { project: input.project, done_when, pitfalls, prior, preferences };
  return {
    instruction,
    project: input.project,
    category: c.category,
    categories: c.categories,
    preferences,
    prior,
    sessions: input.sessions.slice(0, 4),
    pitfalls,
    verification: verificationCommands(input.lessons),
    research_terms,
    done_when,
    questions: openQuestions(instruction, base, input.files),
    inferred: input.inferred ?? null,
  };
}

/** The brief, as markdown any agent can take as its task. */
export function renderIntent(p: IntentPack, now: Date = new Date()): string {
  const out: string[] = [];
  out.push(`## Task brief from Watchtower${p.project !== null ? ` for \`${p.project}\`` : ''}`, '');
  out.push(`**The request, verbatim:** ${one(p.instruction, 2000)}`);
  out.push(`**Kind of work:** ${p.categories.join(', ')}`);
  const sec = (title: string, lines: string[]) => {
    if (lines.length > 0) out.push('', `### ${title}`, ...lines);
  };
  sec('What the human has asked for before (standing preferences)', p.preferences.map((l) => `- "${one(l.title, 240)}" (${l.session_count} session${l.session_count === 1 ? '' : 's'}) [wt:${l.id.replace(/-/g, '').slice(0, 8)}]`));
  sec('Earlier ideas and plans on this topic', p.prior.map((t) => `- ${t.occurred_at.slice(0, 10)}, ${t.source}${t.project_slug !== null ? `/${t.project_slug}` : ''} (${t.category}): ${one(t.text, 300)}`));
  sec('Related past sessions', p.sessions.map((s) => `- ${s.title !== null && s.title !== '' ? one(s.title, 120) : s.session_key} (${s.source}, ${ago(s.session_started_at ?? s.created_at, now)})${s.ai_summary ? `: ${one(s.ai_summary, 200)}` : ''}`));
  sec(
    'Known pitfalls and fixes',
    p.pitfalls.map((l) => {
      const what = l.kind === 'dead_end' ? `Did not work: ${one(l.title, 200)}` : l.kind === 'error' ? `\`${one(l.title, 160)}\`${l.status === 'resolved' && l.resolution !== null ? ` was fixed by: ${one(l.resolution, 200)}` : ' is unsolved'}` : one(l.title, 220);
      return `- ${what}.${appliesWhen(l)} [wt:${l.id.replace(/-/g, '').slice(0, 8)}]`;
    }),
  );
  sec('Commands that verified fixes here before', p.verification.map((c) => `- \`${c}\``));
  sec('Done when (from the request)', p.done_when.map((d) => `- ${one(d, 200)}`));
  sec('Open questions (not answerable from history)', p.questions.map((q) => `- ${q}`));
  if (p.inferred !== null) {
    const i = p.inferred;
    out.push('', `### Inferred by ${i.model} (guesses: confirm with the human before relying on them)`, `- Likely goal: ${one(i.goal, 300)}`);
    for (const a of i.assumptions.slice(0, 5)) out.push(`- Assumes: ${one(a, 200)}`);
    for (const r of i.research.slice(0, 5)) out.push(`- Worth researching: ${one(r, 200)}`);
    for (const d of i.done_when.slice(0, 4)) out.push(`- Possible done-criterion: ${one(d, 200)}`);
    for (const q of i.questions.slice(0, 4)) out.push(`- Question: ${one(q, 200)}`);
  }
  out.push(
    '',
    '### Suggested approach',
    '1. Confirm the open questions (and any inferred guesses) with the human.',
    `2. Research${p.research_terms.length > 0 ? ` (${p.research_terms.slice(0, 8).join(', ')})` : ''}: the current code, the earlier work above, and outside sources.`,
    '3. Compare at least two approaches against the preferences and pitfalls above; say which and why.',
    '4. Build in small steps; record new lessons with `record_lesson`.',
    `5. Verify${p.verification.length > 0 ? ` (for example \`${p.verification[0]}\`)` : ''} against the done criteria.`,
    '',
    '_Assembled by Watchtower from your session history; history can be stale, so check it against the code as it is now._',
  );
  return stripInvisible(out.join('\n'));
}
