/**
 * Evidence-gated skill export (Agent Skills format, SKILL.md).
 *
 * SkillsBench v4 (arXiv 2602.12670v4): curated skills +16.6 points,
 * self-generated skills 8 to 11.5 points below none, compact skills +19.0
 * versus +0.7 for comprehensive ones. So a skill is exported only for a
 * procedure the evidence verified: a command failed, specific steps ran,
 * and the same command then passed, in 3+ sessions (or a person approved
 * the lesson). One compact skill per command. Skills are instructions an
 * agent will follow, so every step passes the injection check and the
 * whole file the invisible-character strip.
 *
 * Pure; the CLI writes the files, for a person to review and commit.
 */

import type { RecalledLesson } from './brief.js';
import { looksLikeInjection, stripInvisible } from './sanitize.js';

export const MIN_SKILL_SESSIONS = 3;
const RE_FIX = /^`([^`]+)` passed after: (.+)$/;

export interface Skill {
  name: string;
  description: string;
  body: string;
  lesson_ids: string[];
}

export function parseFix(resolution: string | null): { command: string; steps: string[] } | null {
  if (resolution === null) return null;
  const m = RE_FIX.exec(resolution.trim());
  if (m === null) return null;
  const steps = [...(m[2] ?? '').matchAll(/`([^`]+)`/g)].map((x) => x[1] ?? '').filter((x) => x !== '');
  return steps.length === 0 ? null : { command: m[1] ?? '', steps };
}

export function skillName(command: string): string {
  const slug = command
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `watchtower-${slug || 'fix'}`;
}

export function eligible(l: RecalledLesson): boolean {
  if (l.status === 'dismissed' || l.status === 'superseded' || l.kind !== 'error') return false;
  if (l.scope === 'toolchain' || l.scope === 'global') return false;
  if (parseFix(l.resolution) === null) return false;
  return l.session_count >= MIN_SKILL_SESSIONS || (l.approved_at !== undefined && l.approved_at !== null);
}

const clip = (s: string, n: number) => {
  const t = stripInvisible(s).replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};

export function buildSkills(lessons: RecalledLesson[]): Skill[] {
  const byCommand = new Map<string, RecalledLesson[]>();
  for (const l of lessons.filter(eligible)) {
    const fix = parseFix(l.resolution)!;
    if ([fix.command, ...fix.steps].some((x) => looksLikeInjection(x) || /[\n\r]/.test(x))) continue;
    byCommand.set(fix.command, [...(byCommand.get(fix.command) ?? []), l]);
  }
  const out: Skill[] = [];
  for (const [command, ls] of byCommand) {
    const sorted = [...ls].sort((a, b) => b.session_count - a.session_count);
    const sessions = sorted.reduce((n, l) => n + l.session_count, 0);
    const name = skillName(command);
    const description = clip(`Recover when \`${command}\` fails with ${sorted.length === 1 ? 'this error' : 'one of these errors'} in this repository: ${sorted.map((l) => l.title).join('; ')}`, 1000);
    const body: string[] = [`Verified in ${sessions} past session${sessions === 1 ? '' : 's'}: \`${command}\` failed, the steps below ran, and \`${command}\` then passed.`, ''];
    for (const l of sorted.slice(0, 3)) {
      const fix = parseFix(l.resolution)!;
      body.push(`When \`${command}\` fails with \`${clip(l.title, 160)}\`:`, '');
      fix.steps.slice(0, 6).forEach((s, i) => body.push(`${i + 1}. \`${clip(s, 200)}\``));
      body.push(`${Math.min(fix.steps.length, 6) + 1}. Run \`${command}\` again.`, '');
    }
    body.push('If the error is different, this does not apply. Check the steps against the current code before running them.', '', `<!-- watchtower:generated ${sorted.map((l) => `[wt:${l.id.replace(/-/g, '').slice(0, 8)}]`).join(' ')} -->`);
    out.push({ name, description, body: stripInvisible(body.join('\n')), lesson_ids: sorted.map((l) => l.id) });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function renderSkillFile(s: Skill): string {
  const desc = s.description.replace(/\n/g, ' ').replace(/"/g, '\\"');
  return `---\nname: ${s.name}\ndescription: "${desc}"\n---\n\n${s.body}\n`;
}

/** Where each harness looks for project skills. Some paths are unverified; see the README. */
export const SKILL_DIRS: Record<string, string> = {
  agents: '.agents/skills',
  claude: '.claude/skills',
  copilot: '.github/skills',
};

export const GENERATED_MARKER = '<!-- watchtower:generated';
