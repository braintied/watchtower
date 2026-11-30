/**
 * Shared by install-hooks.ts and uninstall-hooks.ts.
 *
 * 9.0 installs everything into one directory, ~/.claude/hooks/watchtower/,
 * with its lib/. 8.x copied only the two top-level scripts into
 * ~/.claude/hooks/, so the lib they source (including the guard that
 * refuses Braintied's host) was missing in every installed copy. The
 * installer removes those legacy registrations and files.
 */

import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_HOOKS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'hooks');
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
export const INSTALL_DIR = join(CLAUDE_DIR, 'hooks', 'watchtower');
export const SETTINGS_PATH = join(CLAUDE_DIR, 'settings.json');

/** Files copied into INSTALL_DIR, relative to hooks/. */
export const HOOK_FILES = [
  'session-ingest.sh',
  'session-track.sh',
  'prompt-recall.sh',
  'subagent-brief.sh',
  'pre-compact.sh',
  'tool-failure.sh',
  'pre-tool.sh',
  'lib/http.sh',
  'lib/project-slug.sh',
  'lib/refuse-hosted.sh',
  'lib/session-key.sh',
  'lib/transcript.jq',
  'lib/transcript-line.jq',
];

export interface Registration {
  event: 'Stop' | 'SessionStart' | 'UserPromptSubmit' | 'SubagentStart' | 'PreCompact' | 'PostToolUseFailure' | 'PreToolUse';
  script: string;
  timeout: number;
  optIn?: boolean;
}

export const REGISTRATIONS: Registration[] = [
  { event: 'Stop', script: 'session-ingest.sh', timeout: 30 },
  { event: 'SessionStart', script: 'session-track.sh', timeout: 10 },
  { event: 'SubagentStart', script: 'subagent-brief.sh', timeout: 8 },
  { event: 'PreCompact', script: 'pre-compact.sh', timeout: 5 },
  { event: 'PostToolUseFailure', script: 'tool-failure.sh', timeout: 5 },
  { event: 'PreToolUse', script: 'pre-tool.sh', timeout: 3 },
  { event: 'UserPromptSubmit', script: 'prompt-recall.sh', timeout: 5, optIn: true },
];

/** `$HOME` stays literal so settings.json is portable across machines. */
export function commandFor(script: string): string {
  const home = homedir();
  const dir = INSTALL_DIR.startsWith(home) ? `$HOME${INSTALL_DIR.slice(home.length)}` : INSTALL_DIR;
  return `bash ${dir}/${script}`;
}

/** 8.x registrations and files. */
export const LEGACY_COMMANDS = ['bash $HOME/.claude/hooks/session-ingest.sh', 'bash $HOME/.claude/hooks/session-track.sh'];
export const LEGACY_FILES = [join(CLAUDE_DIR, 'hooks', 'session-ingest.sh'), join(CLAUDE_DIR, 'hooks', 'session-track.sh')];

export interface HookEntry {
  type: string;
  command: string;
  timeout?: number;
}
export interface HookGroup {
  matcher?: string;
  hooks: HookEntry[];
}
export interface SettingsJson {
  hooks?: Record<string, HookGroup[]>;
  [key: string]: unknown;
}

export async function readSettings(): Promise<SettingsJson> {
  if (!existsSync(SETTINGS_PATH)) return {};
  return JSON.parse(await readFile(SETTINGS_PATH, 'utf-8')) as SettingsJson;
}

export async function writeSettings(s: SettingsJson): Promise<void> {
  await writeFile(SETTINGS_PATH, JSON.stringify(s, null, 2) + '\n');
}

/** Remove every hook whose command matches; drop emptied groups and events. Returns how many were removed. */
export function removeCommands(s: SettingsJson, match: (command: string) => boolean): number {
  if (s.hooks === undefined) return 0;
  let removed = 0;
  for (const event of Object.keys(s.hooks)) {
    const groups = s.hooks[event] ?? [];
    for (const g of groups) {
      const before = g.hooks.length;
      g.hooks = g.hooks.filter((h) => !match(h.command));
      removed += before - g.hooks.length;
    }
    s.hooks[event] = groups.filter((g) => g.hooks.length > 0);
    if (s.hooks[event].length === 0) delete s.hooks[event];
  }
  return removed;
}

export function isWatchtowerCommand(command: string): boolean {
  return LEGACY_COMMANDS.includes(command) || /\/hooks\/watchtower\/[\w-]+\.sh$/.test(command);
}

export function profilePath(): string {
  const shell = process.env.SHELL ?? '';
  if (shell.includes('zsh')) return join(homedir(), '.zshrc');
  if (shell.includes('bash')) return join(homedir(), '.bashrc');
  return join(homedir(), '.profile');
}

export const PROFILE_HEADER = '# Watchtower Session Intelligence — auto-ingest Claude Code sessions';
export const PROFILE_VARS = ['WATCHTOWER_SESSION_WEBHOOK_URL', 'WATCHTOWER_SESSION_START_URL', 'WATCHTOWER_URL'];
