import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, guardKey, matches, sign, signed, toolCall, validateGuard, GuardError, type Guard } from '../src/brain/guards.js';

const key = guardKey({ WATCHTOWER_API_TOKEN: 'a-long-owner-secret-123' })!;
let n = 0;
const G = (p: Partial<Guard>): Guard => {
  const g: Guard = { id: `${String(++n).padStart(8, '0')}-0000-4000-8000-000000000000`, project_slug: null, tool: 'Bash', field: 'command', match: 'prefix', pattern: 'npm publish', mode: 'deny', reason: 'Publishing is done by CI from tags, never by hand.', lesson_id: null, signature: null, disabled_at: null, ...p };
  return { ...g, signature: p.signature === undefined ? sign(key, g) : p.signature };
};
const bash = (command: string) => toolCall('Bash', { command });

test('prefix: word boundaries, chained commands, whitespace', () => {
  const g = G({});
  assert.equal(matches(g, bash('npm publish')), true);
  assert.equal(matches(g, bash('npm   publish --tag next')), true);
  assert.equal(matches(g, bash('cd pkg && npm publish')), true);
  assert.equal(matches(g, bash('npm test; npm publish')), true);
  assert.equal(matches(g, bash('npm publisher')), false);
  assert.equal(matches(g, bash('echo "npm publish"')), false);
  assert.equal(matches(g, toolCall('Read', { file_path: 'npm publish' })), false, 'other tools');
  const force = G({ pattern: 'git push --force' });
  assert.equal(matches(force, bash('git push --force origin main')), true);
  assert.equal(matches(force, bash('git push --force-with-lease')), false);
});

test('glob, contains, regex and path fields; tool globs', () => {
  assert.equal(matches(G({ field: 'path', match: 'glob', pattern: '**/migrations/0*.sql', tool: 'Edit' }), toolCall('Edit', { file_path: '/r/migrations/001_init.sql' })), true);
  assert.equal(matches(G({ field: 'path', match: 'glob', pattern: '**/migrations/0*.sql', tool: 'Edit' }), toolCall('Edit', { file_path: '/r/src/a.ts' })), false);
  assert.equal(matches(G({ match: 'contains', pattern: 'DROP TABLE' }), bash('psql -c "DROP TABLE users"')), true);
  assert.equal(matches(G({ match: 'regex', pattern: 'git push .*\\b(main|master)\\b.*--force' }), bash('git push origin main --force')), true);
  assert.equal(matches(G({ tool: 'mcp__*', field: 'any', match: 'contains', pattern: 'prod-db' }), toolCall('mcp__postgres__query', { sql: 'select 1', target: 'prod-db' })), true);
  assert.equal(toolCall('shell', { command: ['npm', 'publish'] }).command, 'npm publish', 'argv arrays (Codex)');
});

test('validation refuses broad or dangerous patterns', () => {
  const ok = { tool: 'Bash', field: 'command' as const, match: 'prefix' as const, pattern: 'npm publish', reason: 'Publishing is done by CI.' };
  assert.doesNotThrow(() => validateGuard(ok));
  assert.throws(() => validateGuard({ ...ok, pattern: 'x' }), GuardError);
  assert.throws(() => validateGuard({ ...ok, match: 'glob', pattern: '**' }), /almost everything/);
  assert.throws(() => validateGuard({ ...ok, match: 'regex', pattern: '(a+)+$' }), /nested quantifiers/);
  assert.throws(() => validateGuard({ ...ok, match: 'regex', pattern: '(ab' }), /invalid regex/);
  assert.throws(() => validateGuard({ ...ok, reason: 'no' }), /reason/);
  assert.throws(() => validateGuard({ ...ok, tool: 'Bash; rm' }), /tool/);
});

test('decisions: strongest signed guard wins; observe and unsigned never block; bypass is logged', () => {
  const deny = G({});
  const ask = G({ mode: 'ask', pattern: 'npm' });
  const observe = G({ mode: 'observe', pattern: 'npm' });
  const d = decide([observe, ask, deny], bash('npm publish'), { key, project: 'app' });
  assert.equal(d.decision, 'deny');
  assert.match(d.reason ?? '', /^Watchtower guard \[wt:g[0-9a-f]{8}\]: Publishing is done by CI/);
  assert.deepEqual(d.hits.map((h) => h.effect).sort(), ['asked', 'blocked', 'observed']);
  assert.equal(decide([ask, observe], bash('npm test'), { key, project: 'app' }).decision, 'ask');
  assert.equal(decide([observe], bash('npm publish'), { key, project: 'app' }).decision, 'allow');
  // Tampered in the database: logged as unsigned, not enforced.
  const tampered = { ...deny, pattern: 'npm' };
  assert.equal(signed(key, tampered), false);
  const t = decide([tampered], bash('npm test'), { key, project: 'app' });
  assert.equal(t.decision, 'allow');
  assert.deepEqual(t.hits.map((h) => h.effect), ['unsigned']);
  assert.equal(decide([deny], bash('npm publish'), { key: null, project: 'app' }).decision, 'allow', 'no key: nothing verifies');
  const b = decide([deny], bash('npm publish'), { key, project: 'app', bypass: true });
  assert.equal(b.decision, 'allow');
  assert.deepEqual(b.hits.map((h) => h.effect), ['bypassed']);
  // Scope and disabling.
  assert.equal(decide([G({ project_slug: 'other' })], bash('npm publish'), { key, project: 'app' }).decision, 'allow');
  assert.equal(decide([G({ disabled_at: '2026-11-30T00:00:00Z' })], bash('npm publish'), { key, project: 'app' }).decision, 'allow');
  assert.equal(guardKey({ WATCHTOWER_API_TOKEN: 'short' }), null);
});
