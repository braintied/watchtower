/**
 * Team scopes: the read-time evidence gate on shared lessons. Pure.
 *
 * A shared lesson bank is the threat model of memory-injection attacks
 * (MINJA, arXiv 2503.03704): one person's agent, or one poisoned
 * transcript, writes a "lesson" that every teammate's agent then reads.
 * So a lesson reaches a reader only if one of these holds:
 *  - a person (the owner) approved it;
 *  - the reader's own sessions back it;
 *  - the owner's sessions back it (the owner runs the server);
 *  - sessions of at least `minSources` different people back it.
 * Recurrence is counted per person, not per session: one person's fifty
 * sessions are one source.
 */

export const DEFAULT_MIN_SOURCES = 2;
export const DEFAULT_DAILY_LESSONS = 50;

export interface LessonSources {
  lesson_id: string;
  sources: string[];
  approved_at: string | null;
}

export function visibleTo(reader: string, s: LessonSources | undefined, minSources = DEFAULT_MIN_SOURCES): boolean {
  if (s === undefined) return false;
  if (s.approved_at !== null) return true;
  if (s.sources.includes(reader) || s.sources.includes('owner')) return true;
  return new Set(s.sources).size >= minSources;
}

export function teamConfig(env: NodeJS.ProcessEnv = process.env): { minSources: number; dailyLessons: number } {
  const n = (v: string | undefined, d: number, lo: number, hi: number) => {
    const x = Number(v);
    return Number.isInteger(x) && x >= lo && x <= hi ? x : d;
  };
  return { minSources: n(env.WATCHTOWER_TEAM_MIN_SOURCES, DEFAULT_MIN_SOURCES, 1, 20), dailyLessons: n(env.WATCHTOWER_MEMBER_DAILY_LESSONS, DEFAULT_DAILY_LESSONS, 1, 10_000) };
}
