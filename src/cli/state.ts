/** What `watchtower sync` already sent, so a run only posts what changed. */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export interface SyncState {
  /** file path or session key -> mtime or last timestamp posted */
  sent: Record<string, number>;
  lastRunMs: Record<string, number>;
}

export function statePath(e: NodeJS.ProcessEnv = process.env): string {
  return path.join(e.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state'), 'watchtower', 'sync.json');
}

export function loadState(file = statePath()): SyncState {
  try {
    if (existsSync(file)) {
      const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<SyncState>;
      return { sent: s.sent ?? {}, lastRunMs: s.lastRunMs ?? {} };
    }
  } catch {
    // A corrupt state file costs one full re-sync, which is idempotent.
  }
  return { sent: {}, lastRunMs: {} };
}

export function saveState(s: SyncState, file = statePath()): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 });
  renameSync(tmp, file);
}
