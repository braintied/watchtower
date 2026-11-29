#!/usr/bin/env npx tsx

/**
 * Watchtower — Hook Uninstaller. Reverses install-hooks.ts, including
 * 8.x installs.
 *
 *   npm run uninstall-hooks
 *   npm run uninstall-hooks -- --dry-run
 */

import { existsSync } from 'node:fs';
import { readFile, rm, unlink, writeFile } from 'node:fs/promises';
import {
  INSTALL_DIR,
  LEGACY_FILES,
  PROFILE_HEADER,
  PROFILE_VARS,
  isWatchtowerCommand,
  profilePath,
  readSettings,
  removeCommands,
  writeSettings,
} from './hooks-common.js';

const DRY_RUN = process.argv.includes('--dry-run');
const log = (m: string) => console.log(`  ${m}`);

async function main(): Promise<void> {
  console.log('Watchtower — Uninstaller');
  if (DRY_RUN) console.log('[DRY RUN — no changes will be made]');

  if (existsSync(INSTALL_DIR)) {
    log(`Removing ${INSTALL_DIR}`);
    if (!DRY_RUN) await rm(INSTALL_DIR, { recursive: true, force: true });
  }
  for (const f of LEGACY_FILES) {
    if (existsSync(f)) {
      log(`Removing ${f}`);
      if (!DRY_RUN) await unlink(f);
    }
  }

  const settings = await readSettings();
  const removed = removeCommands(settings, isWatchtowerCommand);
  log(`Removed ${removed} hook registration(s) from settings.json`);
  if (removed > 0 && !DRY_RUN) await writeSettings(settings);

  const path = profilePath();
  if (existsSync(path)) {
    const content = await readFile(path, 'utf-8');
    const re = new RegExp(`^\\s*export\\s+(${PROFILE_VARS.join('|')}|WATCHTOWER_RECALL)=`);
    const kept = content.split('\n').filter((l) => l !== PROFILE_HEADER && !re.test(l));
    while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop();
    kept.push('');
    const next = kept.join('\n');
    if (next !== content) {
      log(`Removed Watchtower variables from ${path}`);
      if (!DRY_RUN) await writeFile(path, next);
    }
  }
  console.log('\nDone. Your captured sessions stay in your database.');
}

main().catch((err) => {
  console.error('Uninstall failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
