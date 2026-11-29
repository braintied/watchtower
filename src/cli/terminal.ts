/**
 * Terminal spool -> sessions.
 *
 * hooks/shell/watchtower.{zsh,bash} append one JSON line per command to
 * ~/.local/state/watchtower/terminal.jsonl. `watchtower sync` groups them
 * into one session per shell, day and project and posts them, so failed
 * commands become lessons and what you ran becomes searchable history.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { CapturedMessage, SessionPayload } from '../types.js';

export interface SpoolLine {
  ts: string;
  shell: string;
  session: string;
  term: string;
  cwd: string;
  cmd: string;
  exit: number;
  ms: number;
}

export function spoolPath(e: NodeJS.ProcessEnv = process.env): string {
  return e.WATCHTOWER_SPOOL ?? path.join(e.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state'), 'watchtower', 'terminal.jsonl');
}

export function readSpool(file: string): SpoolLine[] {
  if (!existsSync(file)) return [];
  const out: SpoolLine[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const o = JSON.parse(line) as Partial<SpoolLine>;
      if (typeof o.cmd !== 'string' || typeof o.ts !== 'string' || Number.isNaN(Date.parse(o.ts))) continue;
      out.push({
        ts: new Date(o.ts).toISOString(),
        shell: String(o.shell ?? ''),
        session: String(o.session ?? 'unknown'),
        term: String(o.term ?? ''),
        cwd: String(o.cwd ?? ''),
        cmd: o.cmd,
        exit: typeof o.exit === 'number' ? o.exit : 0,
        ms: typeof o.ms === 'number' ? o.ms : 0,
      });
    } catch {
      // A torn line from a shell killed mid-write.
    }
  }
  return out;
}

// Non-zero exits that are answers, not failures.
const BENIGN_FIRST_WORD = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'test', '[', '[[', 'diff', 'cmp', 'false', 'which', 'type', 'command', 'pgrep', 'pidof', 'exit', 'read', 'kill', 'less', 'more', 'man', 'fg', 'bg', 'wait']);
const BENIGN_EXIT = new Set([130, 131, 141, 143, 146, 148]); // Ctrl-C, Ctrl-\, SIGPIPE, TERM, Ctrl-Z

export function isRealFailure(l: SpoolLine): boolean {
  if (l.exit === 0 || BENIGN_EXIT.has(l.exit)) return false;
  const first = l.cmd.trim().replace(/^(?:sudo|time|env\s+\S+=\S+)\s+/, '').split(/\s+/)[0] ?? '';
  if (BENIGN_FIRST_WORD.has(first)) return false;
  if (/^git\s+diff\b.*--(?:exit-code|quiet)/.test(l.cmd)) return false;
  return true;
}

/** Group spool lines into session payloads. `project` resolves a cwd to a slug. */
export function spoolToPayloads(lines: SpoolLine[], project: (cwd: string) => string | null, host = 'local'): SessionPayload[] {
  const groups = new Map<string, { project: string | null; cwd: string; lines: SpoolLine[] }>();
  for (const l of lines) {
    const p = project(l.cwd);
    const key = `${l.session}|${l.ts.slice(0, 10)}|${p ?? ''}`;
    const g = groups.get(key) ?? { project: p, cwd: l.cwd, lines: [] };
    g.lines.push(l);
    groups.set(key, g);
  }
  const out: SessionPayload[] = [];
  for (const [key, g] of groups) {
    const [session, day] = key.split('|');
    const messages: CapturedMessage[] = [];
    for (const l of g.lines) {
      messages.push({ role: 'user', content: `$ ${l.cmd}`, timestamp: l.ts, tool_name: 'terminal' });
      if (isRealFailure(l)) {
        const where = l.cwd !== '' ? ` in ${path.basename(l.cwd)}` : '';
        // Unquoted on purpose: the command is the error's identity, and
        // normalization collapses quoted strings with spaces to <str>.
        messages.push({ role: 'tool_error', content: `Exit code ${l.exit}: ${l.cmd.slice(0, 300).replace(/\s+/g, ' ')}${where}`, timestamp: l.ts, tool_name: 'terminal' });
      }
    }
    const first = g.lines[0];
    const last = g.lines.at(-1);
    out.push({
      session_key: `terminal:${host}:${session}:${day}${g.project !== null ? `:${g.project}` : ''}`,
      source: 'terminal',
      project_slug: g.project ?? undefined,
      cwd: g.cwd,
      messages,
      message_count: messages.length,
      tools_used: ['terminal'],
      session_started_at: first?.ts,
      session_ended_at: last?.ts,
      metadata: { terminal: first?.term ?? null, shell: first?.shell ?? null, commands: g.lines.length },
    });
  }
  return out;
}

/** Keep the last `days` of the spool; called after a successful sync. */
export function trimSpool(file: string, days: number, now = Date.now()): number {
  const lines = readSpool(file);
  const keep = lines.filter((l) => now - Date.parse(l.ts) <= days * 86_400_000);
  if (keep.length === lines.length) return 0;
  writeFileSync(file, keep.map((l) => JSON.stringify(l)).join('\n') + (keep.length > 0 ? '\n' : ''), { mode: 0o600 });
  return lines.length - keep.length;
}
