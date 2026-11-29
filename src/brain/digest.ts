/**
 * The digest: what happened in a window, across every tool.
 * Data from `watchtower.digest()`; this renders it.
 */

export interface Digest {
  days: number;
  project: string | null;
  sessions: number;
  by_source: Record<string, number>;
  by_project: Record<string, number>;
  solved: Array<{ title: string; resolution: string | null; project: string | null; hours_to_fix: number | null }>;
  new_errors: Array<{ title: string; project: string | null; sessions: number }>;
  regressions: Array<{ title: string; project: string | null; previous_fix: string | null }>;
  struggles: Array<{ title: string; project: string | null; sessions: number; since: string }>;
  median_hours_to_fix: number | null;
  turns: Record<string, number>;
  ideas: Array<{ text: string; at: string; source: string; project: string | null }>;
  plans: Array<{ text: string; at: string; source: string; project: string | null }>;
  toolchain: Array<{ title: string; projects: number }>;
}

const one = (s: string | null | undefined, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
};
const where = (p: string | null) => (p !== null ? ` (${p})` : '');
const counts = (o: Record<string, number>) =>
  Object.entries(o)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');

function hours(h: number | null): string {
  if (h === null) return '';
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} days`;
}

export function renderDigest(d: Digest): string {
  const out: string[] = [];
  const scope = d.project !== null ? `\`${d.project}\`` : 'everything';
  out.push(`## Watchtower digest: ${scope}, last ${d.days} day${d.days === 1 ? '' : 's'}`, '');
  if (d.sessions === 0 && Object.keys(d.turns).length === 0) {
    out.push('Nothing captured in this window.');
    return out.join('\n');
  }
  out.push(`**${d.sessions} session${d.sessions === 1 ? '' : 's'}**${Object.keys(d.by_source).length > 0 ? `: ${counts(d.by_source)}` : ''}.`);
  if (d.project === null && Object.keys(d.by_project).length > 0) out.push(`Projects: ${counts(d.by_project)}.`);
  if (Object.keys(d.turns).length > 0) out.push(`What was said: ${counts(d.turns)}.`);
  const sections: Array<[string, string[]]> = [
    ['Solved', d.solved.map((s) => `- \`${one(s.title, 120)}\`${where(s.project)}${s.hours_to_fix !== null ? `, after ${hours(s.hours_to_fix)}` : ''}${s.resolution !== null ? `: ${one(s.resolution, 160)}` : ''}`)],
    ['Came back after a fix', d.regressions.map((r) => `- \`${one(r.title, 120)}\`${where(r.project)}${r.previous_fix !== null ? `. Fixed before by: ${one(r.previous_fix, 140)}` : ''}`)],
    ['Still a struggle (unsolved, several sessions)', d.struggles.map((s) => `- \`${one(s.title, 120)}\`${where(s.project)}: ${s.sessions} sessions since ${s.since.slice(0, 10)}`)],
    ['New errors', d.new_errors.map((e) => `- \`${one(e.title, 120)}\`${where(e.project)}`)],
    ['Across your toolchain (3+ projects)', d.toolchain.map((t) => `- \`${one(t.title, 120)}\`: ${t.projects} projects`)],
    ['Ideas you had', d.ideas.map((i) => `- ${one(i.text, 200)} _(${i.at.slice(0, 10)}, ${i.source}${i.project !== null ? `/${i.project}` : ''})_`)],
    ['Plans you made', d.plans.map((i) => `- ${one(i.text, 200)} _(${i.at.slice(0, 10)}, ${i.source}${i.project !== null ? `/${i.project}` : ''})_`)],
  ];
  for (const [title, lines] of sections) if (lines.length > 0) out.push('', `### ${title}`, ...lines);
  if (d.median_hours_to_fix !== null) out.push('', `Median time from first error to fix: ${hours(d.median_hours_to_fix)}.`);
  return out.join('\n');
}
