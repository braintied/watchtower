import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { discoverMemory, parseMemoryFile, toLesson } from '../src/native/claude-memory.js';

test('memory files: frontmatter, type mapping, personal notes skipped', () => {
  const fb = parseMemoryFile('f.md', '---\nname: tests\ndescription: Run the e2e suite with --workers=2; more workers flake on CI\ntype: feedback\nmodified: 2026-11-20T10:00:00Z\n---\nThe human corrected this twice.');
  assert.deepEqual([fb.type, fb.name, fb.modified], ['feedback', 'tests', '2026-11-20T10:00:00Z']);
  assert.deepEqual(toLesson(fb), { kind: 'correction', title: 'Run the e2e suite with --workers=2; more workers flake on CI' });
  assert.equal(toLesson(parseMemoryFile('p.md', '---\ntype: project\n---\n# Auth\nThe auth service lives in services/auth, not src/auth.'))?.kind, 'insight');
  assert.equal(toLesson(parseMemoryFile('u.md', '---\ntype: user\ndescription: Prefers terse answers\n---\n')), null);
  assert.equal(toLesson(parseMemoryFile('r.md', '---\ntype: reference\ndescription: Design doc at docs/x.md\n---\n')), null);
  assert.equal(toLesson(parseMemoryFile('n.md', 'no frontmatter at all, just a note that is long enough')), null);
});

test('discovers memory directories and the cwd their sessions ran in; MEMORY.md is not a note', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wt-mem-'));
  const proj = path.join(root, '-home-me-app');
  mkdirSync(path.join(proj, 'memory'), { recursive: true });
  writeFileSync(path.join(proj, 's1.jsonl'), `${JSON.stringify({ type: 'user', cwd: '/home/me/app', message: { content: 'hi' } })}\n`);
  writeFileSync(path.join(proj, 'memory', 'MEMORY.md'), '- [tests](tests.md)\n');
  writeFileSync(path.join(proj, 'memory', 'tests.md'), '---\ntype: feedback\ndescription: Use pnpm, not npm\n---\n');
  const [d] = discoverMemory(root);
  assert.equal(d?.cwd, '/home/me/app');
  assert.deepEqual(d?.notes.map((n) => path.basename(n.file)), ['tests.md']);
});
