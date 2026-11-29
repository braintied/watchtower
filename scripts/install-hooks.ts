#!/usr/bin/env npx tsx

/**
 * Watchtower — Hook Installer
 *
 *   1. Copies the hooks and their lib/ into ~/.claude/hooks/watchtower/
 *   2. Registers them in ~/.claude/settings.json (Stop, SessionStart, and
 *      with --prompt-recall, UserPromptSubmit), replacing 8.x entries
 *   3. Adds the server URL to your shell profile
 *
 * Usage:
 *   npm run install-hooks
 *   npm run install-hooks -- --url https://your-host/webhooks/session
 *   npm run install-hooks -- --prompt-recall     also recall on every prompt
 *   npm run install-hooks -- --no-recall          capture only, no brief at start
 *   npm run install-hooks -- --dry-run
 */

import { chmod, copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  HOOK_FILES,
  INSTALL_DIR,
  LEGACY_COMMANDS,
  LEGACY_FILES,
  PROFILE_HEADER,
  REGISTRATIONS,
  REPO_HOOKS_DIR,
  commandFor,
  isWatchtowerCommand,
  profilePath,
  readSettings,
  removeCommands,
  writeSettings,
  type HookGroup,
} from './hooks-common.js';

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const PROMPT_RECALL = args.includes('--prompt-recall');
const NO_RECALL = args.includes('--no-recall');
const urlIdx = args.indexOf('--url');
const CUSTOM_URL = urlIdx !== -1 ? (args[urlIdx + 1] ?? null) : null;

const webhookUrl = CUSTOM_URL ?? 'http://localhost:5003/webhooks/session';
const baseUrl = webhookUrl.replace(/\/webhooks\/session\/?$/, '');
const startUrl = `${baseUrl}/webhooks/session-start`;

if (/ora-watchtower\.(fly\.dev|internal)/i.test(baseUrl)) {
  console.error('Refusing: ora-watchtower is Braintied\'s host. Point --url at a server you run.');
  process.exit(1);
}

const log = (m: string) => console.log(`  ${m}`);
const step = (m: string) => console.log(`\n> ${m}`);

async function copyHooks(): Promise<void> {
  step(`Copying hooks to ${INSTALL_DIR}`);
  for (const rel of HOOK_FILES) {
    const src = join(REPO_HOOKS_DIR, rel);
    const dest = join(INSTALL_DIR, rel);
    if (!existsSync(src)) throw new Error(`Source hook not found: ${src}`);
    log(`${existsSync(dest) ? 'Updating' : 'Installing'} ${rel}`);
    if (DRY_RUN) continue;
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(src, dest);
    await chmod(dest, rel.endsWith('.sh') ? 0o755 : 0o644);
  }
  for (const legacy of LEGACY_FILES) {
    if (existsSync(legacy)) {
      log(`Removing 8.x copy ${legacy}`);
      if (!DRY_RUN) await unlink(legacy);
    }
  }
}

async function patchSettings(): Promise<void> {
  step('Registering hooks in settings.json');
  const settings = await readSettings();
  const removed = removeCommands(settings, (c) => isWatchtowerCommand(c));
  if (removed > 0) log(`Replaced ${removed} earlier Watchtower registration(s)${removed > 0 && LEGACY_COMMANDS.length > 0 ? ' (including any 8.x ones)' : ''}`);
  settings.hooks ??= {};
  for (const r of REGISTRATIONS) {
    if (r.optIn === true && !PROMPT_RECALL) continue;
    const groups: HookGroup[] = settings.hooks[r.event] ?? [];
    const target = groups.find((g) => g.matcher === undefined) ?? (groups.push({ hooks: [] }), groups[groups.length - 1]!);
    target.hooks.push({ type: 'command', command: commandFor(r.script), timeout: r.timeout });
    settings.hooks[r.event] = groups;
    log(`${r.event}: ${commandFor(r.script)}`);
  }
  if (DRY_RUN) {
    log('[dry-run] Would write settings.json:');
    console.log(JSON.stringify(settings.hooks, null, 2));
  } else {
    await writeSettings(settings);
  }
}

async function setEnvVars(): Promise<void> {
  const path = profilePath();
  step(`Setting environment variables in ${path}`);
  const content = existsSync(path) ? await readFile(path, 'utf-8') : '';
  const wanted: Array<[string, string]> = [
    ['WATCHTOWER_SESSION_WEBHOOK_URL', webhookUrl],
    ['WATCHTOWER_SESSION_START_URL', startUrl],
    ['WATCHTOWER_URL', baseUrl],
  ];
  if (NO_RECALL) wanted.push(['WATCHTOWER_RECALL', '0']);
  const lines = wanted
    .filter(([k]) => {
      const present = new RegExp(`^\\s*export\\s+${k}=`, 'm').test(content);
      if (present) log(`${k} already set; leaving it`);
      return !present;
    })
    .map(([k, v]) => `export ${k}="${v}"`);
  if (lines.length === 0) return;
  const block = (content.includes(PROFILE_HEADER) ? [''] : ['', PROFILE_HEADER]).concat(lines).join('\n');
  for (const l of lines) log(`Adding ${l}`);
  if (!DRY_RUN) await writeFile(path, content + block + '\n');
}

async function main(): Promise<void> {
  console.log('Watchtower — Installer');
  if (DRY_RUN) console.log('[DRY RUN — no changes will be made]');
  await copyHooks();
  await patchSettings();
  await setEnvVars();
  console.log(`
Done.

  - Every Claude Code session posts to ${webhookUrl} when it stops.
  - Every session starts with a brief of what past sessions on the repo
    learned${NO_RECALL ? ' (off: --no-recall)' : ''}.${PROMPT_RECALL ? '\n  - Every prompt is checked against past lessons (--prompt-recall).' : ''}
  - Braintied's host is refused. This is your server.

Give agents the memory as tools (MCP):
  claude mcp add watchtower -- node ${join(REPO_HOOKS_DIR, '..', 'dist', 'mcp', 'stdio.mjs')}
  (run \`npm run build\` first; Cursor/Codex: same command in their MCP config)

If your server has WATCHTOWER_API_TOKEN set, export the same value in
your shell profile yourself; the installer does not write secrets.

Activate: open a new terminal, or source your shell profile.
Uninstall: npm run uninstall-hooks`);
}

main().catch((err) => {
  console.error('Installation failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
