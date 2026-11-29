import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hooksJson, INTENT_SKILL, manifest, marketplace, mcpJson, PLUGIN_HOOK_FILES, SKILL } from '../scripts/build-plugin.js';

const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const json = (p: string) => JSON.parse(readFileSync(root(p), 'utf8')) as unknown;

test('plugin/ is in sync with hooks/ and the build script (run npm run build:plugin)', () => {
  for (const rel of PLUGIN_HOOK_FILES) {
    assert.equal(readFileSync(root(`plugin/hooks/${rel}`), 'utf8'), readFileSync(root(`hooks/${rel}`), 'utf8'), `plugin/hooks/${rel} is stale`);
    if (rel.endsWith('.sh')) assert.ok((statSync(root(`plugin/hooks/${rel}`)).mode & 0o111) !== 0, `${rel} not executable`);
  }
  assert.deepEqual(json('plugin/.claude-plugin/plugin.json'), manifest);
  assert.deepEqual(json('plugin/hooks/hooks.json'), hooksJson);
  assert.deepEqual(json('plugin/.mcp.json'), mcpJson);
  assert.deepEqual(json('.claude-plugin/marketplace.json'), marketplace);
  assert.equal(readFileSync(root('plugin/skills/watchtower/SKILL.md'), 'utf8'), SKILL);
  assert.equal(readFileSync(root('plugin/skills/intent/SKILL.md'), 'utf8'), INTENT_SKILL);
});

test('plugin rules: no bin/, no CLAUDE.md, no model key, reserved names avoided, version matches', () => {
  assert.equal(existsSync(root('plugin/bin')), false, 'bin/ blocks claude.ai and Cowork installs');
  assert.equal(existsSync(root('plugin/CLAUDE.md')), false, 'plugins cannot ship CLAUDE.md');
  assert.doesNotMatch(JSON.stringify(manifest), /ANTHROPIC|OPENAI|VOYAGE|model_key|api_key/i);
  assert.doesNotMatch(manifest.name, /^(?:claude|anthropic)-/);
  assert.equal(manifest.version, (json('package.json') as { version: string }).version);
  assert.equal(manifest.userConfig.api_token.sensitive, true);
  // Nothing points at Braintied's host (the description may warn about it).
  assert.doesNotMatch(manifest.userConfig.server_url.default + JSON.stringify(mcpJson), /ora-watchtower/);
  assert.ok(SKILL.length < 1500 && INTENT_SKILL.length < 1500, 'compact skills beat comprehensive ones (SkillsBench v4)');
});
