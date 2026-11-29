import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { WATCHTOWER_VERSION } from '../src/version.js';

test('src/version.ts matches package.json and the hook header', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(WATCHTOWER_VERSION, pkg.version);
  const hook = readFileSync(new URL('../hooks/session-ingest.sh', import.meta.url), 'utf8');
  assert.match(hook, new RegExp(`@braintied/watchtower ${pkg.version.replace(/\./g, '\\.')}`));
});
