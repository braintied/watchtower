/**
 * Claude Code auto memory, read (never written) as untrusted input.
 *
 * Layout (code.claude.com/docs/en/memory): machine-local markdown under
 * ~/.claude/projects/<project>/memory/: a MEMORY.md index (Claude loads
 * its first 200 lines / 25 KB) plus topic files with frontmatter `type`
 * (user | feedback | project | reference) and a `modified` timestamp.
 *
 * Watchtower's division of labour: Claude's memory keeps preferences and
 * project notes for one machine and one tool; Watchtower keeps the
 * evidence (errors, fixes, dead ends) across tools, machines and people,
 * and deliberately skips what Claude already loads.
 *
 *   feedback  -> a human-preference lesson (kind correction)
 *   project   -> a repo-fact lesson (kind insight)
 *   user      -> skipped: personal, and global by nature
 *   reference -> skipped: pointers, not lessons
 *
 * Imported lessons carry origin "native" and need a human approval to
 * reach a rules file, like anything an agent wrote.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface MemoryNote {
  file: string;
  type: string | null;
  name: string | null;
  description: string | null;
  body: string;
  modified: string | null;
}

/** Parse one memory file: optional `---` frontmatter, then markdown. */
export function parseMemoryFile(file: string, text: string): MemoryNote {
  let body = text;
  const meta: Record<string, string> = {};
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (m !== null) {
    body = text.slice(m[0].length);
    for (const line of (m[1] ?? '').split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (kv !== null) meta[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, '');
    }
  }
  return { file, type: meta.type ?? null, name: meta.name ?? null, description: meta.description ?? null, body: body.trim(), modified: meta.modified ?? null };
}

/** The one-sentence form of a note: its description, else its first line of prose. */
export function noteSentence(n: MemoryNote): string | null {
  const first = n.body.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').trim()).find((l) => l.length >= 8);
  const s = n.description ?? first ?? null;
  return s === null ? null : s.slice(0, 400);
}

export interface NativeLesson {
  kind: 'correction' | 'insight';
  title: string;
}

export function toLesson(n: MemoryNote): NativeLesson | null {
  const t = (n.type ?? '').toLowerCase();
  const sentence = noteSentence(n);
  if (sentence === null) return null;
  if (t === 'feedback') return { kind: 'correction', title: sentence };
  if (t === 'project') return { kind: 'insight', title: sentence };
  return null;
}

export interface MemoryDir {
  dir: string;
  /** The working directory Claude Code sessions in this project ran in, from a transcript. */
  cwd: string | null;
  notes: MemoryNote[];
}

function cwdFromTranscripts(projectDir: string): string | null {
  try {
    for (const name of readdirSync(projectDir)) {
      if (!name.endsWith('.jsonl')) continue;
      const head = readFileSync(path.join(projectDir, name), 'utf8').slice(0, 64 * 1024);
      const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)+)"/.exec(head);
      if (m !== null) return JSON.parse(`"${m[1]}"`) as string;
    }
  } catch {
    // unreadable: no cwd
  }
  return null;
}

export function discoverMemory(root = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude'), 'projects')): MemoryDir[] {
  if (!existsSync(root)) return [];
  const out: MemoryDir[] = [];
  for (const project of readdirSync(root)) {
    const projectDir = path.join(root, project);
    const memDir = path.join(projectDir, 'memory');
    try {
      if (!statSync(memDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const notes: MemoryNote[] = [];
    for (const name of readdirSync(memDir)) {
      if (!name.endsWith('.md') || name === 'MEMORY.md') continue;
      const file = path.join(memDir, name);
      try {
        if (statSync(file).size > 100_000) continue;
        notes.push(parseMemoryFile(file, readFileSync(file, 'utf8')));
      } catch {
        // skip unreadable notes
      }
    }
    out.push({ dir: memDir, cwd: cwdFromTranscripts(projectDir), notes });
  }
  return out;
}
