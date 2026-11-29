/**
 * Mechanical staleness: a lesson about files that no longer exist in the
 * repo is probably about code that is gone. Checked against `git ls-files`,
 * matching the two-segment tails lessons store ("lib/db.ts") or a bare
 * file name. A lesson is stale only when none of its files exist; one
 * surviving file keeps it. A later sighting clears the mark (in SQL).
 */

import { execFileSync } from 'node:child_process';
import type { RecalledLesson } from '../brain/brief.js';

export function trackedFiles(dir: string): string[] | null {
  try {
    const out = execFileSync('git', ['-C', dir, 'ls-files', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').filter((l) => l !== '');
  } catch {
    return null;
  }
}

export function staleLessons(lessons: RecalledLesson[], tracked: string[]): RecalledLesson[] {
  const tails = new Set<string>();
  const names = new Set<string>();
  for (const f of tracked) {
    const parts = f.split('/');
    names.add(parts.at(-1) ?? f);
    tails.add(parts.slice(-2).join('/'));
  }
  return lessons.filter((l) => {
    // Toolchain lessons come from other repos; their files were never here.
    if (l.scope === 'toolchain' || l.scope === 'global') return false;
    const files = l.files ?? [];
    if (files.length === 0) return false;
    return files.every((f) => (f.includes('/') ? !tails.has(f) : !names.has(f)));
  });
}
